#!/usr/bin/env bash
# HyperCode cloud backup: Postgres dumps, shared runtime data, tenant configs/data,
# deployment config, and cloud web bundle. Keeps a local copy and an offsite copy.
set -euo pipefail
umask 077

BACKUP_ROOT="${BACKUP_ROOT:-/opt/hypercode/backups}"
OFFSITE_HOST="${OFFSITE_HOST:-66.42.50.14}"
OFFSITE_PORT="${OFFSITE_PORT:-2222}"
OFFSITE_USER="${OFFSITE_USER:-root}"
OFFSITE_DIR="${OFFSITE_DIR:-/opt/hypercode-backups}"
SSH_KEY="${SSH_KEY:-/root/.ssh/hc_backup_ed25519}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
MIN_OFFSITE_FREE_GB="${MIN_OFFSITE_FREE_GB:-1}"

TS="$(date -u +%Y%m%dT%H%M%SZ)"
STAGE="$BACKUP_ROOT/.stage-$TS"
TAR="$BACKUP_ROOT/hc-backup-$TS.tar.gz"

log() { echo "[$(date -u +%FT%TZ)] $*"; }

mkdir -p "$BACKUP_ROOT" "$STAGE/dumps" "$STAGE/files" "$STAGE/config/ops"
cleanup() { rm -rf "$STAGE" "$TAR.tmp" 2>/dev/null || true; }
trap cleanup EXIT

# 1. PostgreSQL dumps: shared runtime plus every dedicated tenant database.
for c in $(docker ps --format '{{.Names}}' | grep -E '^hc-.*-postgres-1$' | sort); do
  name="${c#hc-}"
  name="${name%-postgres-1}"
  log "dumping $c"
  docker exec "$c" pg_dump -U hypercode -d hypercode --clean --if-exists \
    | gzip -9 > "$STAGE/dumps/$name.sql.gz"
  gzip -t "$STAGE/dumps/$name.sql.gz"
done
dump_count="$(find "$STAGE/dumps" -maxdepth 1 -name '*.sql.gz' | wc -l)"
if [ "$dump_count" -lt 1 ]; then
  echo "no postgres dumps produced" >&2
  exit 1
fi

# 2. Shared runtime files volume (files and signing key).
SHARED_DATA="/var/lib/docker/volumes/hc-shared-pilot_shared_data/_data"
if [ -d "$SHARED_DATA" ]; then
  tar -czf "$STAGE/files/shared-pilot-data.tar.gz" -C "$SHARED_DATA" .
fi

# 3. Tenant registry, account metadata, env files, and per-tenant data dirs.
if [ -d /srv/hypercode/tenants ]; then
  tar -czf "$STAGE/files/srv-hypercode-tenants.tar.gz" -C /srv/hypercode/tenants .
fi

# 4. Cloud web bundle and deployment/ops config.
if [ -d /root/AwareLiquid-Web/web/cloud ]; then
  tar -czf "$STAGE/files/cloud-web.tar.gz" -C /root/AwareLiquid-Web/web/cloud .
fi
[ -f /root/M1/deploy/Caddyfile ] && cp /root/M1/deploy/Caddyfile "$STAGE/config/Caddyfile"
[ -f /etc/systemd/system/hypercode-provision.service ] && cp /etc/systemd/system/hypercode-provision.service "$STAGE/config/hypercode-provision.service"
[ -d /etc/systemd/system/hypercode-provision.service.d ] && cp -a /etc/systemd/system/hypercode-provision.service.d "$STAGE/config/"
cp /etc/cron.d/hc-* "$STAGE/config/" 2>/dev/null || true
cp /opt/hypercode/backup-hypercode.sh "$STAGE/config/ops/" 2>/dev/null || true
cp /opt/hypercode/monitor-hypercode.py "$STAGE/config/ops/" 2>/dev/null || true
cp /opt/hypercode/watchdog-tenants.sh "$STAGE/config/ops/" 2>/dev/null || true
[ -f /opt/hypercode/BACKUP_RESTORE.md ] && cp /opt/hypercode/BACKUP_RESTORE.md "$STAGE/config/ops/" || true
[ -f /opt/hypercode/workbench/deploy/tenant/provision-api.cjs ] && cp /opt/hypercode/workbench/deploy/tenant/provision-api.cjs "$STAGE/config/ops/" || true
[ -f /opt/hypercode/workbench/deploy/tenant/trust3-sync.cjs ] && cp /opt/hypercode/workbench/deploy/tenant/trust3-sync.cjs "$STAGE/config/ops/" || true
[ -f /opt/hypercode/workbench/deploy/tenant/trust3-admin.env ] && cp /opt/hypercode/workbench/deploy/tenant/trust3-admin.env "$STAGE/config/ops/" || true

{
  echo "timestamp=$TS"
  echo "host=$(hostname)"
  echo "postgres_dumps=$dump_count"
  echo "files:"
  find "$STAGE" -type f -printf '%P %s bytes\n' | sort
} > "$STAGE/manifest.txt"

tar -czf "$TAR.tmp" -C "$STAGE" .
mv "$TAR.tmp" "$TAR"
SHA="$(sha256sum "$TAR" | awk '{print $1}')"
SIZE="$(stat -c %s "$TAR")"
echo "$SHA  $(basename "$TAR")" > "$TAR.sha256"
log "local backup ok: $TAR ($SIZE bytes sha256=$SHA)"

write_status() {
  STATUS="$1" ERR="${2:-}" python3 - "$BACKUP_ROOT/last-success.json" "$TS" "$(date +%s)" "$TAR" "$SIZE" "$SHA" <<'PY'
import json, os, sys
path, ts, epoch, tar, size, sha = sys.argv[1:7]
data = {
    "timestamp": ts,
    "epoch": int(epoch),
    "file": os.path.basename(tar),
    "path": tar,
    "size_bytes": int(size),
    "size_mb": round(int(size) / 1048576, 2),
    "sha256": sha,
    "offsite": os.environ.get("STATUS") == "ok",
    "offsite_error": os.environ.get("ERR", "") or None,
}
tmp = path + ".tmp"
with open(tmp, "w") as f:
    json.dump(data, f)
os.replace(tmp, path)
PY
}
write_status pending "pending"

# Prune local backups older than retention window.
find "$BACKUP_ROOT" -maxdepth 1 -type f -name 'hc-backup-*.tar.gz' -mtime +"$RETENTION_DAYS" -delete || true
find "$BACKUP_ROOT" -maxdepth 1 -type f -name 'hc-backup-*.tar.gz.sha256' -mtime +"$RETENTION_DAYS" -delete || true
find "$BACKUP_ROOT" -maxdepth 1 -type d -name '.stage-*' -mtime +1 -exec rm -rf {} + 2>/dev/null || true

# Offsite mirror over SSH. Failure leaves offsite=false in last-success.json for the monitor.
OFFSITE_OK=0
OFFSITE_ERR=""
if [ ! -f "$SSH_KEY" ]; then
  OFFSITE_ERR="missing ssh key $SSH_KEY"
else
  base="$(basename "$TAR")"
  if ssh -n -i "$SSH_KEY" -p "$OFFSITE_PORT" -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new \
      "$OFFSITE_USER@$OFFSITE_HOST" \
      "mkdir -p '$OFFSITE_DIR' && test \$(df --output=avail -BG '$OFFSITE_DIR' | tail -1 | tr -dc '0-9') -ge $MIN_OFFSITE_FREE_GB" </dev/null; then
    if scp -i "$SSH_KEY" -P "$OFFSITE_PORT" -o BatchMode=yes -o ConnectTimeout=10 \
        "$TAR" "$TAR.sha256" "$OFFSITE_USER@$OFFSITE_HOST:$OFFSITE_DIR/" </dev/null; then
      if ssh -n -i "$SSH_KEY" -p "$OFFSITE_PORT" -o BatchMode=yes -o ConnectTimeout=10 \
          "$OFFSITE_USER@$OFFSITE_HOST" \
          "cd '$OFFSITE_DIR' && sha256sum -c '$base.sha256' && find '$OFFSITE_DIR' -maxdepth 1 -type f -name 'hc-backup-*.tar.gz' -mtime +$RETENTION_DAYS -delete && find '$OFFSITE_DIR' -maxdepth 1 -type f -name 'hc-backup-*.tar.gz.sha256' -mtime +$RETENTION_DAYS -delete" </dev/null; then
        OFFSITE_OK=1
      else
        OFFSITE_ERR="remote checksum verify failed"
      fi
    else
      OFFSITE_ERR="scp upload failed"
    fi
  else
    OFFSITE_ERR="offsite ssh precheck failed"
  fi
fi

if [ "$OFFSITE_OK" -eq 1 ]; then
  write_status ok ""
  log "offsite backup ok: $OFFSITE_USER@$OFFSITE_HOST:$OFFSITE_DIR/$base"
else
  write_status failed "$OFFSITE_ERR"
  log "offsite backup FAILED: $OFFSITE_ERR" >&2
  exit 1
fi
