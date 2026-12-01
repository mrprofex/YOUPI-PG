import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HelpServer } from './server.js';
export function startHelpServer(port = null, options = {}) {
  const finalPort = port || Number(process.env.HELP_PORTAL_PORT || 3000);
  const helpServer = new HelpServer(options);
  const rawServer = helpServer.createServer();

  // Bind to loopback unless explicitly overridden. These services hold admin/observer
  // credentials and are reached through a local Cloudflare Tunnel, so exposing every
  // network interface is unnecessary.
  const bindHost = process.env.YOUPI_BIND_HOST || '127.0.0.1';

  return new Promise(resolve => {
    const instance = rawServer.listen(finalPort, bindHost, () => {
      console.log(`[Payment Help Portal] Server listening on port ${finalPort}`);
      resolve({
        port: finalPort,
        close: () => new Promise((resolve, reject) => {
          instance.close(err => err ? reject(err) : resolve());
        })
      });
    });
  });
}

// Auto-run if executed directly as main script
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startHelpServer().catch(() => {});
}
