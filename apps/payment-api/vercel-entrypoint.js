import { createPaymentApp } from './src/index.js';

// Vercel invokes this module as a request handler. The native gateway router is
// reused unchanged; no payment rules are duplicated in the adapter.
const appPromise = createPaymentApp(null, {
  startBackgroundTasks: false,
  enableObserverPolling: false
});

export default async function handler(req, res) {
  const app = await appPromise;
  return app.rawServer.emit('request', req, res);
}
