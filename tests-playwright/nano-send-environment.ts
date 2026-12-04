import type { Page, Request, TestInfo } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import CryptoJS from 'crypto-js';
import { deriveAddress, derivePublicKey, deriveSecretKey, hashBlock, signBlock, validateWork, verifyBlock } from 'nanocurrency';
import { installStartupNetworkMocks } from './startup-network-mocks';
import { e2eWalletPassword, getE2ETestWallet } from './test-wallet';

export type NanoSendMode = 'local' | 'remote' | 'mock';

const SEND_THRESHOLD = 'FFFFFFF800000000';
const SEND_AMOUNT = '100000000000000000000000000';
const FIXTURE_BALANCE = '1000000000000000000000000000000';
// Work for the genesis-style synthetic state block below. No live account
// or ledger entry is used by this fixture.
const FIXTURE_ROOT = '5FE980FE70C19412C402319CD20C3BF2848E799B17D54B46C625BEB5D91723CE';
const FIXTURE_WORK = '282b22075fecffe6';
const SYNTHETIC_SEED = '0'.repeat(64);
const ZERO_HASH = '0'.repeat(64);
const MOCK_RPC = 'https://nano-e2e.invalid/rpc';

export function nanoSendMode(): NanoSendMode | undefined {
  const mode = process.env.NANO_E2E_POW;
  if (!mode) return;
  if (mode === 'local' || mode === 'remote' || mode === 'mock') return mode;
  throw new Error('NANO_E2E_POW must be local, remote, or mock.');
}

function endpoint(name: string, required = false): string | undefined {
  const value = process.env[name]?.trim();
  if (!value && !required) return;
  try {
    const url = new URL(value ?? '');
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch {
    // Report only the variable name. URLs can contain credentials.
  }
  throw new Error(`${name} must be an HTTP(S) endpoint with no embedded credentials.`);
}

type RpcEndpoint = { url: string; authorization: string };

async function browserRpc(page: Page, target: RpcEndpoint, body: Record<string, string>) {
  return page.evaluate(async ({ target, body }) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (target.authorization) headers.Authorization = target.authorization;
    const response = await fetch(target.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
    return response.json();
  }, { target, body });
}

async function installMockLedger(page: Page, accounts: string[]) {
  if (!validateWork({ blockHash: FIXTURE_ROOT, work: FIXTURE_WORK, threshold: SEND_THRESHOLD })) {
    throw new Error('Recorded send work fixture is invalid.');
  }
  await installStartupNetworkMocks(page);
  const [source, destination] = accounts;
  const initialBlock = {
    type: 'state', account: source, previous: ZERO_HASH, representative: source,
    balance: FIXTURE_BALANCE, link: '1'.repeat(64),
    signature: signBlock({ hash: FIXTURE_ROOT, secretKey: deriveSecretKey(SYNTHETIC_SEED, 0) }),
  };
  if (hashBlock(initialBlock) !== FIXTURE_ROOT) throw new Error('Synthetic frontier does not match its recorded work.');
  let frontier = FIXTURE_ROOT;
  let balance = FIXTURE_BALANCE;
  const blocks = new Map([[frontier, { contents: JSON.stringify(initialBlock), subtype: 'open' }]]);
  const published = new Map<string, unknown>();
  await page.route(MOCK_RPC, async route => {
    const request = route.request().postDataJSON();
    let json: unknown;
    switch (request.action) {
      case 'accounts_balances':
        json = { balances: Object.fromEntries(request.accounts.map((id: string) => [
          id, { balance: id === source ? balance : '0', pending: '0' },
        ])) };
        break;
      case 'accounts_frontiers':
        json = { frontiers: { [source]: frontier } };
        break;
      case 'account_info':
        json = request.account === source
          ? { balance, pending: '0', frontier, representative: source }
          : { error: 'Account not found' };
        break;
      case 'blocks_info':
        json = { blocks: Object.fromEntries(request.hashes.flatMap((hash: string) => {
          const block = blocks.get(hash);
          return block ? [[hash, block]] : [];
        })) };
        break;
      case 'account_history':
        json = { history: [] };
        break;
      case 'work_generate':
        json = request.hash === FIXTURE_ROOT
          && validateWork({ blockHash: FIXTURE_ROOT, work: FIXTURE_WORK, threshold: request.difficulty })
          ? { work: FIXTURE_WORK } : { error: 'No recorded work for this request' };
        break;
      case 'process': {
        const block = JSON.parse(request.block);
        const hash = hashBlock(block);
        const amount = (BigInt(balance) - BigInt(block.balance)).toString();
        if (request.subtype !== 'send' || block.account !== source || block.previous !== frontier || published.size !== 0
          || deriveAddress(block.link, { useNanoPrefix: true }) !== destination || amount !== SEND_AMOUNT
          || !verifyBlock({ hash, signature: block.signature, publicKey: derivePublicKey(source) })
          || block.work.toLowerCase() !== FIXTURE_WORK) {
          json = { error: 'Unexpected or invalid signed send' };
          break;
        }
        balance = block.balance;
        frontier = hash;
        blocks.set(hash, { contents: JSON.stringify(block), subtype: 'send' });
        published.set(hash, { confirmed: 'true', amount, contents: block });
        json = { hash };
        break;
      }
      case 'block_info':
        json = published.get(request.hash) ?? { error: 'Block not found' };
        break;
      default:
        // Reuse startup mocks for auxiliary actions. Unknown requests must never
        // have a real destination.
        return route.fallback();
    }
    await route.fulfill({ json, headers: { 'Access-Control-Allow-Origin': '*' } });
  });
}

export async function prepareNanoSend(page: Page, mode: NanoSendMode) {
  page.setDefaultTimeout(15_000);
  const events: string[] = [];
  page.on('console', message => {
    const event = /^\[WorkPool\] (started-local|started-remote|failed|completed)\b/.exec(message.text());
    if (event && events.length < 50) events.push(event[1]);
  });
  page.on('worker', () => { if (events.length < 50) events.push('worker-started'); });
  const configuredRpc = mode === 'mock' ? undefined : endpoint('NANO_E2E_RPC_URL', mode === 'remote');
  const rpcAuthorization = mode === 'mock' ? '' : process.env.NANO_E2E_RPC_AUTH ?? '';
  if (rpcAuthorization && !configuredRpc) throw new Error('Set NANO_E2E_RPC_URL explicitly when using NANO_E2E_RPC_AUTH.');
  const rpc: RpcEndpoint = {
    url: mode === 'mock' ? MOCK_RPC : configuredRpc ?? 'https://rainstorm.city/api',
    authorization: rpcAuthorization,
  };
  const work: RpcEndpoint = {
    url: mode === 'mock' ? MOCK_RPC : mode === 'remote' ? endpoint('NANO_E2E_WORK_URL', true)! : '',
    authorization: mode === 'remote' ? process.env.NANO_E2E_WORK_AUTH ?? '' : '',
  };
  let accounts: string[];
  let walletStorage: string;
  if (mode === 'mock') {
    const seed = SYNTHETIC_SEED;
    accounts = [0, 1].map(index => deriveAddress(derivePublicKey(deriveSecretKey(seed, index)), { useNanoPrefix: true }));
    walletStorage = JSON.stringify({
      type: 'seed', locked: true, selectedAccountId: null,
      accounts: accounts.map((id, index) => ({ id, index })),
      seed: CryptoJS.AES.encrypt(seed, e2eWalletPassword).toString(),
    });
    await installMockLedger(page, accounts);
  } else {
    const fixture = getE2ETestWallet();
    ({ accounts, storageValue: walletStorage } = fixture);
  }

  await page.addInitScript(({ settings, walletStorage }) => {
    localStorage.setItem('nanovault-appsettings', JSON.stringify(settings));
    localStorage.setItem('nanovault-wallet', walletStorage);
  }, {
    walletStorage,
    settings: {
      serverName: 'custom', serverAPI: rpc.url, serverAuth: rpc.authorization, serverWS: '',
      powSource: mode === 'local' ? 'local' : 'remote',
      customWorkServer: work.url, customWorkServerAuth: work.authorization,
    },
  });

  await page.goto('/wallet');
  if (mode === 'remote') {
    // Browser preflight includes CORS and authentication. Use an unrelated root
    // so this check does not populate the test wallet's work cache.
    const root = randomBytes(32).toString('hex');
    try {
      const result = await browserRpc(page, work, { action: 'work_generate', hash: root, difficulty: SEND_THRESHOLD });
      if (typeof result.work !== 'string' || !validateWork({ blockHash: root, work: result.work, threshold: SEND_THRESHOLD })) {
        throw new Error('invalid work');
      }
    } catch {
      throw new Error('Remote PoW preflight failed: work endpoint must return valid send work from the browser within 12 seconds.');
    }
  }
  await page.getByRole('button', { name: 'Wallet Locked' }).click({ timeout: 15_000 });
  const dialog = page.getByRole('dialog', { name: 'Unlock Wallet' });
  await dialog.getByLabel('Wallet password').fill(e2eWalletPassword, { timeout: 15_000 });
  await dialog.getByRole('button', { name: 'Unlock', exact: true }).click({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Wallet Unlocked' }).waitFor({ timeout: 15_000 });
  if (mode === 'local') {
    const webGpuApi = await page.evaluate(() => 'gpu' in navigator);
    console.log(`Local PoW: WebGPU API ${webGpuApi ? 'present' : 'absent'}; the worker may use CPU WASM. Waiting for work without a test deadline.`);
  }
  return { accounts, rpc, events };
}

export async function confirmNanoSend(
  page: Page, mode: NanoSendMode, rpc: RpcEndpoint, events: string[], testInfo: TestInfo,
) {
  let submittedHash: string | undefined;
  let publishedHash: string | undefined;
  try {
    const submitted = page.waitForRequest(request => {
      if (request.url() !== rpc.url || request.method() !== 'POST') return false;
      const payload = request.postDataJSON();
      return payload?.action === 'process' && payload.subtype === 'send';
    }, { timeout: mode === 'local' ? 0 : 60_000 });
    const confirm = page.getByRole('button', { name: 'Confirm & Send', exact: true });
    const [request] = await Promise.all([submitted, confirm.click({ timeout: 15_000 })]);
    submittedHash = hashBlock(JSON.parse(request.postDataJSON().block));
    const response = await waitForSubmissionResponse(request);
    const result = await response.json();
    if (!response.ok() || typeof result.hash !== 'string' || result.hash.toUpperCase() !== submittedHash.toUpperCase()) {
      throw new Error(`Ledger did not acknowledge the expected send hash (HTTP ${response.status()}).`);
    }
    publishedHash = result.hash;

    // These checks run together so a missing toast cannot mask a ledger result.
    const toast = page.locator('.wallet-notification').filter({ hasText: 'Successfully sent' });
    const [confirmation, notification] = await Promise.allSettled([
      expectConfirmedSend(page, rpc, result.hash),
      toast.waitFor({ state: 'visible', timeout: 30_000 }),
    ]);
    if (confirmation.status === 'rejected') throw confirmation.reason;
    if (notification.status === 'rejected') {
      throw new Error(`Block ${publishedHash} confirmed, but the send success notification was missing.`);
    }
  } catch (error) {
    console.error(`Send test stopped in ${mode} mode. Work events: ${events.join(', ') || 'none'}. Submitted hash: ${submittedHash ?? 'none observed'}.`);
    throw error;
  } finally {
    await testInfo.attach('send-diagnostics', {
      body: JSON.stringify({ mode, events, submittedHash, publishedHash }),
      contentType: 'application/json',
    });
  }
}

async function waitForSubmissionResponse(request: Request) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await Promise.race([
      request.response(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('No ledger response within 15 seconds of submission. Check the submitted hash before retrying.')), 15_000);
      }),
    ]);
    if (!response) throw new Error('Ledger request failed after submission. Check the submitted hash before retrying.');
    return response;
  } finally {
    clearTimeout(timer);
  }
}

async function expectConfirmedSend(page: Page, rpc: RpcEndpoint, hash: string) {
  const deadline = Date.now() + 45_000;
  do {
    const info = await browserRpc(page, rpc, { action: 'block_info', hash, json_block: 'true' });
    if (info.confirmed === 'true' || info.confirmed === true) {
      if (info.amount !== SEND_AMOUNT) throw new Error(`Confirmed block ${hash} has the wrong send amount.`);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  } while (Date.now() < deadline);
  throw new Error(`Published send ${hash} did not confirm within the verification window.`);
}
