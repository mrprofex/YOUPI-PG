# UPI Flow — Personal Local Development Setup

This guide configures one local YouPI-PG installation for personal experimentation. It does not configure a public gateway, banking observer, or real-money payment flow.

## Runtime and prerequisites

The root [`package.json`](../package.json) declares **Node.js `>=24.22.1`**. The lockfile has a looser engine field, but use the root package requirement. Check the version before installing:

```powershell
node --version
npm --version
```

If Node is older than `v24.22.1`, update Node.js 24 LTS using the official Windows installer or a Windows Node version manager, then open a new PowerShell window. This checkout was previously inspected with Node `v24.18.0`, which is below the project's declared minimum.

No separate SQLite installation or Docker is required. The database uses Node's built-in `node:sqlite`. Java/JDK is only relevant to a separately invoked Android APK build; do not build or install the observer app for this local setup.

## Install and start safely

From the repository root:

```powershell
npm ci
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
npm run dev
```

If `.env` already exists, keep it and edit it deliberately rather than overwriting it.

`npm run dev` is the local-development launcher. It loads the root `.env`, initializes the SQLite database and starts the Control Center with managed services. It now enforces:

- `NODE_ENV=development`, `YOUPI_MODE=localhost`, and `YOUPI_BIND_HOST=127.0.0.1`, even if the shell or `.env` requests another mode or host.
- Gmail and SMS observer services are skipped. The Android observer app is not started by this launcher.
- Cloudflare Tunnel commands (including a command saved in merchant branding) are not executed, and the admin tunnel-start route is disabled.
- Developer simulation endpoints are enabled only in this forced local development process.

Do not use `npm start` for this personal local setup; that is the production-oriented launcher. Do not enable a tunnel, deploy the services, pair an Android phone, configure Gmail OAuth, or enter bank credentials.

Local pages:

| Purpose | URL |
|---|---|
| Merchant login / signup | `http://127.0.0.1:6001/` |
| Merchant workspace | `http://127.0.0.1:6001/platform` |
| Operator admin dashboard | `http://127.0.0.1:6001/admin` |
| Control Center (process supervisor) | `http://127.0.0.1:8090` |
| Payment API health | `http://127.0.0.1:6100/health` |
| Checkout Portal | `http://127.0.0.1:7000` |
| Demo Store (optional) | `http://127.0.0.1:5000` |

Payment Help (`3000`) is not part of the Control Center's managed service list. Start it separately only if you need to inspect that optional app.

## Environment and local origins

`.env.example` provides local SQLite storage, loopback URLs, local browser origins, return URL origins, and checkout frame ancestors. Copy it to `.env`; keep `.env` untracked. Do not fill the Gmail/Android placeholders with credentials. Local apps on other ports need their exact `http://localhost:<port>` origin added to:

- `YOUPI_ALLOWED_ORIGINS`
- `YOUPI_ALLOWED_RETURN_ORIGINS`
- `CHECKOUT_FRAME_ANCESTORS`

Restart `npm run dev` after changing `.env`. The dev launcher deliberately overrides mode, bind host, and observer selection. It does not launch a tunnel.

SQLite is stored at `data/youpi_pg.sqlite`; local secrets are generated/persisted under `data/.secrets/`. Both locations are git-ignored. Do not copy these local secrets into a website's browser bundle or commit them.

The Control Center is an operator-only process supervisor, not the merchant landing page. Its process-control APIs require the admin bearer token. If `ADMIN_API_TOKEN` is not set in the launcher environment, the token is generated locally and stored in `data/.secrets/admin_api_token`; read it only in your local PowerShell window with `Get-Content .\data\.secrets\admin_api_token`. Do not paste it into chat, a browser URL, or source code. If `ADMIN_API_TOKEN` is explicitly configured, that environment value takes precedence.

## Local API and observer limitation

In non-test mode, the existing payment API refuses new UPI sessions when observer health is unavailable. This setup intentionally leaves observers off, so an attempted live UPI-session creation may return `503 OBSERVERS_UNHEALTHY`. This guide does not bypass that payment-core safety check. Use the repository's isolated synthetic tests for UPI creation, observation, webhook, and reconciliation behavior; do not enable real observers just to make the local API accept UPI sessions.

The checkout page can be inspected locally, but do not scan a QR code or initiate a transfer. Browser UI state is not a payment result.

For website integration patterns see [`WEBSITE_INTEGRATION.md`](./WEBSITE_INTEGRATION.md), [`EXPRESS_INTEGRATION.md`](./EXPRESS_INTEGRATION.md), and [`NEXTJS_INTEGRATION.md`](./NEXTJS_INTEGRATION.md). Safe synthetic checks are in [`LOCAL_TESTING.md`](./LOCAL_TESTING.md).
