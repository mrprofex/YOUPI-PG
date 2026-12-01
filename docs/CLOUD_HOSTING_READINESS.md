# YOUPI-PG Cloud Hosting Readiness Audit

**Audit date:** 2026-11-18
**Scope:** Static repository inspection only. No deployment, service startup, payment, observer, bank, or Gmail access was performed. No payment, verification, reconciliation, or other core logic was changed.

## Executive summary

The repository has Vercel service declarations and request-handler adapters, but the current gateway is not a serverless or horizontally scaled cloud application. Its runtime depends on a local SQLite file, in-process timers, in-memory SSE clients and rate-limit counters, and synchronous SQLite transactions. Vercel can plausibly host static/request-response surfaces, but it cannot provide the persistent API/worker/database behavior this implementation currently expects.

There is a PostgreSQL-looking schema file, but no PostgreSQL adapter, pool, runtime use of `DATABASE_URL`, or PostgreSQL integration test. The schema contains SQLite-only trigger/default syntax. PostgreSQL support is therefore **partial schema groundwork, not a working database backend**.

**Overall readiness: Not ready for a 24/7 Vercel deployment.**
**Estimated implementation complexity: High**, primarily because a PostgreSQL migration must preserve transaction, single-slot, queue, webhook outbox, and recovery invariants while moving timed work into durable workers.

This is a technical readiness assessment, not a security certification, production-readiness guarantee, or legal/regulatory approval.

## Current architecture

The system is a Node.js monorepo. The Payment API composes the repository adapters and payment engines, serves REST and SSE, and also starts expiry/queue, observer-polling, and webhook-retry timers. The Control Center starts and stops child Node processes. Checkout, merchant administration, help, observers, and the optional demo store are separate Node HTTP applications.

The native deployment model is process-oriented: `scripts/start.js` initializes the database, starts the Control Center, and asks its process manager to start services. `docker-compose.yml` runs this model in one container and attaches a persistent Docker volume at `/app/data`. This is a more natural fit for the current design than serverless functions, but the Compose setup still uses SQLite and does not provide automated backup/restore or independent worker supervision.

The root `vercel.json` defines eight Node services and rewrites. Each `vercel-entrypoint.js` constructs a native HTTP server and forwards a function invocation with `server.emit('request', req, res)`. The deployment guide itself describes Vercel Services as beta and says a persistent database and separate worker strategy are needed before production payment traffic (`vercel.json:1-96`, `apps/*/vercel-entrypoint.js`, `docs/DEPLOYMENT.md:105-120`). These declarations show an intended adapter, not a verified deployment: no Vercel build or live-function validation was performed in this audit.

## 1. Vercel compatibility

| Service | Purpose and current dependencies | Vercel assessment |
|---|---|---|
| **Payment API** (`6100`) | Payment/session REST API, SQLite repositories, queue/expiry and webhook retry daemons, observer poller, recovery, SSE. | **Not suitable as a standalone serverless gateway.** The handler can answer individual HTTP requests, but background intervals are not guaranteed to run continuously; in-memory timers and SSE clients are per warm function instance; SQLite file state is not a shared durable database. Keep API request handling and a durable worker on persistent compute, after database migration or while deliberately operating a single SQLite-backed instance. Evidence: `apps/payment-api/vercel-entrypoint.js:1-9`; `apps/payment-api/src/index.js:54-55,298-382,451-455`; `apps/payment-api/src/server.js:17-18,96-145`. |
| **Checkout Portal** (`7000`) | Checkout HTML, JavaScript SDK, static assets, and an HTTP proxy to the Payment API. Reads templates/assets from the deployed filesystem. | **Good candidate for static hosting or short request/response functions**, provided assets are included and API URLs/proxy behavior are configured. It is not the payment authority. Long-lived proxy streams/SSE should not be assumed reliable on a function platform. Evidence: `apps/checkout-portal/vercel-entrypoint.js:1-9`; `apps/checkout-portal/src/server.js:161-210,296-404`. |
| **Merchant Admin** (`6001`) | Admin UI/proxy, direct merchant/ticket repository reads, and proxy routes to the Control Center. | **Partial only.** Its HTTP UI/proxy can be adapted, but it opens its own local database and expects a Control Center service endpoint. Separate serverless services do not share the API service's SQLite file. Move data operations through the central API/shared database and keep process-control functions on a private persistent host. Evidence: `apps/merchant-admin/vercel-entrypoint.js:1-9`; `apps/merchant-admin/src/server.js:58-71,134-158`; `vercel.json:42-53`. |
| **Payment Help** (`3000`) | Mostly a static help page; startup creates a database client and migrations. | **Page itself can be static. As written, the Node entrypoint still initializes SQLite**, so it is not a database-free function. Evidence: `apps/payment-help/vercel-entrypoint.js:1-9`; `apps/payment-help/src/index.js:4-9`; `apps/payment-help/src/server.js:29-42,48-93`. |
| **Coin Wallet Store** (`5000`, optional demo) | Demo storefront and webhook/fulfilment handling. Uses a separate SQLite ledger for webhook receipts and once-only claims; proxies to checkout/API. | **Static storefront or short handlers are plausible, but webhook fulfilment is not serverless-safe as written.** Its local SQLite ledger must be replaced with durable shared storage and atomic claims before scaling across instances. Evidence: `apps/coin-wallet-store/vercel-entrypoint.js:1-9`; `apps/coin-wallet-store/src/server.js:120-221,253-340`. |
| **Control Center** (`8090`) | Spawns and supervises child processes, exposes process controls, retains an in-memory log buffer, streams logs with SSE. | **Not suitable for serverless.** `child_process.fork`, local scripts, process ownership, long-lived SSE, and the in-memory service registry require a persistent host. Keep it private; do not make it the public cloud control plane. Evidence: `apps/control-center/src/process-manager.js:17-80,168-185,201-276`; `apps/control-center/src/server.js:56-68,146-200`. |
| **Gmail Observer** (`6003`) | Gmail polling/OAuth and browser automation; has poll timers and a local processed-message ID file. | **Not suitable for serverless polling.** It needs durable polling, OAuth/session state, and browser/runtime support. A request handler does not provide a continuously running observer. Leave it disabled as requested. Evidence: `apps/gmail-observer/src/gmail-poller.js:60-85,136-197,346-365`; `apps/gmail-observer/src/browser-automator.js`; `apps/gmail-observer/vercel-entrypoint.js:1-9`. |
| **SMS Observer** (`6002`) | Google Messages/browser automation and SMS ingestion; browser launcher uses Chrome DevTools targets and WebSockets. | **Not suitable for serverless automation.** It depends on browser/device state and needs a persistent host. The Vercel entrypoint is only a request adapter, not a persistent browser worker. Leave it disabled as requested. Evidence: `apps/sms-observer/src/browser-automator.js:4,107,159-180,199-263,325`; `apps/sms-observer/src/server.js:15-17,75-122`; `apps/sms-observer/vercel-entrypoint.js:1-9`. |
| **Android Observer App** | Native Android notification-listener app sends observations to the API. | **Not a Vercel service.** It runs on an enrolled Android device as a native notification listener, not as a cloud function. Evidence: `apps/android-observer-app/app/src/main/java/com/youpi/observer/PaymentNotificationListenerService.java:1-18,51-86`; `apps/android-observer-app/driver.js`. |

### Long-lived work and connection behavior

- The Payment API starts a 1-second queue/expiry sweep, a configurable webhook-retry sweep (5 seconds by default), and an observer poller (1.5 seconds by default). These are process-local timers (`apps/payment-api/src/index.js:298-382`; `apps/payment-api/src/services/observer-poller.service.js:129-144`).
- Payment status and administrative events use SSE. The connected response objects are held in a per-process `Map`; events emitted by another API instance will not reach those clients (`apps/payment-api/src/server.js:17,96-145`; checkout SSE routes are in `apps/payment-api/src/routes/checkout.routes.js:2096-2125`). Control Center also streams its in-memory logs over SSE (`apps/control-center/src/server.js:56-68,171-200`).
- Observer code uses timed polling; browser automation uses the Chrome DevTools Protocol/WebSocket and local browser state. These are worker/container concerns, not short request handlers.
- Vercel can be considered for the checkout/help static surfaces and possibly short request/response adapters after validation. The Payment API, process supervisor, and any continuously running worker should not rely on Vercel invocation lifetime.

## 2. Database readiness

### What runs today

`packages/db/src/database.js` imports `DatabaseSync` from `node:sqlite`, opens `:memory:` or a local path (default `data/youpi_pg.sqlite`), creates the containing directory, and enables SQLite foreign keys, a 5-second busy timeout, and WAL mode (`packages/db/src/database.js:4,50-84`). The exported database is a process singleton (`:242-247`). There is no connection pool.

The SQLite schema contains 15 tables:

1. `merchants`
2. `payment_receiving_accounts`
3. `customers`
4. `customer_sessions`
5. `devices`
6. `payment_sessions`
7. `payment_observations`
8. `android_devices`
9. `webhook_deliveries`
10. `payment_webhook_outbox`
11. `support_tickets`
12. `ticket_messages`
13. `audit_logs`
14. `security_events`
15. `bank_statement_lines`

The corresponding `schema.sql` declares the same table names. Important SQLite invariants include foreign keys, positive payment amounts, a partial unique index limiting active/processing sessions per receiving account, a partial merchant/order uniqueness rule, unique attributed observations/statement source hashes, and a composite outbox primary key (`packages/db/src/sqlite-schema.sql:98-149,189-220,294-314`).

### PostgreSQL is not a working adapter

- The code path always constructs `DatabaseSync`; the SQL wrapper translates `$n` markers to SQLite `?` markers rather than connecting to PostgreSQL (`packages/db/src/database.js:4,94-138`).
- The root configuration guide lists `DATABASE_URL` and `USE_SQLITE_FALLBACK`, but source searches found no runtime database code consuming either variable. `Database` only reads `SQLITE_DB_PATH` (`packages/db/src/database.js:59-78`; `docs/CONFIGURATION.md:18-20`).
- `packages/db/src/migrate.js` is SQLite-specific: it inspects `sqlite_master` and `PRAGMA table_info`, uses SQLite DDL/defaults, and is the migration actually called by the application (`packages/db/src/migrate.js:26-74,96-170`). No versioned PostgreSQL migration runner was found.
- Repositories use SQLite query behavior, including `?` parameters and `rowid` (`packages/db/src/repositories/payment-session.repository.js:56-62`). Other migration/runtime SQL uses `PRAGMA`, `INSERT OR IGNORE`, `strftime`, and SQLite result shapes. A superficial placeholder rewrite cannot make this code PostgreSQL-compatible.
- The PostgreSQL-looking schema also contains SQLite-only syntax: `strftime(...)` as a default and a trigger body using `INSERT OR IGNORE` (`packages/db/src/schema.sql:208-220`). It cannot be treated as an executable PostgreSQL migration as written.
- The parity test compares extracted table and index names plus a small list of customer-column strings. It executes only `sqlite-schema.sql` against SQLite; it does not parse or run the PostgreSQL file on PostgreSQL, nor compare every column/default/FK/check/trigger (`packages/db/src/__tests__/schema-parity.test.js:18-117`).
- The two schema files are useful parity scaffolding, but schema-name parity is not runtime support. PostgreSQL transaction isolation, row locking, triggers, boolean handling, timestamp conversion, and query semantics have not been verified by a PostgreSQL integration test.

### What a managed PostgreSQL migration would require

1. Choose a real PostgreSQL client/pool and make database configuration explicit. Use a single authoritative database in hosted environments; remove the ambiguous SQLite fallback path so an outage cannot silently create a second, divergent dataset.
2. Port repository methods and all call sites to the chosen client contract. This is not a one-line adapter: the existing API is synchronous (`DatabaseSync`), while network database operations and transactions require asynchronous connection handling.
3. Create versioned, executable PostgreSQL migrations and test them against a real PostgreSQL instance. Replace SQLite-only DDL/functions and verify every table, column, default, foreign key, check, index, partial unique predicate, trigger/outbox behavior, and statement/reconciliation constraint.
4. Preserve payment invariants under concurrent writers. Rework slot acquisition and queue promotion using explicit PostgreSQL transactions and row-level locking/conditional updates; use a durable cross-worker claim strategy (for example row locks/leases) for queue and webhook jobs. Do not rely on an in-process mutex or SQLite's `BEGIN IMMEDIATE`.
5. Port and test all SQL differences: parameter placeholders, `rowid`, `PRAGMA`/`sqlite_master`, `INSERT OR IGNORE`, `strftime`/`datetime`, `MAX`, booleans, timestamps, and result/change-count handling.
6. Test crash/restart behavior, concurrent session creation, queue-slot exclusivity, outbox atomicity, statement import/reconciliation, and webhook retry claims against PostgreSQL. A managed service such as Neon would additionally require appropriate pooled connection use, TLS/configuration, migration operations, and a backup/restore drill.

Until that work is complete, **do not claim Neon/PostgreSQL support or production readiness**.

## 3. Background services and hosting requirements

The service registry is in `apps/control-center/src/process-manager.js:17-80`; ports shown below are defaults.

| Service | Purpose | Dependencies / state | Hosting requirement | Serverless? |
|---|---|---|---|---|
| Payment API (`6100`) | Merchant payment API, checkout status, verification/reconciliation routes, queue and webhooks | SQLite DB, in-memory event/SSE state, expiry/retry/poller timers | Persistent API process now; later a request API plus durable worker(s) and shared DB | **No, not as the complete service** |
| Checkout Portal (`7000`) | Checkout UI, SDK, assets, API proxy | Bundled templates/assets; central API URL | Static hosting or stateless HTTP host; long-lived streams should use a persistent API | **Yes for page/assets/short requests, subject to validation** |
| Merchant Admin (`6001`) | Admin UI, merchant/ticket data, Control Center proxy | Direct SQLite access, admin secrets, Control Center URL | Private web host or reworked UI backed only by central API; supervisor must stay private | **Partial** |
| Payment Help (`3000`) | Help UI | Calls DB initialization although current page is largely static | Prefer static hosting; as-written requires usable DB at startup | **Page: yes; current app: not cleanly** |
| Coin Wallet Store (`5000`, optional) | Demo storefront and webhook fulfilment | Separate local SQLite ledger, durable receipts/claims, API and checkout URLs | Demo only; persistent DB for the ledger | **Not safely as-written** |
| Gmail Observer (`6003`) | Gmail alert polling | OAuth credentials, processed-ID file, polling timer/browser automation | Persistent worker/container with protected state; disabled for this audit | **No** |
| SMS Observer (`6002`) | Google Messages/browser automation and SMS intake | Local/browser session, Chrome/CDP automation; Android is a separate observer path | Persistent host/device; disabled for this audit | **No** |
| Control Center (`8090`) | Spawns/stops services and streams logs | `child_process.fork`, local scripts, in-memory logs/SSE | Private, persistent operator host; replace with host orchestrator controls if cloud-managed | **No** |
| Android Observer | Reads allowed notifications and sends observations | Android OS notification-listener permission and paired device | Enrolled Android device; no cloud process | **No** |

`apps/payment-api/src/index.js` constructs the retry and expiry/promotion timers and runs recovery at API startup. That is not an independent worker process. `scripts/start.js` starts the process manager and all services; `ProcessManager.startAll()` defaults the observer channel to `ALL` when unset (`scripts/start.js:91-142`; `apps/control-center/src/process-manager.js:129-130,261-276`). Cloud/container launch configuration must explicitly keep observer services disabled; this audit did not start or enable them.

## 4. Multi-website and merchant isolation

The central API supports merchant-scoped payment creation: `POST /api/v1/payments` resolves the submitted `X-Merchant-Id`, verifies `X-Merchant-Key` (or requires the gateway admin credential), and stores the payment under that merchant (`apps/payment-api/src/routes/payments.routes.js:42-80,365-375`). The merchant row contains a per-merchant webhook URL, encrypted webhook secret, and API-key hash (`packages/db/src/schema.sql:7-20`; `packages/db/src/repositories/merchant.repository.js:7-20,66-71,139-177`). Payment sessions include `merchant_id`; a unique index is scoped to `(merchant_id, order_id)` (`packages/db/src/schema.sql:100-148`).

The intended pattern is:

```text
Website A backend -- merchant A ID/key --> central Payment API
Website B backend -- merchant B ID/key --> central Payment API
Website C backend -- merchant C ID/key --> central Payment API
                                           |
                               shared payment database
                               per-merchant webhook URL/secret
```

Each website should send its own credentials from its backend only. Its order IDs are scoped by the merchant record; the browser receives a checkout URL, not a merchant secret. A single shared central database is required for the merchant admin and API to see the same records.

Isolation is currently **application-level**, not separate database/schema isolation or PostgreSQL row-level security. Payment sessions, receiving accounts, support tickets, and webhook delivery rows carry merchant context, but no database RLS policies were found. Also, the gateway-wide `customers` table has globally unique email/mobile fields and no `merchant_id` column (`packages/db/src/schema.sql:38-60`); customer identity is therefore not tenant-isolated in the same way as merchant orders. The security/tenant model should explicitly decide whether that shared identity is intended before serving multiple sites.

Another operational detail: `rotateApiKey()` stores a hash for verification and also stores the raw key encrypted inside merchant branding so it can be recovered (`packages/db/src/repositories/merchant.repository.js:14-20,186-218`). The encryption key must be stable and supplied through the host's secret manager across all instances; generated `data/.secrets` files are local filesystem state (`packages/common/src/secrets.js:8-42,108-115`).

## 5. Reliability audit

| Area | Existing evidence | Cloud-readiness assessment |
|---|---|---|
| **Health checks** | API `/health` returns `status: UP` plus startup recovery counts (`apps/payment-api/src/index.js:395-404`). Other services have simple health routes. `ProcessManager` stores `healthPath` values (`apps/control-center/src/process-manager.js:17-80`). | Mostly liveness, not comprehensive readiness: no current DB connectivity, queue lag, webhook backlog, observer freshness, or dependency status check is included in the API health response. `healthPath` is declared in the process registry but no process-manager health-probe loop was found. |
| **Backups / restore** | `scripts/verify-persistence-backup-recovery.js` checkpoints WAL, uses `VACUUM INTO`, opens the copy, and compares counts for merchants, accounts, sessions, observations, and devices (`:31-93`). Compose mounts `/app/data` as a named volume (`docker-compose.yml:56-66`). | A manual SQLite snapshot/restore check exists, not a scheduled off-host backup service. The check compares a subset of tables and was not run. `render.yaml` declares a free service without a persistent disk; its start command is a placeholder that returns 503 for application paths (`render.yaml:1-25`; `scripts/start-render-demo.js:9-30`). |
| **Payment queue / expiry** | Queue/session state is stored in SQLite and slot acquisition uses transactions and unique indexes (`packages/core/src/queue-engine.js`; `packages/db/src/repositories/payment-session.repository.js:96-208`; schema partial indexes above). The API has a 1-second sweep (`apps/payment-api/src/index.js:298-348`). | Durable only relative to the same SQLite file and a running API process. No independently supervised job worker exists. Multi-replica correctness must be reimplemented and tested for PostgreSQL. |
| **Crash recovery** | `RecoveryEngine.recover()` expires overdue sessions, restores timers, promotes queues, and recovers webhook deliveries at API startup (`packages/core/src/recovery-engine.js`; `apps/payment-api/src/index.js:382`). | Useful single-process recovery, but it is startup-triggered. The Vercel service lifecycle does not guarantee a continuous worker or exactly-one recovery scheduler. |
| **Webhook retries** | SQLite outbox and webhook-delivery rows are persisted; API startup recovers outbox entries; retries use bounded batches, an atomic claim transaction, 10-second HTTP timeouts, max retry count (default 5), and backoff (5s, 30s, 2m, 10m, 1h) (`packages/db/src/sqlite-schema.sql:189-220`; `packages/core/src/webhook-engine.js:84-290,291-520`; `apps/payment-api/src/index.js:356-389`). | Good local durability scaffolding, but the retry scheduler is in the API process. Missing/unsafe webhook configuration can leave an event without a scheduled retry; operational alerting/replay is still needed. `webhook_deliveries` has no unique `(payment_id,event_type)` constraint, so concurrent dispatches across instances need a DB-level idempotent claim/uniqueness design. Keep merchant delivery-ID deduplication regardless. |
| **Duplicate request protection** | The API looks up by merchant/order and the schema has a partial unique merchant/order index. It checks method, amount and currency (`apps/payment-api/src/routes/payments.routes.js:170-185`; `packages/db/src/repositories/payment-session.repository.js:56-62`; `packages/db/src/sqlite-schema.sql:137-149`). | The `Idempotency-Key` header is accepted and saved, but it is not a unique key or the lookup key (`payments.routes.js:45,375`; `payment-session.repository.js:22,40`). Concurrent create requests still need database-backed idempotency semantics and a tested conflict response for multi-instance hosting. |
| **Worker restart** | The root launcher handles SIGINT/SIGTERM and calls Control Center shutdown (`scripts/start.js:127-142`). The process manager tracks child exits and can manually restart a service (`apps/control-center/src/process-manager.js:182-195,252-276`). | No automatic child restart/backoff was found. Child services do not register their own SIGTERM handlers in application startup files. Docker's `restart: unless-stopped` restarts the container if the container exits, not an individual child that exits while the supervisor remains alive; the health check alone does not provide worker recovery. |
| **Logging / monitoring** | Console logs and a 500-entry in-memory Control Center buffer; SSE log streaming (`apps/control-center/src/process-manager.js:84-111`; `apps/control-center/src/server.js:48-68,171-200`). | No durable centralized logs, metrics/traces, alert rules, retention policy, or documented webhook/queue SLOs were found. Timer/poller paths contain catch-and-continue behavior; some operational failures can be invisible without metrics/structured logging. |
| **Rate limiting** | `HttpServer` has a per-process in-memory `Map`; it limits POST requests by IP/path and prunes old buckets (`apps/payment-api/src/server.js:17-38`). | Not shared across function instances or API replicas and is not a distributed edge/WAF limit. Add provider-level limits and a shared strategy for sensitive endpoint quotas. |
| **Database pooling** | One `DatabaseSync` singleton per Node process (`packages/db/src/database.js:4,59-84,242-247`). | No network DB client or pool exists. A PostgreSQL migration needs bounded pooling, transaction-affine connections, serverless connection strategy if functions are used, and pool/timeout monitoring. |
| **Graceful shutdown** | The root process stops Control Center children; `ProcessManager.stopService()` sends SIGTERM and force-kills after a timeout (`scripts/start.js:127-142`; `apps/control-center/src/process-manager.js:201-249`). | The service startup files expose close functions, but the standalone child entrypoints do not register SIGTERM handlers. Verify request draining, timer disposal, in-flight webhook handling, and DB close behavior before cloud rollout. |
| **Failure visibility** | The API health check can report `UP`; poller/queue timer handlers often catch errors and continue. | A process can appear healthy while a dependency or background job is stalled. Add readiness probes and alerts for DB, worker heartbeat/lag, oldest pending webhook, and recovery outcomes. |

### Payment availability while observers are disabled

The API's UPI payment creation route enforces observer health outside tests. It returns `503 OBSERVERS_UNHEALTHY` when there is no fresh SMS observer heartbeat, even if the API and checkout pages are online (`apps/payment-api/src/routes/checkout.routes.js:167-178`; creation gate and response at `apps/payment-api/src/routes/payments.routes.js:271-283`). Since this audit must not enable observers, a cloud deployment with them disabled must be treated as UI/API architecture testing only—not as a functioning UPI acceptance flow. This gate was not bypassed.

## Recommended hosting architecture

**Near term (no core database rewrite):**

- Use Vercel only for website frontends and, after deployment-specific validation, static checkout/help assets.
- Run the existing Payment API as one always-on container/VM with a durable attached volume and a single SQLite database file. Do not scale it horizontally or put that file on an ephemeral filesystem.
- Keep Control Center private or replace it with host-native service management. Do not expose process-control endpoints publicly.
- Keep observer processes disabled as required. In this configuration, do not claim UPI payment acceptance works; the observer-health guard intentionally rejects new UPI sessions.
- Add off-host backups and perform a restore drill before trusting even test data.

**Target cloud architecture after migration work:**

```text
Website A/B/C backends
        | per-merchant ID + API key; never browser secrets
        v
HTTPS API service (container or validated request functions)
        | shared PostgreSQL, transactions and tenant-scoped queries
        +--> durable worker service: expiry/queue/recovery/webhook outbox
        +--> private admin/operator surface

Vercel/static CDN: checkout UI, SDK assets, website frontends
Managed PostgreSQL: authoritative shared state, backups/PITR, pooled connections
```

Start with one always-on API and one worker deployment to preserve a simple transaction/worker model. Scale API replicas only after all payment-slot, idempotency, webhook-claim, reconciliation, and tenant-isolation tests pass against PostgreSQL. Keep sensitive services/private operator interfaces off public routes, use a managed secret store, and keep webhook egress controls and rate limits outside a single function's memory.

## Phased implementation roadmap (not implemented)

1. **Hosting and boundaries (Low–Medium):** choose cloud host and threat model; decide which web surfaces are public, which admin routes are private, and whether customer identities are shared or tenant-scoped.
2. **PostgreSQL adapter and migrations (High):** implement a real async database client/pool, versioned Postgres migrations, stable encryption configuration, and remove/guard silent SQLite fallback for hosted environments.
3. **Invariant port (High):** port slot acquisition, queue promotion, state transitions, statement import/reconciliation, idempotency, and outbox delivery claims to explicit PostgreSQL transactions/locking; add real-Postgres integration and concurrency tests.
4. **Worker separation (High):** extract expiry, queue promotion, recovery, observer polling where applicable, and webhook retries into durable, supervised workers with leases/claims, bounded retries, graceful stop, and restart behavior.
5. **Web/function split (Medium):** host checkout/help/static assets on Vercel or a CDN; validate the API handler only after persistent storage and worker responsibilities are separated. Keep Control Center private and replace local `fork()` management with deployment-platform operations.
6. **Operations and recovery (High):** readiness checks, structured external logs, metrics/alerts, request-size and edge rate limits, webhook backlog monitoring, scheduled backups, restore drills, secret rotation, and incident procedures.
7. **Staged verification (High):** run synthetic/chaos tests with observers and real-money flows disabled; validate multiple merchants, duplicate requests, process restarts, duplicate/retried webhooks, and reconciliation before considering any production use.

## Audit checks and limits

- Static source/configuration inspection only; no test suite, build, typecheck, PostgreSQL instance, Vercel CLI/build, or cloud deployment was run.
- No observer was started, no bank/Gmail/Android account was accessed, and no payment was initiated.
- The report was cross-checked against the repository's declared Vercel configuration, service entrypoints, SQLite adapter/schema/migration, process manager, payment API startup, retry/recovery code, and hosting files.
- The root package declares Node.js `>=24.22.1` (`package.json:31-33`). The Vercel runtime configuration does not pin a Node version in `vercel.json`; verify that the chosen deployment runtime satisfies the repository's actual engine requirement.
