  import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Pool } from 'pg';
import { runMigrations } from './migrate.js';

const transactionContext = new AsyncLocalStorage();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '../../..');
const PG_RETRYABLE_STATES = new Set(['40001', '40P01']);

function boundedInteger(value, fallback, min, max) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

function postgresError(error) {
  return Boolean(error && PG_RETRYABLE_STATES.has(error.code));
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Synchronous SQLite database and async-capable PostgreSQL pool facade.
 *
 * Set `YOUPI_DB_DRIVER=postgres` explicitly to select hosted PostgreSQL. In that mode
 * `DATABASE_URL` is mandatory and migrations are never applied automatically.
 */
export class Database {
  /**
   * @param {{ driver?: 'sqlite'|'postgres', dbPath?: string, inMemory?: boolean,
   *   autoMigrate?: boolean, poolMax?: number, poolOptions?: object }} [options={}]
   */
  constructor(options = {}) {
    const driver = options.driver || process.env.YOUPI_DB_DRIVER || 'sqlite';
    if (driver !== 'sqlite' && driver !== 'postgres') {
      throw new Error(`Unsupported database driver "${driver}". Use "sqlite" or "postgres".`);
    }

    this.backend = driver;
    this.isPostgres = driver === 'postgres';
    this.closed = false;

    if (this.isPostgres) {
      const connectionString = process.env.DATABASE_URL;
      if (!connectionString) {
        throw new Error('YOUPI_DB_DRIVER=postgres requires DATABASE_URL; refusing SQLite fallback.');
      }

      const poolMax = boundedInteger(options.poolMax ?? process.env.YOUPI_DB_POOL_MAX, 5, 1, 10);
      this.pool = new Pool({
        connectionString,
        max: poolMax,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 5_000,
        maxLifetimeSeconds: 300,
        allowExitOnIdle: false,
        ...options.poolOptions
      });
      this.pool.on('error', error => {
        console.error('[db] idle PostgreSQL client error:', error.message);
      });
      return;
    }

    if (options.inMemory) {
      this.db = new DatabaseSync(':memory:');
    } else {
      let dbPath;
      if (options.dbPath) {
        dbPath = path.isAbsolute(options.dbPath)
          ? options.dbPath
          : path.resolve(process.cwd(), options.dbPath);
      } else if (process.env.SQLITE_DB_PATH) {
        dbPath = path.isAbsolute(process.env.SQLITE_DB_PATH)
          ? process.env.SQLITE_DB_PATH
          : path.resolve(repoRoot, process.env.SQLITE_DB_PATH);
      } else {
        dbPath = path.resolve(repoRoot, 'data/youpi_pg.sqlite');
      }
      const dir = path.dirname(dbPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      this.db = new DatabaseSync(dbPath);
    }

    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    try {
      this.db.exec('PRAGMA journal_mode = WAL;');
    } catch {}

    this._sqliteQueue = Promise.resolve();
    this._savepointId = 0;
    if (!options.inMemory && options.autoMigrate !== false) {
      ensureDatabaseInitialized(this);
    }
  }

  /**
   * Checks SQLite's core tables and applies the legacy SQLite migration path when absent.
   * PostgreSQL never uses this helper: use the explicit migration CLI instead.
   * @param {Database} db
   */
  static ensureDatabaseInitialized(db) {
    return ensureDatabaseInitialized(db);
  }

  normalizeSql(sql) {
    let parameter = 0;
    return sql.replace(/\?/g, () => `$${++parameter}`);
  }

  execute(sql, params = []) {
    this.assertOpen();
    if (this.isPostgres) {
      return this._queryPostgres(sql, params).then(result => ({
        changes: result.rowCount || 0,
        lastInsertRowid: null
      }));
    }
    return this.db.prepare(sql).run(...params);
  }

  run(sql, params = []) {
    return this.execute(sql, params);
  }

  query(sql, params = []) {
    this.assertOpen();
    if (this.isPostgres) return this._queryPostgres(sql, params).then(result => result.rows);
    return this.db.prepare(sql).all(...params);
  }

  queryOne(sql, params = []) {
    this.assertOpen();
    if (this.isPostgres) {
      return this._queryPostgres(sql, params).then(result => result.rows[0] || null);
    }
    return this.db.prepare(sql).get(...params) ?? null;
  }

  exec(sql) {
    this.assertOpen();
    if (this.isPostgres) return this._queryPostgres(sql).then(() => undefined);
    this.db.exec(sql);
  }

  async executeAsync(sql, params = []) {
    if (this.isPostgres) {
      const result = await this._queryPostgres(sql, params);
      return { changes: result.rowCount || 0, lastInsertRowid: null };
    }
    return this._sqliteAsync(() => this.execute(sql, params));
  }

  async queryAsync(sql, params = []) {
    if (this.isPostgres) return (await this._queryPostgres(sql, params)).rows;
    return this._sqliteAsync(() => this.query(sql, params));
  }

  async queryOneAsync(sql, params = []) {
    if (this.isPostgres) {
      const result = await this._queryPostgres(sql, params);
      return result.rows[0] || null;
    }
    return this._sqliteAsync(() => this.queryOne(sql, params));
  }

  async execAsync(sql) {
    if (this.isPostgres) {
      await this._queryPostgres(sql);
      return;
    }
    return this._sqliteAsync(() => this.exec(sql));
  }

  async _sqliteAsync(operation) {
    this.assertOpen();
    const context = transactionContext.getStore();
    if (context?.db === this) return operation();
    const queue = this._sqliteQueue;
    await queue;
    return operation();
  }

  async _queryPostgres(sql, params = []) {
    this.assertOpen();
    const context = transactionContext.getStore();
    const text = this.normalizeSql(sql);
    return context?.db === this && context.client
      ? context.client.query(text, params)
      : this.pool.query(text, params);
  }

  assertOpen() {
    if (this.closed) throw new Error('Database connection is closed.');
  }

  /**
   * Synchronous transaction API retained for SQLite-only legacy code.
   * Use transactionAsync for async callbacks. Promise-returning callbacks are rejected
   * and rolled back so they can never appear committed before settling.
   */
  transaction(callback, options = {}) {
    if (this.isPostgres) return this.transactionAsync(callback);

    const mode = options.mode || 'IMMEDIATE';
    const isNested = (this._transactionDepth || 0) > 0;
    const nextDepth = (this._transactionDepth || 0) + 1;
    const savepointName = `sp_${nextDepth}`;
    if (isNested) this.db.exec(`SAVEPOINT ${savepointName};`);
    else this.db.exec(`BEGIN ${mode} TRANSACTION;`);
    this._transactionDepth = nextDepth;

    try {
      const result = callback();
      if (result && typeof result.then === 'function') {
        throw new TypeError('Database.transaction() does not accept async callbacks; use transactionAsync().');
      }
      if (isNested) this.db.exec(`RELEASE SAVEPOINT ${savepointName};`);
      else this.db.exec('COMMIT;');
      return result;
    } catch (error) {
      try {
        this.db.exec(isNested ? `ROLLBACK TO SAVEPOINT ${savepointName};` : 'ROLLBACK;');
      } catch {}
      throw error;
    } finally {
      this._transactionDepth--;
    }
  }

  /**
   * Runs an async callback atomically. PostgreSQL transactions use one checked-out
   * client for every operation made through this Database instance, including nested
   * savepoints. For SQLite this method serializes async transactions and their queries.
   *
   * PostgreSQL retries are limited to serialization failures (40001) and deadlocks
   * (40P01); callbacks must therefore be safe to run again after rollback.
   * @template T
   * @param {() => Promise<T>|T} callback
   * @param {{ maxRetries?: number }} [options={}]
   * @returns {Promise<T>}
   */
  async transactionAsync(callback, options = {}) {
    this.assertOpen();
    const current = transactionContext.getStore();
    if (current?.db === this) {
      if (this.isPostgres) return this._nestedPostgresTransaction(callback, current);
      return this._nestedSqliteTransaction(callback, current);
    }
    if (!this.isPostgres) return this._sqliteTransactionAsync(callback);

    const maxRetries = boundedInteger(options.maxRetries, 2, 0, 5);
    for (let attempt = 0; ; attempt++) {
      const client = await this.pool.connect();
      let began = false;
      try {
        await client.query('BEGIN');
        began = true;
        const result = await transactionContext.run({ db: this, client, depth: 0 }, callback);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        if (began) {
          try {
            await client.query('ROLLBACK');
          } catch {}
        }
        if (!postgresError(error) || attempt >= maxRetries) throw error;
        await sleep(Math.min(25 * (2 ** attempt), 200) + Math.floor(Math.random() * 25));
      } finally {
        client.release();
      }
    }
  }

  async _nestedPostgresTransaction(callback, parent) {
    const savepoint = `youpi_sp_${++this._savepointId}`;
    await parent.client.query(`SAVEPOINT ${savepoint}`);
    const nested = { ...parent, depth: (parent.depth || 0) + 1 };
    try {
      const result = await transactionContext.run(nested, callback);
      await parent.client.query(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      try {
        await parent.client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        await parent.client.query(`RELEASE SAVEPOINT ${savepoint}`);
      } catch {}
      throw error;
    }
  }

  async _sqliteTransactionAsync(callback) {
    const previous = this._sqliteQueue;
    let release;
    const turn = new Promise(resolve => { release = resolve; });
    this._sqliteQueue = previous.then(() => turn);
    await previous;
    let began = false;
    try {
      this.db.exec('BEGIN IMMEDIATE TRANSACTION;');
      began = true;
      const result = await transactionContext.run({ db: this, depth: 0 }, callback);
      this.db.exec('COMMIT;');
      return result;
    } catch (error) {
      if (began) {
        try { this.db.exec('ROLLBACK;'); } catch {}
      }
      throw error;
    } finally {
      release();
    }
  }

  async _nestedSqliteTransaction(callback, parent) {
    const savepoint = `youpi_sp_${++this._savepointId}`;
    this.db.exec(`SAVEPOINT ${savepoint};`);
    try {
      const result = await transactionContext.run({ ...parent, depth: parent.depth + 1 }, callback);
      this.db.exec(`RELEASE SAVEPOINT ${savepoint};`);
      return result;
    } catch (error) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint};`);
        this.db.exec(`RELEASE SAVEPOINT ${savepoint};`);
      } catch {}
      throw error;
    }
  }

  withRetry(operation, maxRetries = 3, baseDelayMs = 50) {
    let attempt = 0;
    while (true) {
      try {
        return operation();
      } catch (error) {
        attempt++;
        if (attempt > maxRetries || !isRetryableSqliteError(error)) {
          if (isRetryableSqliteError(error)) {
            throw new DatabaseBusyError(
              `Database lock contention after ${attempt} retry attempt(s): ${error.message}`,
              error
            );
          }
          throw error;
        }
        const delay = Math.min(baseDelayMs * (2 ** (attempt - 1)), 500) + Math.floor(Math.random() * 20);
        const end = Date.now() + delay;
        while (Date.now() < end) {}
      }
    }
  }

  async withRetryAsync(operation, maxRetries = 3, baseDelayMs = 50) {
    let attempt = 0;
    while (true) {
      try {
        return await operation();
      } catch (error) {
        attempt++;
        const retryable = this.isPostgres ? postgresError(error) : isRetryableSqliteError(error);
        if (attempt > maxRetries || !retryable) {
          if (!this.isPostgres && retryable) {
            throw new DatabaseBusyError(
              `Database lock contention after ${attempt} retry attempt(s): ${error.message}`,
              error
            );
          }
          throw error;
        }
        await sleep(Math.min(baseDelayMs * (2 ** (attempt - 1)), 500) + Math.floor(Math.random() * 20));
      }
    }
  }

  close() {
    if (this.closed) return this.isPostgres ? Promise.resolve() : undefined;
    this.closed = true;
    if (this.isPostgres) return this.pool.end();
    this.db.close();
  }
}

export class DatabaseBusyError extends Error {
  constructor(message = 'Database lock contention timeout after bounded retries', originalError = null) {
    super(message);
    this.name = 'DatabaseBusyError';
    this.code = 'DATABASE_BUSY';
    this.isRetryable = true;
    this.originalError = originalError;
  }
}

export function isRetryableSqliteError(error) {
  if (!error) return false;
  const message = (error.message || '').toLowerCase();
  const code = (error.code || '').toUpperCase();
  return message.includes('database is locked') || message.includes('busy') ||
    code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED';
}

let defaultDbInstance = null;

/**
 * Returns the singleton adapter. PostgreSQL selection is explicit; it does not imply
 * migrations. The caller must run/await the migration CLI before serving traffic.
 * @param {{ driver?: 'sqlite'|'postgres', dbPath?: string, inMemory?: boolean,
 *   autoMigrate?: boolean, poolMax?: number }} [options={}]
 * @returns {Database}
 */
export function getDatabase(options = {}) {
  if (!defaultDbInstance) {
    defaultDbInstance = new Database(options);
    if (!defaultDbInstance.isPostgres && options.autoMigrate !== false) {
      ensureDatabaseInitialized(defaultDbInstance);
    }
  }
  return defaultDbInstance;
}

export function resetDatabaseSingleton() {
  const previous = defaultDbInstance;
  defaultDbInstance = null;
  return previous?.close();
}

/**
 * @param {Database} db
 */
export function ensureDatabaseInitialized(db) {
  if (db.isPostgres) {
    throw new Error('PostgreSQL schema is not initialized automatically; run the explicit database migration CLI.');
  }
  try {
    const row = db.queryOne("SELECT count(*) as count FROM sqlite_master WHERE type='table' AND name='merchants'");
    if (!row || Number(row.count) === 0) return runMigrations(db);
  } catch {
    return runMigrations(db);
  }
}
