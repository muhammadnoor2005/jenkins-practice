import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const config = { slot: 'green', gitSha: 'abc1234' };
let dbDown = false;
const rows = [];
const pool = {
  async query(text, params) {
    if (dbDown) throw new Error('connection refused');
    if (text.startsWith('SELECT 1')) return { rows: [{ '?column?': 1 }] };
    if (text.startsWith('INSERT')) {
      const row = { id: rows.length + 1, name: params[0], slot: params[1], git_sha: params[2], created_at: new Date().toISOString() };
      rows.unshift(row);
      return { rows: [row] };
    }
    return { rows: [...rows] };
  },
};
const state = { shuttingDown: false };
let server, base;

before(async () => {
  server = createApp({ pool, config, state }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const post = (path, body, raw = false) =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw ? body : JSON.stringify(body) });

test('GET /health -> 200 when DB is up', async () => {
  const res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).db, 'up');
});

test('GET /health -> 503 when DB is down, recovers after', async () => {
  dbDown = true;
  assert.equal((await fetch(`${base}/health`)).status, 503);
  dbDown = false;
  assert.equal((await fetch(`${base}/health`)).status, 200);
});

test('GET /health -> 503 while draining', async () => {
  state.shuttingDown = true;
  const res = await fetch(`${base}/health`);
  state.shuttingDown = false;
  assert.equal(res.status, 503);
  assert.equal((await res.json()).status, 'draining');
});

test('GET /version returns git sha and slot', async () => {
  assert.deepEqual(await (await fetch(`${base}/version`)).json(), { git_sha: 'abc1234', slot: 'green' });
});

test('POST then GET /api/items round-trips and records slot/sha', async () => {
  const res = await post('/api/items', { name: '  widget ' });
  assert.equal(res.status, 201);
  const created = await res.json();
  assert.equal(created.name, 'widget');
  assert.equal(created.slot, 'green');
  const list = await (await fetch(`${base}/api/items`)).json();
  assert.equal(list.items[0].id, created.id);
});

test('POST /api/items validates input', async () => {
  for (const body of [{}, { name: '' }, { name: 42 }, { name: 'x'.repeat(201) }]) {
    assert.equal((await post('/api/items', body)).status, 400);
  }
  assert.equal((await post('/api/items', '{bad json', true)).status, 400);
});

test('DB failure on /api/items -> 500 without leaking details', async () => {
  dbDown = true;
  const res = await fetch(`${base}/api/items`);
  dbDown = false;
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: 'internal error' });
});

test('GET /metrics exposes prometheus text with app_info and request counters', async () => {
  const res = await fetch(`${base}/metrics`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/plain/);
  const text = await res.text();
  assert.match(text, /app_info\{git_sha="abc1234",slot="green"\} 1/);
  assert.match(text, /http_requests_total\{method="GET",route="\/health",status="200"\}/);
  assert.match(text, /http_request_duration_seconds_bucket/);
  assert.match(text, /process_cpu_user_seconds_total/);
});

test('config requires valid SLOT_COLOR and DATABASE_URL', () => {
  assert.throws(() => loadConfig({ DATABASE_URL: 'x' }), /SLOT_COLOR/);
  assert.throws(() => loadConfig({ SLOT_COLOR: 'red', DATABASE_URL: 'x' }), /SLOT_COLOR/);
  assert.throws(() => loadConfig({ SLOT_COLOR: 'blue' }), /DATABASE_URL/);
  assert.equal(loadConfig({ SLOT_COLOR: 'Blue', DATABASE_URL: 'x' }).slot, 'blue');
});
