#!/usr/bin/env bash
# HyperCode 租户开通器（S4）
#
# 用法:
#   ./provision.sh <slug> [--domain <host>]
#
# 策略：以 acme.env 为模板派生新租户 env（保证 compose 所需字段齐全），
#       只覆盖租户专属项：TENANT_ID / HOST_PORT / 数据目录 / 各类随机密钥。
#
# 幂等：同 slug 重复执行复用既有 env 与端口，仅 up -d。
set -euo pipefail

SLUG="${1:-}"
SRV=/opt/hypercode/workbench/deploy/tenant
TENANTS=/srv/hypercode/tenants
TEMPLATE="$TENANTS/acme.env"
REGISTRY="$TENANTS/registry.json"
BASE_PORT=18010

[ -n "$SLUG" ] || { echo "usage: provision.sh <slug> [--domain host]" >&2; exit 2; }
[[ "$SLUG" =~ ^[a-z0-9][a-z0-9-]{1,30}$ ]] || { echo "invalid slug: $SLUG" >&2; exit 2; }

GATEWAY="${HC_GATEWAY_HOST:-acme.cloud.awareliquid.ai}"
DOMAIN=""
if [ "${2:-}" = "--domain" ]; then DOMAIN="${3:-}"; fi

mkdir -p "$TENANTS" "$TENANTS/$SLUG/data"
# 容器以租户 uid 运行，数据目录必须归其所有（权限坑：否则写 session-signing-key 失败）
chown -R "${TENANT_UID:-1000}:${TENANT_GID:-1000}" "$TENANTS/$SLUG/data" 2>/dev/null || true
ENVFILE="$TENANTS/$SLUG.env"

port_taken() { ss -ltn 2>/dev/null | awk '{print $4}' | grep -q ":$1$"; }

if [ -f "$ENVFILE" ]; then
  PORT=$(grep -E '^HOST_PORT=' "$ENVFILE" | head -1 | cut -d= -f2)
  ACCESS_KEY=$(grep -E '^HYPERCODE_ACCESS_KEY=' "$ENVFILE" | head -1 | cut -d= -f2-)
  echo "reuse existing tenant: $SLUG port=$PORT"
else
  [ -f "$TEMPLATE" ] || { echo "template missing: $TEMPLATE" >&2; exit 1; }
  PORT=$BASE_PORT
  while port_taken "$PORT"; do PORT=$((PORT+1)); done
  ACCESS_KEY=$(openssl rand -hex 24)
  WORKER_TOKEN=$(openssl rand -hex 24)
  ENC_KEY=$(openssl rand -base64 32 | tr -d '\n')
  PG_PASSWORD=$(openssl rand -hex 20)

  cp "$TEMPLATE" "$ENVFILE"
  sed -i "s|^TENANT_ID=.*|TENANT_ID=$SLUG|" "$ENVFILE"
  sed -i "s|^HOST_PORT=.*|HOST_PORT=$PORT|" "$ENVFILE"
  sed -i "s|^HC_TENANT_DATA_DIR=.*|HC_TENANT_DATA_DIR=$TENANTS/$SLUG/data|" "$ENVFILE"
  sed -i "s|^PG_PASSWORD=.*|PG_PASSWORD=$PG_PASSWORD|" "$ENVFILE"
  sed -i "s|^WORKER_TOKEN=.*|WORKER_TOKEN=$WORKER_TOKEN|" "$ENVFILE"
  sed -i "s|^HYPERCODE_ACCESS_KEY=.*|HYPERCODE_ACCESS_KEY=$ACCESS_KEY|" "$ENVFILE"
  sed -i "s|^TOKEN_ENCRYPTION_KEY=.*|TOKEN_ENCRYPTION_KEY=$ENC_KEY|" "$ENVFILE"
  # Self-serve tenants must not inherit acme's rootless Docker socket. Until
  # per-tenant rootless daemons (or the shared sandbox pool) are available,
  # computer is disabled and the mount points at an empty file.
  mkdir -p "$TENANTS/$SLUG"
  touch "$TENANTS/$SLUG/no-docker.sock"
  sed -i "s|^TENANT_DOCKER_SOCKET=.*|TENANT_DOCKER_SOCKET=$TENANTS/$SLUG/no-docker.sock|" "$ENVFILE"
  if grep -q '^COMPUTER_ENABLED=' "$ENVFILE"; then
    sed -i "s|^COMPUTER_ENABLED=.*|COMPUTER_ENABLED=false|" "$ENVFILE"
  else
    echo 'COMPUTER_ENABLED=false' >> "$ENVFILE"
  fi
  PUBLIC_URL="${DOMAIN:+https://$DOMAIN}${DOMAIN:-https://$GATEWAY/t/$SLUG}"
  PUBLIC_ORIGIN=$(printf '%s' "$PUBLIC_URL" | sed -E 's#^(https?://[^/]+).*#\1#')
  sed -i "s|^PUBLIC_API_URL=.*|PUBLIC_API_URL=$PUBLIC_URL|" "$ENVFILE"
  sed -i "s|^ALLOWED_ORIGINS=.*|ALLOWED_ORIGINS=$PUBLIC_ORIGIN,https://cloud.awareliquid.ai,https://acme.cloud.awareliquid.ai,http://localhost:8081,http://127.0.0.1:8081,http://127.0.0.1:8792,http://localhost:8792|" "$ENVFILE"
  chmod 600 "$ENVFILE"
  echo "provisioned env: $ENVFILE (port=$PORT)"
fi

cd "$SRV"
docker compose -p "hc-$SLUG" --env-file "$ENVFILE" -f docker-compose.tenant.yml up -d 2>&1 | tail -3

echo "waiting for health on 172.19.0.1:$PORT ..."
ok=0
for i in $(seq 1 40); do
  if curl -fsS -m 5 "http://172.19.0.1:$PORT/api/health" >/dev/null 2>&1; then ok=1; echo "healthy"; break; fi
  sleep 3
done
[ "$ok" = "1" ] || { echo "health check timeout" >&2; exit 1; }

node -e '
const fs=require("fs");
const [file,slug,port,domain,key]=process.argv.slice(1);
let reg={};
try{ reg=JSON.parse(fs.readFileSync(file,"utf8")); }catch{}
reg[slug]={ slug, port:Number(port), domain: domain||null, accessKey:key, updatedAt:new Date().toISOString() };
fs.writeFileSync(file, JSON.stringify(reg,null,2));
' "$REGISTRY" "$SLUG" "$PORT" "$DOMAIN" "$ACCESS_KEY"
chmod 600 "$REGISTRY" 2>/dev/null || true
echo "registry updated: $REGISTRY"

# 路径式路由：/t/<slug>/ -> 本租户端口
HC_GATEWAY_CONF="${HC_GATEWAY_CONF:-/opt/awareness/nginx/conf.d/${GATEWAY}.conf}"
if [ -f "$HC_GATEWAY_CONF" ] && ! grep -q "location /t/${SLUG}/" "$HC_GATEWAY_CONF"; then
  python3 - "$HC_GATEWAY_CONF" "$SLUG" "$PORT" <<'PY'
import sys
path, slug, port = sys.argv[1], sys.argv[2], sys.argv[3]
s = open(path).read()
block = f"""
    location /t/{slug}/ {{
        proxy_pass http://172.19.0.1:{port}/;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_buffering off;
        proxy_read_timeout 3600s;
    }}
"""
idx = s.rstrip().rfind('}')
open(path, 'w').write(s[:idx] + block + s[idx:])
print('nginx path block added for ' + slug)
PY
  docker exec "${HC_NGINX_CONTAINER:-awareness-nginx}" sh -c 'nginx -t && nginx -s reload' >/dev/null 2>&1 || echo "warn: nginx reload failed" >&2
fi

if [ -n "$DOMAIN" ]; then
  bash "$SRV/enable-domain.sh" "$SLUG" "$DOMAIN" "$PORT" || echo "warn: enable-domain failed (DNS/cert?)" >&2
fi

echo "OK slug=$SLUG port=$PORT url=${DOMAIN:+https://$DOMAIN}${DOMAIN:-http://172.19.0.1:$PORT}"
echo "ACCESS_KEY=$ACCESS_KEY"
