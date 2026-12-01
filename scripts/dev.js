import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runMigrations } from '../packages/db/src/migrate.js';
import { startControlCenter } from '../apps/control-center/src/index.js';

// Load shared settings before migrations and service discovery.
const rootEnv = fileURLToPath(new URL('../.env', import.meta.url));
if (fs.existsSync(rootEnv)) process.loadEnvFile(rootEnv);

// `npm run dev` is deliberately local-only regardless of values in .env or the shell.
process.env.NODE_ENV = 'development';
process.env.YOUPI_MODE = 'localhost';
process.env.YOUPI_BIND_HOST = '127.0.0.1';
process.env.YOUPI_OBSERVER_CHANNEL = 'DISABLED';
process.env.YOUPI_ALLOW_DEV_TOOLS = 'true';
process.env.YOUPI_DISABLE_CLOUDFLARE_TUNNEL = 'true';

console.log('====================================================');
console.log('🚀 Starting YOUPI PG (Development / Localhost Mode)');
console.log('====================================================');

// 1. Run database migrations & seeds
console.log('[1/2] Checking and applying database migrations...');
const migrationResult = runMigrations();
console.log(`[✓] Database ready. Default merchant: ${migrationResult.defaultMerchant.businessName}`);

// 2. Start Control Center supervisor and launch all services
console.log('[2/2] Launching Local Process Control Center...');
const cc = await startControlCenter();

console.log(`\n[✓] Control Center is online at: http://localhost:${cc.port}`);
console.log('[*] Starting all modular gateway services...\n');

await cc.processManager.startAll();

console.log('====================================================');
console.log('🟢 ALL SERVICES ONLINE & OPERATIONAL');
console.log('====================================================');
console.log(`• Merchant Login / Signup:      http://127.0.0.1:${process.env.MERCHANT_ADMIN_PORT || 6001}/`);
console.log(`• Merchant Workspace:           http://127.0.0.1:${process.env.MERCHANT_ADMIN_PORT || 6001}/platform`);
console.log(`• Operator Admin Dashboard:     http://127.0.0.1:${process.env.MERCHANT_ADMIN_PORT || 6001}/admin`);
console.log(`• Control Center (operator):    http://127.0.0.1:${cc.port}`);
console.log(`• Payment Core REST API:        http://127.0.0.1:${process.env.PAYMENT_API_PORT || 6100}`);
console.log(`• Customer Checkout Portal:     http://127.0.0.1:${process.env.CHECKOUT_PORTAL_PORT || 7000}/checkout/:id`);
console.log(`• YOUPI Showcase Store:         http://127.0.0.1:${process.env.COIN_STORE_PORT || 5000} (optional)`);
console.log('• Gmail, SMS and Android observers: DISABLED');
console.log('• Cloudflare Tunnel / public exposure: DISABLED');
console.log('• All services bind to:         127.0.0.1');
console.log('====================================================');
console.log('Press Ctrl+C to stop all services gracefully.');

// Handle graceful shutdown
const shutdown = async () => {
  console.log('\nStopping all services gracefully...');
  await cc.close();
  console.log('All processes terminated cleanly.');
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

