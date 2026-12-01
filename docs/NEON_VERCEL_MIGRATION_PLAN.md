# Neon PostgreSQL + Vercel Migration Plan

## Scope and status

This is a planning document only. No source code, configuration, dependencies, cloud
resources, deployments, credentials, or observers were changed or enabled.

The target is Vercel for suitable user interfaces and short-lived HTTP handlers, Neon
PostgreSQL as the authoritative shared database, and a separately hosted persistent
worker for durable background processing. This plan does not assert that the existing
PostgreSQL schema or Vercel entrypoints are ready to use.

**Estimated complexity: High.** The blocking work is an asynchronous PostgreSQL data
layer, concurrency-safe ports of payment and webhook invariants, durable worker
separation, and real PostgreSQL integration testing.

## 1. Findings and current architecture

### Current data layer

- The gateway opens `node:sqlite` `DatabaseSync`, normally at
  `data/youpi_pg.sqlite`; it enables foreign keys, a 5-second busy timeout, and WAL.
  `getDatabase()` returns one process-local singleton. The methods `execute`,
  `query`, `queryOne`, `exec`, `transaction`, and `withRetry` are synchronous
  (`packages/db/src/database.js:4-5,50-84,94-138,151-246`).
- The transaction wrapper uses `BEGIN IMMEDIATE` by default, nested savepoints, and
  synchronous busy-wait retries for SQLite lock errors (`database.js:151-227`).
- `packages/db/src/migrate.js` is the active SQLite migration and seed runner. It
  reads `sqlite-schema.sql`, uses `sqlite_master` and `PRAGMA`, executes SQLite DDL,
  performs best-effort `ALTER TABLE` statements, seeds a default merchant/account,
  and optionally seeds a synthetic customer (`migrate.js:17-173,176-245`).
- Nine repositories use the synchronous `Database` contract:
  `merchant.repository.js`, `receiving-account.repository.js`,
  `customer.repository.js`, `customer-session.repository.js`,
  `payment-session.repository.js`, `observation.repository.js`,
  `support-ticket.repository.js`, `audit-log.repository.js`, and
  `device.repository.js` under `packages/db/src/repositories/`.
- The repositories are not the only SQL access point. The Payment API directly
  queries or updates through `ctx.db` in `apps/payment-api/src/routes/checkout.routes.js`,
  `pollers.routes.js`, and `admin.routes.js`; it constructs the database and starts
  services in `apps/payment-api/src/index.js`. Merchant Admin and Payment Help each
  initialize the local database (`apps/merchant-admin/src/index.js`,
  `apps/merchant-admin/src/server.js`, `apps/payment-help/src/index.js`, and
  `apps/payment-help/src/server.js`).
- The optional Coin Wallet Store has a separate `node:sqlite` database, independent
  from the gateway DB. Its `webhook_receipts` and `fulfillment_claims` tables provide
  receipt deduplication and once-only demo fulfillment
  (`apps/coin-wallet-store/src/server.js:5-6,145-224`). It must be migrated too if
  that demo store is included in a hosted deployment; otherwise it can remain out of
  the target scope.
- The browser checkout's IndexedDB use is browser storage, not another server-side
  SQLite repository.

### Database access inventory

The production/runtime access points identified by source search are:

| Area | Files | PostgreSQL migration implication |
|---|---|---|
| Database creation, migrations, repository exports | `packages/db/src/database.js`, `packages/db/src/migrate.js`, `packages/db/src/index.js`, all nine `packages/db/src/repositories/*.js` files listed above | Replace the SQLite-only adapter and migration path; convert repository methods to asynchronous operations and preserve repository behavior. |
| Payment API wiring and direct SQL | `apps/payment-api/src/index.js`; `apps/payment-api/src/routes/checkout.routes.js`, `pollers.routes.js`, `admin.routes.js` | Convert database calls and transaction boundaries; remove startup dependence on local migrations. |
| Admin/help startup | `apps/merchant-admin/src/index.js`, `apps/merchant-admin/src/server.js`, `apps/payment-help/src/index.js`, `apps/payment-help/src/server.js` | Do not let each independently initialize a private SQLite DB. Admin data must use the shared authenticated API/database; the help page should avoid DB startup if it needs no data. |
| Optional demo-store ledger | `apps/coin-wallet-store/src/server.js` | Move both local ledger tables to durable shared storage or explicitly exclude the demo store from hosted deployment. |
| Operational/test scripts that instantiate `Database` | `scripts/apply-identity-schema.js`, `scripts/audit-db-schema.js`, `scripts/backup-and-reset-customer-db.js`, `scripts/chaos-concurrency.test.js`, `scripts/create-initiated-session.cjs`, `scripts/create-initiated-session.js`, `scripts/create-test-session.cjs`, `scripts/create-test-session.js`, `scripts/dev-env.test.js`, `scripts/execute-clean-customer-reset.js`, `scripts/full-regression-e2e.js`, `scripts/init-db.cjs`, `scripts/production-infrastructure.test.js`, `scripts/reset-production-db.js`, `scripts/test-android-observer-staging.js`, `scripts/verify-53-point-auth-matrix.js`, `scripts/verify-all-prod-extensions.js`, `scripts/verify-db-isolation.js`, `scripts/verify-gate2-pilot-readiness.js`, `scripts/verify-persistence-backup-recovery.js`, `scripts/verify-prod-checkout.js`, `scripts/verify-prod-upi.js`, and `scripts/verify-support-and-upi-extensions.js` | Classify each as local SQLite tooling, PostgreSQL migration/operations tooling, or obsolete. Never let a reset/seed script silently target a hosted DB. |
| Database tests | `packages/db/src/__tests__/*.test.js`, relevant tests under `packages/core/src/__tests__/`, `apps/payment-api/src/__tests__/`, `apps/merchant-admin/src/__tests__/`, `apps/payment-help/src/__tests__/`, and `apps/coin-wallet-store/src/__tests__/` | Retain fast SQLite tests only where SQLite remains supported; add real PostgreSQL integration and concurrency suites. |

`DATABASE_URL` and `USE_SQLITE_FALLBACK` appear in `.env.example` and
`docs/CONFIGURATION.md`, but the runtime `Database` reads `SQLITE_DB_PATH`; no
PostgreSQL client, pool, or runtime use of those PostgreSQL settings was found
(`packages/db/src/database.js:50-84`; `packages/db/package.json`). A hosted
configuration must fail explicitly if Neon is unavailable; SQLite fallback must not
silently create a second authoritative data set.

## 2. Schema, constraints, and index inventory

The SQLite and PostgreSQL-looking SQL files each name 15 gateway tables. They are not
currently equivalent executable migrations. SQLite production startup uses
`packages/db/src/sqlite-schema.sql` plus changes in `migrate.js`; the parity test
compares table/index names and a few customer-column strings and executes only the
SQLite schema (`packages/db/src/__tests__/schema-parity.test.js:10-117`).

The following inventory records the constraints and named indexes that must be
preserved or deliberately changed. Each table has a primary key on `id`, except
`payment_webhook_outbox`, whose primary key is `(payment_id, event_type)`.
The table definitions and declared indexes are in
`packages/db/src/sqlite-schema.sql:5-312` and `packages/db/src/schema.sql:7-312`;
the live SQLite migration additionally creates
`idx_manual_upi_utr_per_receiving_account` at `packages/db/src/migrate.js:119-121`.
The optional store's table definitions are at
`apps/coin-wallet-store/src/server.js:156-174`.

| Table | Foreign keys and checks | Unique constraints / indexes |
|---|---|---|
| `merchants` | None | `slug` unique. |
| `payment_receiving_accounts` | `merchant_id -> merchants.id ON DELETE CASCADE`. `current_active_session_id` is not a foreign key. | Partial unique `idx_single_active_vpa_per_merchant(merchant_id) WHERE is_active = 1/true`; enforces at most one active receiving account per merchant. |
| `customers` | None | `email` and `mobile_number` unique, also represented by named unique indexes `idx_customers_email` and `idx_customers_mobile`. There is no `merchant_id`; identity uniqueness is gateway-global. |
| `customer_sessions` | `customer_id -> customers.id ON DELETE CASCADE`. | `token` unique; `idx_customer_sessions_token(token,is_active)`, `idx_customer_sessions_customer(customer_id)`. |
| `devices` | `customer_id -> customers.id ON DELETE SET NULL`. | `device_token` unique; `idx_devices_customer(customer_id)`, `idx_devices_fingerprint(fingerprint_hash)`, `idx_devices_token(device_token)`. |
| `payment_sessions` | `merchant_id -> merchants.id ON DELETE CASCADE`; `customer_id -> customers.id ON DELETE SET NULL`; `receiving_account_id -> payment_receiving_accounts.id` (default delete behavior); `device_id -> devices.id` (default delete behavior). `amount_paise > 0`. `attributed_observation_id` is not declared as a foreign key. | `idx_payment_sessions_active(receiving_account_id,status)`, `idx_payment_sessions_order(merchant_id,order_id,created_at)`, `idx_payment_sessions_device(device_id)`; partial unique `idx_single_active_session_per_order(merchant_id,order_id)` where status is not `FAILED`, `EXPIRED`, or `CANCELLED`; partial unique `idx_one_slot_per_receiving_account(receiving_account_id)` for `ACTIVE`/`PROCESSING`; partial unique `idx_payment_sessions_attributed_obs(attributed_observation_id)` when non-null; partial unique `idx_manual_upi_utr_per_receiving_account(receiving_account_id,upper(customer_utr))` for manual UPI UTRs. The last index is added by `migrate.js` but absent from the raw SQLite schema file. |
| `payment_observations` | `receiving_account_id -> payment_receiving_accounts.id ON DELETE CASCADE`; `attributed_payment_id -> payment_sessions.id` (default delete behavior). | `idx_observations_match(receiving_account_id,amount_paise,attribution_status)`, `idx_observations_bank_ref(bank_reference_number)`, `idx_observations_fingerprint(fingerprint_hash)`, `idx_observations_attributed_payment(attributed_payment_id)`; partial unique `idx_observations_unique_attributed_bank_ref(bank_reference_number)` when bank reference and attributed payment are non-null. |
| `android_devices` | `merchant_id -> merchants.id ON DELETE CASCADE`. | No additional named index. |
| `webhook_deliveries` | `merchant_id -> merchants.id ON DELETE CASCADE`; `payment_id -> payment_sessions.id ON DELETE CASCADE`. | `idx_webhook_deliveries_retry(is_successful,next_retry_at)`. No unique `(payment_id,event_type)` delivery constraint is declared. |
| `payment_webhook_outbox` | `payment_id -> payment_sessions.id ON DELETE CASCADE`; `event_type` is checked against `SUCCESS`, `FAILED`, `EXPIRED`, `CANCELLED`, `OBSERVED_SUCCESS`, `MANUAL_REVIEW`, and `RECONCILED`. | Composite primary key `(payment_id,event_type)` deduplicates a payment's event type. |
| `support_tickets` | `merchant_id -> merchants.id ON DELETE CASCADE`; `customer_id -> customers.id ON DELETE CASCADE`; `payment_id -> payment_sessions.id ON DELETE SET NULL`. | `idx_support_tickets_merchant(merchant_id)`, `idx_support_tickets_customer(customer_id)`. |
| `ticket_messages` | `ticket_id -> support_tickets.id ON DELETE CASCADE`. | `idx_ticket_messages_ticket(ticket_id)`. |
| `audit_logs` | `merchant_id -> merchants.id ON DELETE CASCADE` when non-null. | `idx_audit_logs_merchant(merchant_id)`, `idx_audit_logs_entity(entity_type,entity_id)`. |
| `security_events` | No foreign keys are declared for its merchant, customer, or payment-session identifiers. | `idx_security_events_customer(customer_id)`, `idx_security_events_session(payment_session_id)`, `idx_security_events_type(event_type)`. |
| `bank_statement_lines` | `receiving_account_id -> payment_receiving_accounts.id ON DELETE CASCADE`; `payment_session_id -> payment_sessions.id` (default delete behavior). | Unique `idx_statement_lines_source(receiving_account_id,source_hash)`; `idx_statement_lines_utr(receiving_account_id,utr)`. |

The optional Coin Wallet Store database contains:

| Table | Constraints |
|---|---|
| `webhook_receipts` | `delivery_id` primary key; no foreign keys or additional indexes. |
| `fulfillment_claims` | `order_id` primary key and `delivery_id` unique; no foreign keys or additional indexes. |

### Schema portability gaps to close

- `packages/db/src/schema.sql` contains SQLite-only `strftime(...)` in the
  `payment_webhook_outbox.created_at` default and a trigger body using
  `INSERT OR IGNORE`; it is not a runnable PostgreSQL migration
  (`schema.sql:208-220`). The trigger currently creates outbox entries in the same
  SQLite transaction as qualifying status updates. Port this explicitly, for example
  with a PostgreSQL trigger function plus `ON CONFLICT DO NOTHING`, or a single
  repository-level transaction that cannot be skipped by any state-changing path.
- The existing parity test does not execute PostgreSQL or compare all columns,
  defaults, foreign keys, checks, partial-index predicates, or triggers. It also
  does not assert the manual-UTR index that the SQLite migration runner adds.
- The SQL files differ in types and defaults: SQLite uses integer booleans and
  timestamps stored as text; the PostgreSQL draft uses booleans and `TIMESTAMPTZ`,
  `DATE` for `booked_on`, `BIGINT` amounts, and some bounded `VARCHAR`s. The
  application expects date-like strings, JavaScript booleans, integer-like results,
  and `BigInt` for payment/observation amounts. Explicit conversion and range tests
  are required.
- SQL state values such as payment status, method, observation status, and statement
  match status are mostly enforced in application code, not database `CHECK`
  constraints. Preserve the transition graph and decide deliberately whether to add
  database constraints.
- IDs are generated by application code as text UUIDs; the PostgreSQL draft's
  `uuid-ossp` extension does not make the application use native UUID columns.
- SQLite migration code uses `PRAGMA`, `sqlite_master`, SQLite `ALTER TABLE`
  behavior, and swallowed errors for some compatibility alterations. Create a
  versioned PostgreSQL migration history and an explicit, fail-fast upgrade path;
  do not execute either existing schema file as a PostgreSQL migration.

## 3. Transaction, locking, and queue changes

### Existing transaction sites

- `ReceivingAccountRepository.create`, `activateAccount`, and `updateAccount` use
  SQLite transactions to deactivate/activate accounts
  (`packages/db/src/repositories/receiving-account.repository.js:22-54,85-103,124-166`).
- `PaymentSessionRepository.acquireSlotAtomic`, `transitionToProcessing`,
  `transitionToTerminal`, `submitManualUtr`, and `recordVerificationSource` use
  transactions; slot acquisition wraps a retry around `BEGIN IMMEDIATE`
  (`packages/db/src/repositories/payment-session.repository.js:96-205,217-246,249-312,315-354,542-625`).
- `CustomerRepository.banCustomer` atomically bans a customer, expires their
  sessions, and releases slots
  (`packages/db/src/repositories/customer.repository.js:281-331`).
- `WebhookEngine.retryPending` claims a pending delivery and advances its retry
  timestamp/attempt count in a transaction before sending the request
  (`packages/core/src/webhook-engine.js:412-438`).
- Payment API routes also transact directly, including the COD status-and-slot
  update (`apps/payment-api/src/routes/checkout.routes.js:1497-1519`).
- The migration runner uses a transaction for the legacy outbox table upgrade.
  Statement import/reconciliation and other direct multi-step paths must also be
  reviewed for atomicity; transaction safety must not be inferred just from the
  repository methods.
- `scripts/reset-production-db.js` uses a transaction for its reset operation
  (`scripts/reset-production-db.js:73`); keep destructive tooling local-only or
  require an explicit, separately authenticated maintenance workflow for any hosted
  database.
- The optional Coin Wallet Store claims a fulfillment with `BEGIN IMMEDIATE` and
  commit/rollback on its separate SQLite ledger
  (`apps/coin-wallet-store/src/server.js:209-234`). If the store is included, port
  that order-claim uniqueness/atomicity independently of the gateway payment DB.

### PostgreSQL behavior to implement and verify

1. Make database APIs asynchronous end-to-end. A network-backed query cannot safely
   preserve the current synchronous repository contract. Propagate `await` through
   repositories, core engines, route handlers, admin services, and scripts.
2. Pin each transaction to one checked-out PostgreSQL client/connection from `BEGIN`
   through `COMMIT` or `ROLLBACK`. Do not issue transaction statements through a
   pool interface that can route each statement to a different connection.
3. Use row locks/conditional updates with a consistent lock order. Slot acquisition
   should serialize on the receiving-account row, expire stale ownership safely,
   update the payment and account together, and retain the partial unique index as a
   final database guard. Account activation should serialize per merchant and retain
   its partial unique index.
4. Queue position allocation must not depend on concurrent
   `MAX(queue_position)+1` reads. Serialize per account or introduce a durable,
   monotonic queue-position strategy with tests for simultaneous enqueue/promotion.
5. Worker claims should be durable leases: atomically select and claim bounded work
   (a `FOR UPDATE SKIP LOCKED`-style approach is one candidate), record lease
   expiry/owner, and recover expired leases after crashes. Network calls must happen
   outside database transactions; state/attempt updates must be committed before
   dispatch and recorded afterward.
6. Preserve atomicity for payment status changes plus outbox insertion, reconciliation
   decisions plus statement-line status, UTR uniqueness, and customer-ban/session/
   slot release. Retain the existing unique/partial indexes even when application
   checks are present.
7. Replace SQLite busy-wait retry logic with bounded asynchronous retry for only
   explicitly retryable PostgreSQL conditions (for example serialization failure or
   deadlock). Add jitter/backoff and retry the entire transaction only when it is
   safe and idempotent. Do not retry validation, uniqueness, or arbitrary query errors.
8. Port parameter markers, `rowid` tie-breaking, `PRAGMA`/`sqlite_master` inspection,
   `INSERT OR IGNORE`, `datetime('now')`, `strftime`, `LIKE`, boolean conversion,
   multi-statement `exec`, `changes`/`lastInsertRowid` results, and JSON/date parsing.
   `PaymentSessionRepository.findByOrderId` currently uses `rowid`; replace it with a
   stable ordering key and test terminal-order retries.

### Neon connection use

- Vercel handlers and the persistent worker must use the same Neon database, but each
  runtime gets its own bounded connection strategy. Prefer Neon's supported pooled
  endpoint or driver for short-lived serverless requests; choose a driver only after
  transaction, prepared-statement, and deployment-runtime behavior has been tested.
- Reuse a small pool/client at module scope within a warm function instance; never
  construct an unbounded pool per request. Set pool size, acquisition timeout, idle
  timeout, and statement timeout based on Vercel concurrency and Neon connection
  limits; measure rather than assume.
- The persistent worker should have its own small bounded pool. Keep transactions
  short and use explicit transaction-scoped work; avoid session-scoped locks or
  connection state unless the selected Neon endpoint/driver guarantees the needed
  affinity.
- Run schema migrations as a single controlled release/migration job, not from every
  serverless invocation or worker startup. Confirm whether the selected pooler is
  appropriate for DDL/migrations; use a migration-only connection mode if required.
- All services must share stable encryption/signing secrets through a managed secret
  store. The current local secret-file fallback in `packages/common/src/secrets.js`
  is not a shared cloud secret store.

## 4. Hosting placement

The root `vercel.json:1-96` currently declares eight services and routes API, admin,
help, store, observer, and checkout paths to them. Each service entrypoint adapts an
HTTP server for a function invocation (`apps/*/vercel-entrypoint.js`); this does not
make persistent timers, local SQLite,
child processes, or in-memory SSE state durable.

| Existing service/surface | Target placement | Readiness condition |
|---|---|---|
| Checkout Portal UI, SDK, static assets | Vercel static assets or short HTTP functions | Bundle/serve assets without local DB startup. Keep API authority server-side. Validate checkout API URLs, iframe/CSP, and any streaming behavior. |
| Payment Help UI | Prefer static Vercel hosting | Remove the unnecessary DB initialization path if the page remains static. |
| Merchant Admin UI | Vercel UI is possible; data/API calls go to the central authenticated API | Remove independent local DB assumptions. Keep admin authentication and operator-only routes private; do not expose Control Center proxy routes publicly. |
| Payment API HTTP routes | Vercel only for handlers that finish within platform limits after async PostgreSQL conversion | Separate workers first. Preserve existing route contracts; do not assume the current `vercel-entrypoint.js` is production-compatible. Test timeouts, body limits, auth, CORS, and database pooling. |
| Payment expiry, queue promotion, startup recovery, webhook retries/outbox processing | Persistent worker/container | Durable claims/leases, restart recovery, graceful shutdown, bounded concurrency, and monitoring are required. These are currently in or started by `apps/payment-api/src/index.js`. |
| Payment status updates / current SSE | Prefer existing status polling for short-lived clients, if the existing status endpoint contract meets UI needs; otherwise use a durable shared event transport | Current SSE clients are a process-local map in `apps/payment-api/src/server.js:45,96-149`; Vercel instances cannot broadcast through that map. Do not rely on an invocation-local interval for keepalives or event delivery. |
| Control Center / process manager | Private persistent operator host or replace with hosting-provider controls | It uses child-process management, local scripts/state, and SSE (`apps/control-center/src/process-manager.js:17-80,168-185,201-276`; `apps/control-center/src/server.js:56-68,171-200`); it is not a serverless workload. |
| Coin Wallet Store (optional) | Vercel only after moving its separate ledger to durable shared storage and validating fulfillment idempotency | Its two SQLite tables and in-memory order/wallet maps cannot be authoritative across function instances. |
| Gmail and SMS browser observers | Not included or enabled by this plan | If ever approved separately, they need persistent, protected worker/device environments; do not deploy their polling/browser automation as Vercel functions. |
| Android observer app | Remains a separate native-device concern, not a Vercel service | No Android observer is started, enrolled, or enabled by this plan. |

The API currently starts a 1-second queue/expiry sweep, a recurring webhook retry
sweep, an observer poller, and startup recovery in
`apps/payment-api/src/index.js:298-389`.
Those responsibilities must not remain tied to serverless instance lifetime. The
observer poller remains disabled in this migration scope.

### Current reliability baseline

- The Payment API health route reports `UP` and startup recovery results; it does not
  prove current database connectivity, queue progress, or webhook backlog health
  (`apps/payment-api/src/index.js:395-404`).
- A manual SQLite persistence/restore verification script exists, but it does not
  establish managed PostgreSQL backups or a scheduled off-host restore drill
  (`scripts/verify-persistence-backup-recovery.js:31-93`).
- Rate-limit counters are process-local in the API server
  (`apps/payment-api/src/server.js:17-38`), and the Control Center keeps a bounded
  in-memory log buffer (`apps/control-center/src/process-manager.js:84-111`).
  Serverless instances and API replicas therefore need provider-level/shared limits
  and centralized durable logs/metrics.
- Webhook retries and an outbox have local durability and bounded retry behavior,
  but the retry sweep currently runs from an API timer and claims rows using the
  SQLite transaction model (`packages/core/src/webhook-engine.js:84-290,412-438`;
  `apps/payment-api/src/index.js:356-389`). PostgreSQL lease recovery, alerting, and
  multi-worker claims are new requirements.

## 5. Multiple websites and webhook preservation

The current payment API authenticates creation with `X-Merchant-Id` and
`X-Merchant-Key` (`apps/payment-api/src/routes/payments.routes.js:48-80`); the
merchant row contains the key hash and encrypted recoverable webhook secret
(`packages/db/src/repositories/merchant.repository.js:49-87,139-177`). Payment
sessions and order uniqueness are merchant-scoped
(`packages/db/src/schema.sql:101-149`). The
intended hosted layout remains:

```text
Website A backend -- merchant A credentials --+
Website B backend -- merchant B credentials --+--> central HTTPS API
Website C backend -- merchant C credentials --+       |
                                                  Neon PostgreSQL
                                             persistent worker
```

- Each website keeps its own merchant ID, API key, webhook URL/secret, and own order
  records. Website backend calls the central API; merchant credentials never enter
  browser JavaScript. Order IDs are scoped by merchant, not globally.
- Every read/write must authorize the merchant and include the appropriate
  `merchant_id` scope. The current model is application-level isolation, not database
  row-level security. No PostgreSQL RLS policy exists.
- `customers` is gateway-global today: it has globally unique email/mobile fields and
  no `merchant_id`. Decide whether that shared identity is intentional before a
  multi-site deployment; changing it would be a separate data-model decision.
- Preserve the separation between observed and reconciled status. Do not let browser
  callbacks, screenshots, or observer notifications alone become settlement proof.
  Keep the existing internal reconciliation conditions and make merchant fulfillment
  depend on the verified authoritative server event and the agreed settlement status.
- Preserve raw-body HMAC verification, per-merchant webhook secrets, stable delivery
  IDs, retry payload/signature consistency, and receiver-side delivery deduplication.
  `payment_webhook_outbox` currently has `(payment_id,event_type)` uniqueness, but
  `webhook_deliveries` has no corresponding unique event constraint. Review duplicate
  dispatch and retry claims under multiple workers and add a deliberate database-backed
  uniqueness/claim design if needed; do not weaken the existing contract.
- COD can emit a `SUCCESS` event without money received. Retain the explicit method
  check so COD is never treated as a paid UPI settlement.
- `rotateApiKey()` stores a hash for validation and an encrypted copy in merchant
  branding (`packages/db/src/repositories/merchant.repository.js`). The encryption
  master key must remain stable across API, worker, and admin processes and must not
  be generated independently on ephemeral filesystems.

## 6. Migration, backup, rollback, and recovery

### Data migration approach

1. Keep SQLite as the local-development backend only if it remains intentionally
   supported; it must never be an implicit fallback for a hosted Neon outage.
2. Build the PostgreSQL schema/migration history first and validate it on a disposable
   local/CI PostgreSQL instance. Reconcile all existing SQLite schema changes,
   especially runtime-added indexes and legacy outbox migrations.
3. Before any real cutover, take and verify an encrypted, off-host SQLite snapshot.
   Freeze writes or use an explicitly tested change-capture strategy; do not dual-write
   from the current synchronous app.
4. Export/import in dependency order, preserving IDs, merchant scoping, encrypted
   ciphertext, token blind indexes, outbox and delivery states, and timestamps.
   Keep the same encryption master key available to decrypt existing encrypted
   columns. Never print/export secrets in logs.
5. Compare row counts for every table, key/unique constraint coverage, foreign-key
   orphans, state distributions, merchant/order uniqueness, pending outbox/deliveries,
   statement reconciliation results, and deterministic sample hashes. Re-run
   reconciliation and webhook-specific invariants in a non-delivering test mode.
6. Use a short write freeze for final delta and cutover unless a tested change-capture
   plan exists. Do not point both old and new applications at writable copies.

### Backups and rollback

- Use Neon backup/PITR capabilities available to the selected plan, plus a separately
  encrypted logical backup policy where required. Confirm retention, restore point,
  access controls, and recovery-time objectives with the chosen Neon plan; none of
  these cloud operations is performed by this plan.
- Schedule backup verification and a restore drill into an isolated database/branch.
  Verify all table counts, constraints, sensitive-value decryption with the approved
  key, and application read-only smoke tests.
- Before accepting PostgreSQL writes, rollback can switch traffic to the frozen
  SQLite snapshot. After PostgreSQL has accepted writes, that snapshot is stale:
  rollback requires a tested reverse/delta migration or restoration to a new
  PostgreSQL target. Never silently route traffic back to stale SQLite.
- Keep migration versions forward-only where possible. If a DDL/data migration is
  reversible, test the reverse step against production-shaped synthetic data; do not
  claim rollback safety from a down-script alone.
- Recovery must cover worker crashes and expired job leases, orphaned outbox
  events, webhook retry backlogs, abandoned active slots, and statements imported
  before a crash. Idempotency and unique constraints are the final defense against
  replay.

## 7. Required test gates

All migration tests must use synthetic data and fake webhook receivers. Do not enable
Gmail, SMS, Android, bank connections, or real-money transactions.

1. **Schema/migration:** fresh PostgreSQL creation; every upgrade path; all table
   columns, types, defaults, FKs, delete actions, checks, unique and partial indexes;
   outbox trigger/insert behavior; schema drift detection; rollback and migration
   interruption.
2. **Repository contract:** async CRUD for all nine repositories; null/boolean/date/
   `BigInt`/JSON conversion; duplicate errors; affected-row semantics; legacy
   encrypted values; pagination/order stability.
3. **Payment concurrency:** simultaneous creation for the same merchant/order;
   different merchant IDs with the same order ID; simultaneous account activation;
   slot acquire/release; stale active/processing expiry; simultaneous enqueue and
   promotion; process kill mid-transaction; retryable deadlock/serialization handling.
4. **Lifecycle and reconciliation:** legal/illegal state transitions; observer
   ingestion remains disabled unless synthetic fixtures are directly injected in
   tests; OBSERVED_SUCCESS versus RECONCILED; statement source deduplication, UTR
   uniqueness, duplicate/ambiguous matches, and crash recovery.
5. **Webhook reliability:** status plus outbox atomicity; exactly-one logical event;
   concurrent worker claims; crash during delivery; retry lease expiry and backoff;
   duplicate delivery ID; raw-byte HMAC verification; method/amount/currency/order/
   merchant checks; COD not paid; receiver idempotency.
6. **Worker lifecycle:** restart recovery, graceful shutdown, lease expiry, duplicate
   worker processes, queue lag, webhook backlog, health/readiness and alert signals.
7. **Vercel preview:** request/response functions with Neon pooling under concurrent
   invocations; cold/warm starts; timeouts; raw-body preservation; allowed origins;
   checkout assets and return URLs; admin auth; no local filesystem database
   dependency; no process-local assumption for shared events.
8. **Operational recovery:** backup and restore, encryption-key continuity, secret
   rotation procedure, database outage fail-closed behavior, migration rollback gate,
   and incident recovery exercises.
9. **Multi-merchant sandbox:** Website A/B/C synthetic accounts; separate credentials,
   same order ID across merchants, cross-merchant access denied, merchant-specific
   webhook target/secret, and no secret in browser/network responses.

The current repository already has focused SQLite suites such as
`packages/core/src/__tests__/queue-timing.test.js`,
`statement-reconciliation.test.js`, `webhook-outbox-durability.test.js`,
`webhook-outbox-outcomes.test.js`, `webhook-engine.test.js`,
`packages/db/src/__tests__/db.test.js`, `schema-parity.test.js`, and Payment API
tests under `apps/payment-api/src/__tests__/`. These are useful behavior references,
not PostgreSQL evidence. The PostgreSQL suites must run against PostgreSQL and include
multi-connection/process concurrency, rather than only mocked query clients.

## 8. Phased implementation roadmap

Paths marked **new** are proposed implementation files; they do not exist yet. The
exact Neon driver and final worker package boundary remain decisions for the
implementation phase.

### Phase 1: PostgreSQL adapter and repository abstraction

- **Files:** `packages/db/src/database.js`; all nine files in
  `packages/db/src/repositories/`: `merchant.repository.js`,
  `receiving-account.repository.js`, `customer.repository.js`,
  `customer-session.repository.js`, `payment-session.repository.js`,
  `observation.repository.js`, `support-ticket.repository.js`,
  `audit-log.repository.js`, and `device.repository.js`;
  `packages/db/src/index.js`; `packages/db/package.json`; root `package.json` and
  `package-lock.json`;
  `packages/core/src/queue-engine.js`,
  `packages/core/src/recovery-engine.js`,
  `packages/core/src/statement-reconciliation.js`,
  `packages/core/src/webhook-engine.js`,
  `packages/core/src/attribution-engine.js`,
  `packages/core/src/verification-pipeline.js`;
  `apps/payment-api/src/routes/payments.routes.js`,
  `apps/payment-api/src/routes/checkout.routes.js`,
  `apps/payment-api/src/routes/pollers.routes.js`,
  `apps/payment-api/src/routes/admin.routes.js`,
  `apps/payment-api/src/routes/statement.routes.js`,
  `apps/payment-api/src/routes/customer.routes.js`,
  `apps/payment-api/src/routes/device.routes.js`;
  `apps/payment-api/src/index.js`;
  `apps/merchant-admin/src/index.js`, `apps/merchant-admin/src/server.js`,
  `apps/payment-help/src/index.js` and `apps/payment-help/src/server.js`.
  **New candidate:** a PostgreSQL adapter such as
  `packages/db/src/postgres-database.js`.
- **Dependencies:** choose supported Node PostgreSQL/Neon client; confirm async
  transaction/pool semantics and Vercel compatibility; preserve Node engine
  `>=24.22.1` from root `package.json`.
- **Potential breaking changes:** synchronous callers become async; result object,
  timestamp, boolean, JSON, `BigInt`, error-code, and retry semantics change;
  application callers and test fixtures require updates.
- **Tests:** adapter contract suite; one-client transaction tests; query/result
  conversion; pool acquisition/release; no implicit SQLite fallback; verify all route
  paths await database operations.
- **Completion criteria:** all runtime reads/writes go through an explicit, typed
  database contract; PostgreSQL connection works in test environment; all
  repositories and consumers are async; SQLite is only selected explicitly for local
  use if retained.

### Phase 2: Schema migration and data integrity tests

- **Files:** `packages/db/src/schema.sql`, `packages/db/src/sqlite-schema.sql`,
  `packages/db/src/migrate.js`,
  `packages/db/src/__tests__/schema-parity.test.js`,
  `packages/db/src/__tests__/db.test.js`,
  `packages/db/src/__tests__/auth-matrix.test.js`,
  `packages/db/src/__tests__/customer-reset.test.js`,
  `packages/db/src/__tests__/sqlite_verify.test.js`, and related repository tests.
  **New candidates:** `packages/db/src/migrations/postgres/0001_initial.sql`
  and later numbered files; a migration history table/runner; a controlled
  `scripts/migrate-sqlite-to-postgres.js` and import verification tests.
- **Dependencies:** Phase 1's selected database client; a disposable PostgreSQL
  instance in CI/test; agreed table/type/default and data-conversion policy.
- **Potential breaking changes:** boolean and timestamp representations; `DATE`
  conversion for statement lines; `BIGINT` parsing; trigger replacement; migration
  order; existing dirty/legacy SQLite rows may violate constraints.
- **Tests:** every table/FK/delete action/check/index including partial predicates;
  clean install and all supported upgrades; legacy outbox upgrade; duplicate and
  orphan preflight; synthetic import parity; outbox atomicity; interrupted/retried
  migrations.
- **Completion criteria:** executable versioned PostgreSQL migrations pass on fresh
  and upgrade databases; every schema invariant has a test; import validation reports
  exact counts and constraint failures; no migration silently swallows errors.

### Phase 3: Worker separation and reliable queue processing

- **Files:** `apps/payment-api/src/index.js`,
  `apps/payment-api/src/server.js`,
  `apps/payment-api/src/services/observer-poller.service.js`,
  `apps/payment-api/src/routes/payments.routes.js`,
  `apps/payment-api/src/routes/checkout.routes.js`,
  `apps/payment-api/src/routes/statement.routes.js`,
  `packages/core/src/queue-engine.js`, `packages/core/src/recovery-engine.js`,
  `packages/core/src/webhook-engine.js`,
  `packages/core/src/statement-reconciliation.js`,
  `apps/control-center/src/process-manager.js`,
  `apps/control-center/src/server.js`, and `scripts/start.js` only where local
  process behavior must remain compatible. **New candidate:** a persistent
  `apps/payment-worker/package.json` and `apps/payment-worker/src/index.js` (or an
  equivalent separate worker entrypoint).
- **Dependencies:** Phase 1 and 2; durable job/outbox schema; explicit decisions on
  worker lease length, retry limits, concurrency, and scheduler ownership.
- **Potential breaking changes:** API startup no longer runs timers/recovery;
  cross-process events replace in-memory EventEmitter/SSE broadcasts; jobs may be
  delayed during worker downtime; observer polling remains disabled and is not moved
  into Vercel.
- **Tests:** multi-worker queue/slot claims; leased job crash/reclaim; outbox replay;
  no duplicate deliveries; graceful stop; recovery after worker restart; queue and
  webhook lag alarms.
- **Completion criteria:** exactly one logical job claim under concurrency; work is
  durable, idempotent, observable, and restartable; API requests do not rely on
  process-local timers for payment lifecycle or webhook delivery.

### Phase 4: Vercel-compatible frontend and HTTP API

- **Files:** `vercel.json`;
  `apps/checkout-portal/vercel-entrypoint.js`,
  `apps/payment-api/vercel-entrypoint.js`,
  `apps/merchant-admin/vercel-entrypoint.js`,
  `apps/payment-help/vercel-entrypoint.js`, and
  `apps/coin-wallet-store/vercel-entrypoint.js` only if that optional store is
  included. Also review, but do not activate,
  `apps/control-center/vercel-entrypoint.js`,
  `apps/gmail-observer/vercel-entrypoint.js`, and
  `apps/sms-observer/vercel-entrypoint.js`.
  UI/API files include `apps/checkout-portal/src/index.js`,
  `apps/checkout-portal/src/server.js`, its public checkout/SDK assets,
  `apps/merchant-admin/src/index.js`, `apps/merchant-admin/src/server.js`,
  `apps/payment-help/src/index.js`, `apps/payment-help/src/server.js`,
  `apps/payment-api/src/index.js`, `apps/payment-api/src/server.js`, and the
  Payment API route files listed in Phase 1.
- **Dependencies:** Phases 1-3; deployed Neon connection configuration; verified
  runtime and bundle behavior; agreed public/private route boundaries.
- **Potential breaking changes:** long-lived SSE behavior, local filesystem assets,
  DB initialization at app startup, admin-to-Control-Center proxy routes, and
  function timeouts. The demo store's in-memory order maps also require replacement
  or a deliberate exclusion.
- **Tests:** Vercel build/preview; endpoint contract/auth tests; concurrent pool
  pressure; body and timeout bounds; raw webhook body; checkout iframe/CSP and
  navigation; cross-instance status/event behavior.
- **Completion criteria:** only stateless UI and validated short handlers use Vercel;
  all worker duties are elsewhere; no Vercel service writes a local SQLite file or
  depends on process-local state for correctness; observer routes are not enabled
  without separate approval.

### Phase 5: Environment configuration and deployment preparation

- **Files:** `.env.example`, `docs/CONFIGURATION.md`, `README.md`,
  `docs/DEPLOYMENT.md`, `packages/common/src/secrets.js`, `vercel.json`,
  `Dockerfile`, `docker-compose.yml`, `render.yaml`, `scripts/start.js`,
  `scripts/dev.js`, `scripts/start-render-demo.js`,
  `apps/control-center/src/process-manager.js`, and the new worker's startup files.
- **Dependencies:** hosting roles and secrets finalized; Neon plan and connection
  mode selected; deployment provider's Node runtime confirmed against `>=24.22.1`.
- **Potential breaking changes:** remove hosted use of `USE_SQLITE_FALLBACK`; split
  local and cloud configuration; replace local generated secret files with managed
  stable secrets; prevent app startup migrations and accidental observer startup.
- **Tests:** environment validation/fail-closed tests; secret continuity across
  API/worker; no secret output; config lint; production build configuration; launch
  checks with observers explicitly disabled.
- **Completion criteria:** documented separate local/test/hosted configurations;
  all secrets are managed and shared intentionally; migrations run once; API,
  worker, admin, and public surfaces have distinct deployment settings and health
  checks; no deploy has occurred without explicit user authorization.

### Phase 6: Sandbox-only end-to-end testing and monitoring

- **Files:** focused suites in `packages/db/src/__tests__/`,
  `packages/core/src/__tests__/`, and `apps/payment-api/src/__tests__/`;
  relevant `apps/merchant-admin/src/__tests__/` and
  `apps/coin-wallet-store/src/__tests__/`; `scripts/production-infrastructure.test.js`,
  `scripts/chaos-concurrency.test.js`, `scripts/verify-persistence-backup-recovery.js`;
  operational health/metrics code in `apps/payment-api/src/` and the worker package;
  deployment/runbook docs.
- **Dependencies:** Phases 1-5 and isolated PostgreSQL/Vercel preview environments
  using synthetic fixtures and fake webhook receivers only.
- **Potential breaking changes:** existing tests may assume synchronous DB access,
  one process, SQLite error messages, or no lease delays. Health semantics may change
  from liveness-only to readiness checks.
- **Tests:** all gates in Section 7; load/concurrency; crash/restart; backup/restore;
  webhooks and merchant isolation. Keep Gmail/SMS/Android and real-money testing
  disabled.
- **Completion criteria:** all required PostgreSQL and preview suites pass; backup
  restore and worker recovery are demonstrated; alerts cover database health, worker
  heartbeat/lag, oldest pending webhook, failed delivery, and migration state; no
  production or real-payment claim is made from synthetic tests.

## 9. Assumptions and unresolved decisions

1. **Neon client:** choose between a Node PostgreSQL pool and a Neon serverless
   driver only after testing transactions, prepared statements, pooler behavior,
   Vercel cold starts, and the persistent worker. No driver is selected here.
2. **Worker boundary:** decide whether to create a dedicated `apps/payment-worker`
   workspace or use a separate entrypoint/package. A dedicated package is the
   proposed default; it must not share process-local API timers.
3. **Customer tenancy:** decide whether gateway-global customer records and global
   email/mobile uniqueness are acceptable for multiple websites, or whether a
   separately approved tenant-scoping migration is needed.
4. **Tenant enforcement:** decide whether application-scoped queries are sufficient
   or whether to introduce PostgreSQL RLS. RLS is not present today and would require
   careful connection-local tenant context and pooled-connection tests.
5. **Coin Wallet Store:** decide whether it is part of the hosted target. If yes,
   its ledger and in-memory order state need their own migration and cross-instance
   tests; otherwise leave it as a local optional demo.
6. **SSE:** decide whether checkout can use existing polling or requires a shared
   event broker. The current process-local SSE registry cannot support multiple
   Vercel/API instances.
7. **Data cutover:** determine whether there is existing user data to migrate and
   define an acceptable write freeze, data retention, and rollback window before
   implementation.
8. **Statement/reconciliation policy:** define retention, audit requirements, and
   acceptable worker delay; preserve current reconciliation logic until separately
   approved.
9. **Admin boundary:** decide where Control Center/operator actions live. Do not
   expose its process-management surface through public Vercel routing.
10. **Availability targets:** choose Neon plan, connection limits, backup/PITR
    retention, recovery time/objectives, worker hosting, monitoring provider, and
    Vercel function limits. These cannot be established from repository code alone.

## Evidence and validation limits

Important evidence includes `packages/db/src/database.js`,
`packages/db/src/migrate.js`, `packages/db/src/schema.sql`,
`packages/db/src/sqlite-schema.sql`, `packages/db/src/repositories/*.js`,
`packages/core/src/webhook-engine.js`, `packages/core/src/queue-engine.js`,
`packages/core/src/recovery-engine.js`, `packages/core/src/statement-reconciliation.js`,
`apps/payment-api/src/index.js`, `apps/payment-api/src/server.js`,
`apps/payment-api/src/routes/*.routes.js`, `apps/coin-wallet-store/src/server.js`,
`apps/control-center/src/process-manager.js`, `vercel.json`,
`packages/db/src/__tests__/schema-parity.test.js`, and the repository's deployment and
integration documentation.

This plan is based on static source inspection. No PostgreSQL instance, Neon project,
Vercel build/deployment, database migration/import, package installation, payment,
observer, bank, Gmail, Android, backup restore, or runtime test was performed.
