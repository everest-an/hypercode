#!/usr/bin/env bash
# Enable a verified HyperCode site custom domain on the shared edge.
# Usage (on the cloud host, after the domain has been bound and verified in HyperCode):
#   sudo ./enable-site-domain.sh <fqdn> [hostPort]
# Default upstream port 18100 is the shared HyperCode server on 127.0.0.1.
set -euo pipefail

FQDN="${1:?usage: enable-site-domain.sh <fqdn> [hostPort]}"
PORT="${2:-18100}"

NGINX_CONF_DIR="${HC_NGINX_CONF_DIR:-/opt/awareness/nginx/conf.d}"
CERTBOT_CONTAINER="${HC_CERTBOT_CONTAINER:-awareness-certbot}"
NGINX_CONTAINER="${HC_NGINX_CONTAINER:-awareness-nginx}"
WEBROOT="${HC_WEBROOT:-/var/www/certbot}"
GATEWAY_IP="${HC_GATEWAY_IP:-172.19.0.1}"
ACME_EMAIL="${HC_ACME_EMAIL:-e@awareness.market}"

echo "[1/3] Issue certificate for ${FQDN}"
docker exec "${CERTBOT_CONTAINER}" certbot certonly --webroot -w "${WEBROOT}" \
  -d "${FQDN}" --non-interactive --agree-tos --email "${ACME_EMAIL}" --keep-until-expiring

echo "[2/3] Write nginx host config and reload"
cat > "${NGINX_CONF_DIR}/${FQDN}.conf" <<NGX
server {
    listen 80;
    server_name ${FQDN};
    location /.well-known/acme-challenge/ { root /var/www/certbot; }
    location / { return 301 https://\$host\$request_uri; }
}

server {
    listen 443 ssl;
    http2 on;
    server_name ${FQDN};

    ssl_certificate     /etc/letsencrypt/live/${FQDN}/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/${FQDN}/privkey.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;
    ssl_session_cache   shared:SSL:10m;

    client_max_body_size 25m;

    location / {
        proxy_pass http://${GATEWAY_IP}:${PORT};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header X-Forwarded-Host \$host;
    }
}
NGX
docker exec "${NGINX_CONTAINER}" nginx -t
docker exec "${NGINX_CONTAINER}" nginx -s reload

echo "[3/3] Verify https://${FQDN}/"
curl -s -o /dev/null -w "https://${FQDN} -> %{http_code}\n" --max-time 15 "https://${FQDN}/" || true
