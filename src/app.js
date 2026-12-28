import express from 'express';
import client from 'prom-client';

const MAX_NAME_LEN = 200;

/**
 * Builds the Express app. `pool` only needs a pg-style `query(text, params)`,
 * which makes the app trivially testable without a database.
 * `state.shuttingDown` is flipped by the server on SIGTERM.
 */
export function createApp({ pool, config, state = { shuttingDown: false } }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '10kb' }));

  // ---- Prometheus ---------------------------------------------------------
  const register = new client.Registry();
  client.collectDefaultMetrics({ register });

  new client.Gauge({
    name: 'app_info',
    help: 'Build/deploy info; value is always 1',
    labelNames: ['git_sha', 'slot'],
    registers: [register],
  }).set({ git_sha: config.gitSha, slot: config.slot }, 1);

  const httpRequests = new client.Counter({
    name: 'http_requests_total',
    help: 'HTTP requests by method, route and status code',
    labelNames: ['method', 'route', 'status'],
    registers: [register],
  });
  const httpDuration = new client.Histogram({
    name: 'http_request_duration_seconds',
    help: 'HTTP request latency in seconds',
    labelNames: ['method', 'route', 'status'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
    registers: [register],
  });
  const dbUp = new client.Gauge({
    name: 'db_up',
    help: '1 if the last /health DB check succeeded, else 0',
    registers: [register],
  });
  for (const [suffix, key] of [['total', 'totalCount'], ['idle', 'idleCount'], ['waiting', 'waitingCount']]) {
    new client.Gauge({
      name: `db_pool_connections_${suffix}`,
      help: `pg pool ${key}`,
      registers: [register],
      collect() { this.set(pool[key] ?? 0); },
    });
  }

  app.use((req, res, next) => {
    const end = httpDuration.startTimer();
    res.on('finish', () => {
      // req.route is only set for matched routes -> bounded label cardinality.
      const labels = { method: req.method, route: req.route?.path ?? 'unmatched', status: res.statusCode };
      httpRequests.inc(labels);
      end(labels);
    });
    next();
  });

  // ---- Endpoints ----------------------------------------------------------
  app.get('/health', async (_req, res) => {
    if (state.shuttingDown) {
      return res.status(503).json({ status: 'draining', slot: config.slot });
    }
    try {
      await pool.query('SELECT 1');
      dbUp.set(1);
      res.status(200).json({ status: 'ok', db: 'up', slot: config.slot });
    } catch (err) {
      dbUp.set(0);
      res.status(503).json({ status: 'unhealthy', db: 'down', slot: config.slot, error: err.message });
    }
  });

  app.get('/version', (_req, res) => {
    res.json({ git_sha: config.gitSha, slot: config.slot });
  });

  app.get('/api/items', async (_req, res, next) => {
    try {
      const { rows } = await pool.query(
        'SELECT id, name, slot, git_sha, created_at FROM items ORDER BY id DESC LIMIT 100',
      );
      res.json({ items: rows, served_by: config.slot });
    } catch (err) { next(err); }
  });

  app.post('/api/items', async (req, res, next) => {
    const name = req.body?.name;
    if (typeof name !== 'string' || name.trim() === '' || name.length > MAX_NAME_LEN) {
      return res.status(400).json({ error: `"name" must be a non-empty string up to ${MAX_NAME_LEN} chars` });
    }
    try {
      const { rows } = await pool.query(
        `INSERT INTO items (name, slot, git_sha) VALUES ($1, $2, $3)
         RETURNING id, name, slot, git_sha, created_at`,
        [name.trim(), config.slot, config.gitSha],
      );
      res.status(201).json(rows[0]);
    } catch (err) { next(err); }
  });

  app.get('/metrics', async (_req, res, next) => {
    try {
      res.set('Content-Type', register.contentType).send(await register.metrics());
    } catch (err) { next(err); }
  });

  // ---- Errors -------------------------------------------------------------
  app.use((_req, res) => res.status(404).json({ error: 'not found' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid JSON' });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'payload too large' });
    console.error(JSON.stringify({ level: 'error', msg: err.message }));
    res.status(500).json({ error: 'internal error' });
  });

  return app;
}
