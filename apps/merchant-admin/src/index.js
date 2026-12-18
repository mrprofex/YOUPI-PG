import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AdminServer } from './server.js';
import { getDatabase, runMigrations, ensureDatabaseInitialized } from '@youpi/db';

export async function startAdminServer(port = null, options = {}) {
  const finalPort = port || Number(process.env.MERCHANT_ADMIN_PORT || 6001);
  const db = options.db || getDatabase();
  if (!db.isPostgres) {
    await ensureDatabaseInitialized(db);
    await runMigrations(db);
  }

  const adminServer = new AdminServer({ db, ...options });
  const rawServer = adminServer.createServer();

  // Bind to loopback unless explicitly overridden. These services hold admin/observer
  // credentials and are reached through a local Cloudflare Tunnel, so exposing every
  // network interface is unnecessary.
  const bindHost = process.env.MERCHANT_ADMIN_BIND_HOST || process.env.YOUPI_BIND_HOST || '127.0.0.1';

  return new Promise(resolve => {
    const instance = rawServer.listen(finalPort, bindHost, () => {
      console.log(`[Merchant Admin] Server listening on port ${finalPort}`);
      resolve({
        port: finalPort,
        close: async () => {
          await new Promise(cb => instance.close(cb));
          if (!options.db && typeof db.close === 'function') await db.close();
        }
      });
    });
  });
}

// Auto-run if executed directly as main script
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startAdminServer().catch(err => {
    console.error('[Merchant Admin] Failed to start:', err);
    process.exitCode = 1;
  });
}
