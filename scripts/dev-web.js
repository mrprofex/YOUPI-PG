import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runMigrations } from '../packages/db/src/migrate.js';
import { startAdminServer } from '../apps/merchant-admin/src/index.js';
import { startControlCenter } from '../apps/control-center/src/index.js';
import { startHelpServer } from '../apps/payment-help/src/index.js';

const rootEnv = fileURLToPath(new URL('../.env', import.meta.url));
if (fs.existsSync(rootEnv) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(rootEnv);
}

const port = Number(process.env.PORT || 3000);
const configuredHelpPort = Number(process.env.HELP_PORTAL_PORT);
const helpPort = (configuredHelpPort && configuredHelpPort !== port) ? configuredHelpPort : 3001;
const appUrl = (process.env.APP_URL || process.env.PUBLIC_APP_URL || `http://localhost:${port}`).trim().replace(/\/+$/, '');

process.env.NODE_ENV = 'development';
process.env.YOUPI_MODE = 'localhost';
process.env.YOUPI_BIND_HOST = '127.0.0.1';
process.env.MERCHANT_ADMIN_BIND_HOST = '0.0.0.0';
process.env.MERCHANT_ADMIN_PORT = String(port);
process.env.HELP_PORTAL_PORT = String(helpPort);
process.env.YOUPI_OBSERVER_CHANNEL = 'DISABLED';
process.env.YOUPI_ALLOW_DEV_TOOLS = 'true';
process.env.YOUPI_ALLOW_DEMO_AUTH = 'true';
process.env.YOUPI_DISABLE_CLOUDFLARE_TUNNEL = 'true';
process.env.YOUPI_EXTERNAL_ADMIN = 'true';

// Route all public-facing URLs through the single exposed gateway origin on port 3000
process.env.PUBLIC_APP_URL = appUrl;
process.env.CHECKOUT_PUBLIC_URL = appUrl;
process.env.BASE_CHECKOUT_URL = appUrl;
process.env.BASE_ADMIN_URL = appUrl;
process.env.BASE_DEMO_STORE_URL = appUrl;
process.env.BASE_HELP_URL = appUrl;
process.env.COIN_STORE_PUBLIC_URL = appUrl;
process.env.PLATFORM_PUBLIC_URL = appUrl;

const previewFrameAncestors = [
  'https://aistudio.google.com',
  'https://makersuite.google.com',
  'https://aistudio.corp.google.com',
  'https://aistudio-prod.corp.google.com',
  'https://aistudio-preprod.corp.google.com',
  'https://aistudio-staging.corp.google.com',
  'https://aistudio-autopush.corp.google.com',
  'https://aistudio-dev.corp.google.com',
  'https://aistudio-internal.corp.google.com',
  'https://aistudio-preprod-internal.corp.google.com',
  'https://aistudio-staging-internal.corp.google.com',
  'https://aistudio-autopush-internal.corp.google.com',
  'https://aistudio-dev-internal.corp.google.com',
  'https://localhost.corp.google.com:26001',
];

const requiredOrigins = [appUrl, `http://localhost:${port}`, `http://127.0.0.1:${port}`];
const mergeList = (raw, extra, sep) => Array.from(new Set([...String(raw || '').split(/[\s,]+/).filter(Boolean), ...extra])).join(sep);

process.env.YOUPI_ALLOWED_ORIGINS = mergeList(process.env.YOUPI_ALLOWED_ORIGINS, requiredOrigins, ',');
process.env.YOUPI_ALLOWED_RETURN_ORIGINS = mergeList(process.env.YOUPI_ALLOWED_RETURN_ORIGINS, requiredOrigins, ',');
process.env.CHECKOUT_FRAME_ANCESTORS = mergeList(process.env.CHECKOUT_FRAME_ANCESTORS, [...requiredOrigins, ...previewFrameAncestors], ' ');
process.env.YOUPI_EMBED_FRAME_ANCESTORS = mergeList(process.env.YOUPI_EMBED_FRAME_ANCESTORS, [appUrl, ...previewFrameAncestors], ' ');

const migrationResult = runMigrations();
console.log(`[✓] Database ready. Default merchant: ${migrationResult.defaultMerchant.businessName}`);

// Bind port 3000 immediately so the platform health probe succeeds right away
const adminServer = await startAdminServer(port, { db: migrationResult.db });
console.log(`🚀 YOUPI PG web gateway listening on http://0.0.0.0:${port} (public: ${appUrl})`);

const cc = await startControlCenter();
const helpServer = await startHelpServer(helpPort);
await cc.processManager.startAll();

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  await Promise.allSettled([
    helpServer.close(),
    cc.close(),
    adminServer.close(),
  ]);
  try {
    migrationResult.db?.close?.();
  } catch {}
  process.exit(0);
};

process.on('exit', () => {
  for (const svc of cc.processManager.services) {
    if (svc.child && !svc.child.killed) {
      try { svc.child.kill('SIGTERM'); } catch {}
    }
  }
});

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

