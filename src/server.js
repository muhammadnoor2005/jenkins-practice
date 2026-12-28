import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createPool, migrate, waitForDb } from './db.js';

const config = loadConfig();
const pool = createPool(config.databaseUrl);
const state = { shuttingDown: false };

// Don't crash the process on idle-client errors (e.g. DB restart).
pool.on('error', (err) => console.error(JSON.stringify({ level: 'error', msg: `pool: ${err.message}` })));

await waitForDb(pool);
await migrate(pool);

const server = createApp({ pool, config, state }).listen(config.port, () => {
  console.log(JSON.stringify({ level: 'info', msg: 'listening', port: config.port, slot: config.slot, git_sha: config.gitSha }));
});
// Keep-alive longer than typical LB idle timeouts (nginx/ALB) to avoid sporadic 502s.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(JSON.stringify({ level: 'info', msg: 'shutdown', signal }));
  state.shuttingDown = true;                       // /health -> 503: LB stops routing here
  await new Promise((r) => setTimeout(r, config.drainDelayMs));
  server.close(async () => {                       // wait for in-flight requests
    await pool.end().catch(() => {});
    process.exit(0);
  });
  server.closeIdleConnections();
  setTimeout(() => process.exit(1), 15_000).unref(); // hard stop if something hangs
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
