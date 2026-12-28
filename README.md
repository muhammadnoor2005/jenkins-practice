# bluegreen-items-api

Small Express + PostgreSQL API, the deploy target for a blue/green Jenkins pipeline.

| Endpoint | Behaviour |
|---|---|
| `GET /health` | `SELECT 1` against Postgres. `200` ok, `503` if DB is down **or the process is draining** (SIGTERM). |
| `GET /version` | `{"git_sha": "...", "slot": "blue\|green"}` |
| `GET /api/items` | Latest 100 items. Each row records the `slot` and `git_sha` that wrote it. |
| `POST /api/items` | Body `{"name": "..."}` → `201`; `400` on invalid input. |
| `GET /metrics` | Prometheus: default process metrics, `http_requests_total`, `http_request_duration_seconds`, `app_info{git_sha,slot}`, `db_up`, `db_pool_connections_*`. |

## Config (env)
`DATABASE_URL` (required), `SLOT_COLOR` = `blue`|`green` (required, set at runtime so one image serves both slots),
`GIT_SHA` (baked in via `--build-arg`), `PORT` (3000), `DRAIN_DELAY_MS` (5000).

## Run locally (pinned images: node 26.15.1-alpine3.25, postgres 19.0-alpine3.25)
```sh
export GIT_SHA=$(git rev-parse --short HEAD 2>/dev/null || echo dev)
docker compose up -d --build        # db + blue(:3001) + green(:3002), shared Postgres
curl localhost:3001/version         # blue
curl localhost:3002/version         # green
curl -XPOST localhost:3001/api/items -H 'content-type: application/json' -d '{"name":"x"}'
curl localhost:3002/api/items       # written via blue, read via green
npm test                            # unit tests, no DB needed
```
Host DB port defaults to 5433 (`DB_HOST_PORT` to change).

## Zero-downtime notes
- Startup runs an idempotent migration under a Postgres advisory lock, so both slots can boot safely.
  Keep schema changes backward compatible (expand → deploy → contract): the old slot is still serving.
- On SIGTERM `/health` returns 503 for `DRAIN_DELAY_MS`, then in-flight requests finish before exit,
  so the load balancer drains the slot before it stops accepting connections.
   