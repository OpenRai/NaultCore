# Testing

## Commands

```bash
# Unit tests (both NaultCore and NanoNym profiles, plus inventory verification)
source ~/.nvm/nvm.sh && nvm exec pnpm test

# Playwright E2E (all tests)
source ~/.nvm/nvm.sh && nvm exec pnpm run e2e:pw

# Playwright E2E (roundtrip only, sequential)
source ~/.nvm/nvm.sh && nvm exec pnpm run e2e:pw -- --grep 'roundtrip' --workers=1
```

The unit-test inventory contract is documented in
[Unit Test Runner Migration](unit-test-migration.md). Playwright remains the
browser-level gate in CI.

## Environment

- `.env.test` (gitignored) — contains `NANO_TEST_SEED` (64-char hex)
- `.env.test.example` — template, committed
- CI: uses GitHub Actions secret `NANO_TEST_SEED` via `${{ secrets.NANO_TEST_SEED }}`

## Stealth Account Fund Safety Principle

**CRITICAL: Any test that creates or credits stealth accounts MUST sweep remaining
funds back to nano_ account #0 before the test ends.**

Rationale:
- Stealth funds without Tier 2 event storage (Arweave/Ceramic) are fragile
- Nostr notifications are ephemeral — once lost, stealth funds may be unrecoverable
- We must not leave XNO stranded in stealth accounts between test runs

Implementation:
- Each nanonym E2E test calls `sweepStealthToAccount0(page)` at the end
- The sweep function sends the MAX balance from every stealth account back to account #0
- If the sweep itself fails, the test should FAIL (not silently continue)

## pnpm-driven tasks on macOS

Use the nvm wrapper as per AGENTS.md:
```bash
source ~/.nvm/nvm.sh && nvm exec pnpm test
```

## Nano send profiles

The same two Send UI tests exercise the external-address and own-account forms. Set
`NANO_E2E_POW` explicitly to select a profile.

- **mock** runs in ordinary CI. It uses a synthetic wallet, a recorded valid work nonce,
  and an intercepted ledger. The mock verifies the signed block, amount and destination
  before acknowledging it. It never publishes the block to Nano. No funded seed is
  needed for these two tests.
- **local** publishes two real sends of 0.0001 XNO from account 0 to account 1 of
  `NANO_TEST_SEED`. Run it intentionally with a funded fixture. It uses the app's
  worker, with WebGPU when available and CPU WASM otherwise. The test does not impose
  a deadline on local work. CPU work can take considerably longer. The normal local
  Playwright configuration opens Chromium so you can watch work progress. `CHROME_BIN`
  can select an installed browser. Use `PLAYWRIGHT_HEADLESS=true` to check the headless
  fallback. Local mode uses the configured ledger URL or Rainstorm City by default.
- **remote** also publishes real sends. Set `NANO_E2E_RPC_URL` and
  `NANO_E2E_WORK_URL` and, when needed, their corresponding `_AUTH` values to the
  full Authorization header. The work service must permit browser CORS and
  `work_generate` at Nano send difficulty. A separate browser request tests the
  service before either payment is attempted. Use this profile for a controlled
  machine with a funded fixture and a managed work service.

For example, on macOS:

```bash
source ~/.nvm/nvm.sh
NANO_E2E_POW=mock SKIP_ONCHAIN_E2E=true nvm exec pnpm exec playwright test tests-playwright/nano-roundtrip.spec.ts --grep 'funded transfers'
NANO_E2E_POW=local SKIP_ONCHAIN_E2E=false nvm exec pnpm exec playwright test tests-playwright/nano-roundtrip.spec.ts --grep 'funded transfers'
```

The live profiles require a compatible dedicated test fixture. Keep secrets in
the shell or ignored local environment files. Live runs use one worker and no
automatic retries. If a run fails after publishing, check the block hash in the
send diagnostics before rerunning. The test bounds the submission response and confirmation checks separately from
PoW. It verifies the wallet success notification, block hash, confirmation and amount.
