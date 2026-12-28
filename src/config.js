const SLOTS = ['blue', 'green'];

export function loadConfig(env = process.env) {
  const slot = (env.SLOT_COLOR || '').toLowerCase();
  if (!SLOTS.includes(slot)) {
    throw new Error(`SLOT_COLOR must be one of ${SLOTS.join('|')} (got "${env.SLOT_COLOR ?? ''}")`);
  }
  if (!env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required');
  }
  return {
    port: Number(env.PORT || 3000),
    databaseUrl: env.DATABASE_URL,
    slot,
    gitSha: env.GIT_SHA || 'unknown',
    // How long to keep answering /health with 503 after SIGTERM so the
    // load balancer notices before we stop accepting connections.
    drainDelayMs: Number(env.DRAIN_DELAY_MS ?? 5000),
  };
}
