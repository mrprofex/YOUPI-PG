  import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDirectory = path.join(__dirname, 'migrations');

/**
 * Applies checked-in PostgreSQL migrations explicitly and in version order.
 * The schema is not migrated by Database construction or application startup.
 * @param {import('./database.js').Database} db
 * @returns {Promise<{ applied: string[] }>}
 */
export async function runPostgresMigrations(db) {
  if (!db?.isPostgres) {
    throw new Error('runPostgresMigrations requires a PostgreSQL Database instance.');
  }

  const filenames = (await fs.readdir(migrationsDirectory))
    .filter(filename => /^\d{3}_[a-z0-9_]+\.sql$/.test(filename))
    .sort();
  const applied = [];

  await db.transactionAsync(async () => {
    await db.queryOneAsync("SELECT pg_advisory_xact_lock(hashtext('youpi-pg-schema-migrations'))");
    await db.execAsync(`
      CREATE TABLE IF NOT EXISTS youpi_schema_migrations (
        version TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    for (const filename of filenames) {
      const version = filename.slice(0, 3);
      const sql = await fs.readFile(path.join(migrationsDirectory, filename), 'utf8');
      const checksum = crypto.createHash('sha256').update(sql).digest('hex');
      const existing = await db.queryOneAsync(
        'SELECT checksum FROM youpi_schema_migrations WHERE version = ?',
        [version]
      );
      if (existing) {
        if (existing.checksum !== checksum) {
          throw new Error(`Applied PostgreSQL migration ${version} has changed; add a new version instead.`);
        }
        continue;
      }

      await db.execAsync(sql);
      await db.executeAsync(
        'INSERT INTO youpi_schema_migrations (version, checksum) VALUES (?, ?)',
        [version, checksum]
      );
      applied.push(version);
    }
  });

  return { applied };
}
