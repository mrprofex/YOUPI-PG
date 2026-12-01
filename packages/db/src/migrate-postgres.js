  import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Database } from './database.js';
import { runPostgresMigrations } from './postgres-migrations.js';

const isDirectExecution = process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  const db = new Database({ driver: 'postgres' });
  try {
    const result = await runPostgresMigrations(db);
    console.log(result.applied.length
      ? `Applied PostgreSQL migrations: ${result.applied.join(', ')}`
      : 'PostgreSQL schema is already current.');
  } catch (error) {
    console.error(`PostgreSQL migration failed: ${error.message}`);
    process.exitCode = 1;
  } finally {
    await db.close();
  }
}
