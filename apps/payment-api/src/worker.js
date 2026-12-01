  
  import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { PaymentStatus } from '@youpi/common';
import {
  getDatabase,
  ensureDatabaseInitialized,
  runMigrations,
  ReceivingAccountRepository,
  PaymentSessionRepository,
  MerchantRepository,
  AuditLogRepository
} from '@youpi/db';
import { QueueEngine, TimingEngine, RecoveryEngine, WebhookEngine } from '@youpi/core';

const __filename = fileURLToPath(import.meta.url);

export async function startPaymentWorker(options = {}) {
  const db = options.db || getDatabase();
  if (!db.isPostgres) {
    await ensureDatabaseInitialized(db);
    await runMigrations(db);
  }

  const eventEmitter = new EventEmitter();
  const accountRepo = new ReceivingAccountRepository(db);
  const sessionRepo = new PaymentSessionRepository(db);
  const merchantRepo = new MerchantRepository(db);
  const auditRepo = new AuditLogRepository(db);
  const queueEngine = new QueueEngine({
    sessionRepo,
    accountRepo,
    eventEmitter,
    auditRepo,
    activeDurationMs: Number(process.env.PAYMENT_ACTIVE_WINDOW_MS || 300000),
    processingDurationMs: Number(process.env.PAYMENT_PROCESSING_WINDOW_MS || 30000)
  });
  const timingEngine = new TimingEngine({
    sessionRepo,
    queueEngine,
    eventEmitter,
    auditRepo,
    activeDurationMs: Number(process.env.PAYMENT_ACTIVE_WINDOW_MS || 300000),
    processingDurationMs: Number(process.env.PAYMENT_PROCESSING_WINDOW_MS || 30000)
  });
  const webhookEngine = new WebhookEngine({
    db,
    merchantRepo,
    sessionRepo,
    maxRetries: Number(process.env.WEBHOOK_MAX_RETRIES || 5)
  });
  const recoveryEngine = new RecoveryEngine({
    db,
    sessionRepo,
    accountRepo,
    queueEngine,
    timingEngine,
    webhookEngine,
    auditRepo,
    eventEmitter
  });

  let stopping = false;
  let loopPromise = null;
  let lastWorkerError = null;
  let lastSuccessfulSweepAt = null;
  const intervalMs = Math.max(250, Number(options.intervalMs || process.env.WORKER_INTERVAL_MS || 1000));

  async function processDueWork() {
    const nowIso = new Date().toISOString();
    const expiredActive = await db.query(`
      SELECT id, receiving_account_id
      FROM payment_sessions
      WHERE status = 'ACTIVE' AND expires_at <= ?
      ORDER BY expires_at ASC
      LIMIT 500
    `, [nowIso]);
    for (const row of expiredActive) {
      await sessionRepo.transitionToTerminal(row.id, PaymentStatus.EXPIRED);
      if (row.receiving_account_id) await queueEngine.promoteNext(row.receiving_account_id);
    }

    const failedProcessing = await db.query(`
      SELECT id, receiving_account_id
      FROM payment_sessions
      WHERE status = 'PROCESSING' AND processing_expires_at <= ?
      ORDER BY processing_expires_at ASC
      LIMIT 500
    `, [nowIso]);
    for (const row of failedProcessing) {
      await sessionRepo.transitionToTerminal(row.id, PaymentStatus.FAILED);
      if (row.receiving_account_id) await queueEngine.promoteNext(row.receiving_account_id);
    }

    const vacantAccounts = await db.query(`
      SELECT id
      FROM payment_receiving_accounts
      WHERE is_active = 1 AND (is_slot_busy = 0 OR current_active_session_id IS NULL)
      ORDER BY id
      LIMIT 500
    `);
    for (const account of vacantAccounts) {
      await queueEngine.promoteNext(account.id);
    }

    await webhookEngine.recoverOutbox();
    await webhookEngine.retryPending();
    lastWorkerError = null;
    lastSuccessfulSweepAt = new Date().toISOString();
  }

  const recoveryStats = await recoveryEngine.recover();
  await processDueWork();

  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || '/', 'http://localhost').pathname;
    if (req.method !== 'GET' || pathname !== '/health') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Found' }));
      return;
    }

    try {
      await db.queryOne('SELECT 1 AS ok');
      if (lastWorkerError) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'DEGRADED',
          service: 'payment-worker',
          lastSuccessfulSweepAt
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'UP',
        service: 'payment-worker',
        timestamp: new Date().toISOString(),
        lastSuccessfulSweepAt,
        recoveryStats
      }));
    } catch (err) {
      console.error('[payment-worker] Health check failed:', err);
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'DOWN', service: 'payment-worker' }));
    }
  });

  const port = Number(options.port || process.env.WORKER_HEALTH_PORT || 8081);
  const host = options.host || process.env.WORKER_HEALTH_HOST || '0.0.0.0';
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  const runLoop = async () => {
    while (!stopping) {
      try {
        await processDueWork();
      } catch (err) {
        lastWorkerError = err;
        console.error('[payment-worker] Background work failed:', err);
      }
      if (stopping) break;
      await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
  };
  loopPromise = runLoop();

  return {
    server,
    db,
    async close() {
      stopping = true;
      timingEngine.destroy();
      if (loopPromise) await loopPromise;
      await new Promise((resolve, reject) => {
        server.close(err => err ? reject(err) : resolve());
        server.closeAllConnections?.();
      });
      if (!options.db && typeof db.close === 'function') await db.close();
    }
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  startPaymentWorker().then(worker => {
    console.log(`[payment-worker] Running health endpoint on port ${process.env.WORKER_HEALTH_PORT || 8081}`);
    const shutdown = () => {
      worker.close().then(() => process.exit(0)).catch(err => {
        console.error('[payment-worker] Graceful shutdown failed:', err);
        process.exitCode = 1;
      });
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  }).catch(err => {
    console.error('[payment-worker] Failed to start:', err);
    process.exitCode = 1;
  });
}
