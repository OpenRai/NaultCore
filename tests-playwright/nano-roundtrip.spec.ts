/** Nano send E2E for both external-address and own-account UI flows.
 * Use NANO_E2E_POW=mock for a synthetic ledger or local/remote for funded sends.
 * The separate fixture smoke tests retain their persisted-work seed check.
 */
import { test, expect, unlockWalletThroughBridge } from './fixtures';
import { confirmNanoSend, nanoSendMode, prepareNanoSend } from './nano-send-environment';

const mode = nanoSendMode();
const skipOnchain = process.env.SKIP_ONCHAIN_E2E === 'true';

test.describe('nano_ roundtrip: send between own accounts', () => {

  test('should retain the seeded account-scoped receive/open work across reload', async ({ seededPage, testWallet }) => {
    const fixture = testWallet.workCache.entries[0];
    const readFixture = () => seededPage.evaluate(expected => {
      const raw = localStorage.getItem('nanovault-workcache');
      if (!raw) return null;
      const cache = JSON.parse(raw);
      return cache.version === 2
        ? cache.entries.find((entry: {account: string; root: string; work: string; threshold: string}) =>
          entry.account === expected.account && entry.root === expected.root &&
          entry.work === expected.work && entry.threshold === expected.threshold) || null
        : null;
    }, fixture);

    await expect.poll(readFixture).toEqual(fixture);
    await seededPage.reload();
    await seededPage.waitForURL('**/accounts', { timeout: 30000 });
    await unlockWalletThroughBridge(seededPage);
    await expect.poll(readFixture).toEqual(fixture);
  });

  test('should import wallet and show funded accounts', async ({ seededPage }) => {
    await expect(seededPage).toHaveURL(/\/accounts/);

    // Fixture creates ≥2 accounts — verify both are visible
    const accountRows = seededPage.locator('[data-testid="accounts-row"]');
    const rowCount = await accountRows.count();
    expect(rowCount).toBeGreaterThanOrEqual(2);
    await expect(accountRows.first()).toContainText(/nano_/);
  });

  test.describe('funded transfers', () => {
    test.use({ startupNetworkMode: 'live', serviceWorkers: 'block' });

    test('should send XNO to second account via external address', async ({ page: seededPage }, testInfo) => {
      test.skip(!mode || (mode !== 'mock' && skipOnchain), 'Select NANO_E2E_POW; live modes require SKIP_ONCHAIN_E2E to be off.');
      test.setTimeout(mode === 'local' ? 0 : 180_000);
      const { accounts, rpc, events } = await prepareNanoSend(seededPage, mode!);

      // Use the wallet's explicit Send action; transaction actions live on the
      // dashboard rather than in the primary navigation.
      const sourceAccount = accounts[0];
      const destinationAccount = accounts[1];
      await seededPage.getByTestId('wallet-send-button').click();
      await expect(seededPage.locator('[data-testid="send-page-root"]')).toBeVisible();
      await seededPage.locator(`button[data-account-id="${sourceAccount}"]`).click();
      await expect(seededPage.getByTestId('send.sourceSummary')).toContainText(sourceAccount);

      await seededPage.locator('[data-testid="send-address-input"]').fill(destinationAccount);
      await seededPage.locator('[data-testid="send-amount-input"]').fill('0.0001');
      await seededPage.locator('[data-testid="send-send-button"]').click();

      await confirmNanoSend(seededPage, mode!, rpc, events, testInfo);
    });

    test('should transfer XNO between own accounts', async ({ page: seededPage }, testInfo) => {
      test.skip(!mode || (mode !== 'mock' && skipOnchain), 'Select NANO_E2E_POW; live modes require SKIP_ONCHAIN_E2E to be off.');
      test.setTimeout(mode === 'local' ? 0 : 180_000);
      const { accounts, rpc, events } = await prepareNanoSend(seededPage, mode!);

      await seededPage.getByTestId('wallet-send-button').click();
      await expect(seededPage.locator('[data-testid="send-page-root"]')).toBeVisible();
      const sourceAccount = accounts[0];
      await seededPage.locator(`button[data-account-id="${sourceAccount}"]`).click();

      // Switch to "Transfer between own accounts" tab
      await seededPage.locator('text=Transfer between own accounts').click();

      await seededPage.getByTestId('transfer-to-account-input').click();
      const destinationAccount = accounts[1];
      await seededPage.locator(`button[data-account-id="${destinationAccount}"]`).click();

      await seededPage.locator('[data-testid="transfer-amount-input"]').fill('0.0001');
      await seededPage.locator('[data-testid="transfer-transfer-button"]').click();

      await confirmNanoSend(seededPage, mode!, rpc, events, testInfo);
    });
  });
});
