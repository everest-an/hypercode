# HyperCode cloud backup and restore

Backups are created by `/opt/hypercode/backup-hypercode.sh` and run daily from `/etc/cron.d/hc-backup`.

## What is backed up

- `dumps/*.sql.gz`: `pg_dump` of every `hc-*-postgres-1` database (includes shared-pilot and all dedicated tenants)
- `files/shared-pilot-data.tar.gz`: shared runtime `/data` volume (files + session signing key)
- `files/srv-hypercode-tenants.tar.gz`: `/srv/hypercode/tenants` (users/registry, env files, per-tenant data)
- `files/cloud-web.tar.gz`: `/root/AwareLiquid-Web/web/cloud` static web bundle
- `config/`: Caddyfile, provisioning systemd unit, cron files, ops scripts
- `manifest.txt`

Backups are written to `/opt/hypercode/backups/hc-backup-<UTC>.tar.gz` with a `.sha256` file and mirrored to `66.42.50.14:/opt/hypercode-backups` (SSH port 2222, key `/root/.ssh/hc_backup_ed25519`). Local and remote copies are kept for 14 days.

Status is recorded in `/opt/hypercode/backups/last-success.json`; the monitor alerts if a backup is missing, stale (>36h), or offsite sync failed.

## Restore a backup

1. Pick a backup and verify it:
   ```bash
   sha256sum -c hc-backup-<ts>.tar.gz.sha256
   mkdir -p /tmp/hc-restore && tar -xzf hc-backup-<ts>.tar.gz -C /tmp/hc-restore
   ```
2. Stop the affected HyperCode containers (or the whole host maintenance window).
3. Restore a database (repeat for each `dumps/*.sql.gz`):
   ```bash
   gunzip -c dumps/hc-ws-xxxx.sql.gz | docker exec -i hc-ws-xxxx-postgres-1 psql -U hypercode -d hypercode
   ```
4. Restore shared runtime files (stop `hc-shared-pilot-server-1` first):
   ```bash
   tar -xzf files/shared-pilot-data.tar.gz -C /var/lib/docker/volumes/hc-shared-pilot_shared_data/_data
   ```
5. Restore tenant configs/data and web/config:
   ```bash
   tar -xzf files/srv-hypercode-tenants.tar.gz -C /srv/hypercode/tenants
   tar -xzf files/cloud-web.tar.gz -C /root/AwareLiquid-Web/web/cloud
   cp config/Caddyfile /root/M1/deploy/Caddyfile
   ```
6. Start containers and verify:
   ```bash
   docker compose -p hc-shared-pilot up -d   # or per-tenant compose stacks
   curl -fsS http://172.17.0.1:18100/api/health
   ```

Browser profiles (`shared_browser`) are not included because they contain session cookies and are large; users can re-authenticate. Browser profile volume is otherwise left untouched during a normal restore.

## Restore drill log

- 2026-12-27 UTC: restored `hc-backup-20261227T110619Z.tar.gz` (9 database dumps) on the production host into a throwaway `postgres:16-alpine` container. Shared and `acme` database restore succeeded; accounts/quotas/schema counts matched live (live record count differed by one because the backup snapshot predates the drill), shared `/data` archive contained the session signing key and files directory, and config/web archives extracted cleanly. Temporary container and extracted files were removed afterward.
