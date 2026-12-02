# Shared runtime pilot

This stack is deliberately separate from the per-tenant stacks. It runs one
Postgres + one server + one browser worker, with many accounts resolved through
the `accounts` table (`SHARED_ACCOUNTS=1`).

## Build the server image

From `workbench/`:

```bash
docker build -f deploy/tenant/Dockerfile.server -t hypercode-server:shared .
```

## Configure

```bash
cp deploy/shared/.env.shared.example deploy/shared/.env.shared
chmod 600 deploy/shared/.env.shared
# fill in PG_PASSWORD, WORKER_TOKEN, BOOTSTRAP_ACCESS_KEY,
# TOKEN_ENCRYPTION_KEY, MODEL, OPENAI_API_KEY, PUBLIC_API_URL...
```

## Prepare the data volume

The server image runs as uid 1000:

```bash
docker volume create hc-shared-pilot_shared_data
docker run --rm -v hc-shared-pilot_shared_data:/data alpine \
  chown -R 1000:1000 /data
```

## Start

```bash
docker compose --env-file deploy/shared/.env.shared \
  -f deploy/shared/docker-compose.yml up -d
docker compose --env-file deploy/shared/.env.shared \
  -f deploy/shared/docker-compose.yml ps
curl -s http://127.0.0.1:18100/api/health
```

## Seed two pilot accounts

The Postgres port is bound to `127.0.0.1:18101`:

```bash
PGPASSWORD=... node scripts/shared-pilot-seed-pg.cjs \
  "postgresql://hypercode:<password>@127.0.0.1:18101/hypercode"
```

The script prints `email / owner / accessKey` for `alpha@pilot.local` and
`beta@pilot.local`.

## Verify isolation

```bash
curl -s -X POST http://127.0.0.1:18100/api/session \
  -H 'Content-Type: application/json' \
  -d '{"accessKey":"<alpha-key>"}'
```

Use the returned token to create and list a draft per account. Each account must
only see its own draft. The server's sessions, records, quotas and model usage
are all keyed by the same `owner`.

## Stop

```bash
docker compose --env-file deploy/shared/.env.shared \
  -f deploy/shared/docker-compose.yml down
```

This removes the containers; named volumes are kept. Add `-v` only when you are
sure the pilot data is disposable.
