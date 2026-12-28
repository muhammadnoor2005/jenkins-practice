import pg from 'pg';

export function createPool(databaseUrl) {
  return new pg.Pool({
    connectionString: databaseUrl,
    max: 10,
    connectionTimeoutMillis: 2000, // fail fast when DB is unreachable (keeps /health snappy)
    query_timeout: 3000,
    idleTimeoutMillis: 30000,
  });
}

// Idempotent, additive schema. Blue and green may both start against the same
// database, so take an advisory lock to serialise them. Keep every change
// backward compatible (expand/contract) so the OLD slot keeps working.
const MIGRATION_LOCK_ID = 727274;

export async function migrate(pool) {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS items (
        id         BIGSERIAL PRIMARY KEY,
        name       TEXT        NOT NULL,
        slot       TEXT        NOT NULL,   -- which colour wrote the row
        git_sha    TEXT        NOT NULL,   -- which build wrote the row
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]).catch(() => {});
    client.release();
  }
}

export async function waitForDb(pool, { attempts = 30, delayMs = 1000, log = console } = {}) {
  for (let i = 1; i <= attempts; i++) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (err) {
      log.warn(`db not ready (${i}/${attempts}): ${err.message}`);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw new Error('database never became ready');
}
