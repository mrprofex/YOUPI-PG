# UPI Flow — Cloud Deployment Guide

This guide prepares the existing UPI Flow repository (internal package and API identifiers remain YouPI-PG) for a Vercel + Neon PostgreSQL deployment. It does not deploy, create a cloud database, configure OAuth, or activate real payment observers.

## Target topology

- Vercel: checkout, merchant/admin UIs, auth callbacks, and compatible short-lived HTTP API routes.
- Neon PostgreSQL: central merchant, payment, audit, queue/outbox, and platform authentication data.
- Separate persistent worker: expiry, queue promotion, webhook retries, recovery, and scheduled jobs.
- SMS, Gmail, Android, Cloudflare Tunnel, and real-money processing remain disabled until separately authorized.

## Neon setup

1. Create a Neon project and database.
2. Create a role and copy the pooled connection string.
3. Set `DATABASE_URL` to the Neon pooled connection URL.
4. Set `YOUPI_DB_DRIVER=postgres`.
5. Run migrations from an explicit migration job or a local shell:

```powershell
$env:DATABASE_URL="postgresql://..."
$env:YOUPI_DB_DRIVER="postgres"
npm run db:migrate:postgres
```

The migration runner is explicit. Application startup does not apply PostgreSQL migrations automatically.

Neon migration commands should run before traffic starts. The root package also provides `npm run db:migrate:postgres`.

## Vercel configuration

Set the following server-side environment variables:

- `DATABASE_URL`
- `YOUPI_DB_DRIVER=postgres`
- `ADMIN_API_TOKEN`
- `OBSERVER_API_TOKEN`
- `INTERNAL_SERVICE_TOKEN`
- `DEVICE_CREDENTIAL_KEY`
- `BLIND_INDEX_KEY`
- `ENCRYPTION_MASTER_KEY`
- `YOUPI_ALLOWED_ORIGINS`
- `CHECKOUT_FRAME_ANCESTORS`
- `CHECKOUT_PUBLIC_URL`
- `PUBLIC_APP_URL`
- `PLATFORM_SESSION_TTL_MS`
- `YOUPI_OBSERVER_CHANNEL=DISABLED`
- `YOUPI_ALLOW_DEMO_AUTH=true` only for explicit demo-mode deployments
- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`
- `GOOGLE_REDIRECT_URI`

Do not place server secrets in `NEXT_PUBLIC_*`, browser scripts, HTML, or Vercel build output.

The existing `vercel.json` exposes only the checkout portal, merchant admin, and help frontend surfaces. The payment API, observer services, control center, and coin-wallet demo store are not Vercel services. The API must run on a persistent or otherwise compatible separate origin and be configured through `PAYMENT_API_URL`.

## Google OAuth

Create an OAuth web application only after choosing a public callback origin. Configure:

- Authorized JavaScript origins: your Vercel public origin.
- Authorized redirect URI: `https://<host>/api/v1/auth/google/callback`.
- Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REDIRECT_URI`.

The callback validates a consumed, expiring, database-backed OAuth state and exchanges the code server-side.

If OAuth variables are absent, `GET /api/v1/auth/google/start` returns `503`. The demo login endpoint is explicitly synthetic and can be disabled.

## Merchant onboarding

The platform supports platform users and owner-scoped merchants. A platform session can:

- register at `/api/v1/auth/register`;
- create a merchant at `/api/v1/platform/me/merchants`;
- list owner merchants at `/api/v1/platform/me/merchants`;
- rotate credentials at `/api/v1/platform/me/merchants/:id/rotate-credentials`.

The existing payment API accepts:

- `X-Merchant-Id`
- `X-Merchant-Key`
- `Idempotency-Key`

The API key and webhook secret must remain only on the website backend.

## Existing payment API

Keep the existing contracts:

- `POST /api/v1/payments`
- `GET /api/v1/payments/:id`
- `GET /api/v1/checkout/:id/state`
- `POST /api/v1/checkout/:id/payment-done`
- `POST /api/v1/checkout/:id/cancel`
- `POST /api/v1/admin/statements/import`

Webhook requests use raw JSON bytes and HMAC-SHA256. `OBSERVED_SUCCESS` is not reconciled settlement. Only `RECONCILED` is eligible for payment fulfilment. `SUCCESS` for COD or counter methods is not proof of money received.

## Sandbox testing

Synthetic/demo test tools must remain disabled in production unless explicitly enabled. Do not enable `/simulate-observation`, SMS/Gmail/Android pollers, or real bank credentials for cloud testing.

Required tests:

- Neon migrations apply once and checksum changes are rejected.
- CRUD and transaction integrity.
- Concurrent session creation and slot acquisition.
- Merchant isolation.
- Password and platform session handling.
- Google state consumption.
- API key and webhook secret rotation.
- Webhook HMAC verification and delivery-ID deduplication.
- Queue promotion and outbox retry recovery.
- Worker graceful shutdown and restart.

## Worker hosting

Run `npm run start:worker` on a persistent Node.js host. Configure a health endpoint port:

- `WORKER_HEALTH_PORT=8081`
- `WORKER_HEALTH_HOST=0.0.0.0`

The worker must share Neon and has a `/health` endpoint. It owns queue expiry, queue promotion, startup recovery, outbox recovery, and webhook retry sweeps. Vercel and the worker must not both run timers.

## Database migration command

```powershell
npm run db:migrate:postgres
```

The migration runner requires `YOUPI_DB_DRIVER=postgres` and `DATABASE_URL`. It refuses SQLite fallback and schema changes are transaction-controlled.

## Backups and rollback

- Use Neon branches or point-in-time restore for pre-migration snapshots.
- Export or snapshot data before destructive data changes.
- Never edit an applied migration; add a forward migration.
- Rollback application code first if a migration is backward-incompatible, then restore/forward-fix schema only through a reviewed migration.
- For webhook or payment outages, preserve the database and replay outbox/deliveries through the worker rather than deleting delivery records.

## Production limitations

- PostgreSQL and Neon support is implemented at the adapter level, but live Neon testing and provider authorization are not claimed completed.
- No real Google OAuth credentials or Neon credentials were used.
- No real payment processor, SMS, Gmail, Android, or bank data was enabled.
- Super-admin UI/authentication, advanced merchant dashboard analytics, and provider integration remain separate work and must not be assumed complete.
