# UPI Flow — Local Synthetic Testing

These checks use the repository's existing test fixtures and synthetic data. They do not connect to a bank, Gmail, an Android phone, or a real customer and must not initiate a real transfer.

## Start the local-only services

After installing the required Node version and dependencies, copy `.env.example` to `.env` and run:

```powershell
npm run dev
```

The launcher binds to `127.0.0.1`, skips Gmail/SMS observers, does not start Android, and never starts Cloudflare Tunnel. The Control Center lists the skipped observer services as stopped. Use the URLs in [`PERSONAL_SETUP.md`](./PERSONAL_SETUP.md).

Do not use `npm start`, configure observer credentials, connect Gmail, pair an Android device, or expose ports through a tunnel.

## Checkout interface

- Open `http://127.0.0.1:7000` to inspect the portal and `http://127.0.0.1:7000/youpi.js` to confirm the hosted browser script is served.
- Open the Control Center and Merchant Admin to inspect their local UI.
- Do not scan a displayed UPI QR, open a UPI intent, or send money.
- The standalone checkout page is a UI check, not a payment-session or settlement test.

## Automated synthetic tests

Run all curated suites:

```powershell
npm test
```

Focused existing suites include:

```powershell
node --test apps/payment-api/src/__tests__/merchant-management.test.js
node --test packages/merchant-sdk/src/__tests__/merchant-sdk.test.js
node --test packages/core/src/__tests__/webhook-engine.test.js
node --test packages/core/src/__tests__/webhook-outbox-durability.test.js
node --test packages/core/src/__tests__/statement-reconciliation.test.js
node --test apps/payment-api/src/__tests__/statement-import.test.js
node --test scripts/dev-env.test.js
node --test apps/control-center/src/__tests__/control-center.test.js
```

These cover merchant/key separation, payment API behavior, signature checks, webhook retries/outbox recovery, statement reconciliation, and local-dev startup policy using test fixtures. They do not certify a real settlement.

Also run repository checks after installing the dependencies:

```powershell
npm run typecheck
npm run build
```

## Payment-session creation constraint

The live API enforces observer health for new UPI sessions outside `NODE_ENV=test`. Since this safe local configuration disables observers, a manual UPI creation attempt may return `503 OBSERVERS_UNHEALTHY`. This is an existing payment-core guard and has intentionally not been changed. Do not work around it by connecting banking observers or sending a real payment.

Synthetic session creation and state transitions should be exercised through the in-memory/test fixtures in the payment API/core test suites. The existing API supports `POST /api/v1/payments`; do not call it with live funds or expect a UPI session to become payable in observer-disabled local mode.

## Failure, expiry, duplicate, signatures and retries

- **Failed/expired:** the state-machine and queue/timing test suites exercise synthetic timeouts and terminal transitions. No bank activity is needed.
- **Duplicate orders:** `merchant-management.test.js` and `payment-api.test.js` exercise merchant-scoped order behavior and mismatched amount rejection. Use a unique synthetic order ID for each test run.
- **Webhook signatures:** `merchant-sdk.test.js` covers valid, altered, stale and invalid signatures. Webhook verification must receive the exact raw body and the server-side secret.
- **Webhook retries:** `webhook-engine.test.js` and `webhook-outbox-durability.test.js` use local/mock receivers and verify durable retries. Receiver delivery IDs must be unique in the website DB.
- **Merchant isolation:** `merchant-management.test.js` creates multiple synthetic merchants and checks that credentials are not interchangeable.

## Reconciliation workflow

The supported endpoint is admin-only `POST /api/v1/admin/statements/import`, which accepts `receivingAccountId` and CSV. It is an operator-imported statement workflow, not a bank API or scheduled reconciliation service.

Use `statement-reconciliation.test.js` and `statement-import.test.js` for in-memory synthetic data, including matched, unmatched, duplicate, mismatch, and manual-review cases. Do not import a real statement or fabricate a statement line into the local persistent database as a substitute for actual bank evidence.

## Known expected local limitation

An observer-disabled environment is safe for UI inspection and automated synthetic regression tests but does not support a real end-to-end UPI payment. A future dedicated local simulator mode would require a separately reviewed payment-core change; this setup does not introduce one.
