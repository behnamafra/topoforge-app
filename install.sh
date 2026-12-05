#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_USER="${SUDO_USER:-$(whoami)}"
NGINX_PORT="8080"
SERVER_NAME="_"
OFFLINE_MODE=0
SKIP_NGINX=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) NGINX_PORT="$2"; shift 2 ;;
    --server-name) SERVER_NAME="$2"; shift 2 ;;
    --offline) OFFLINE_MODE=1; shift ;;
    --skip-nginx) SKIP_NGINX=1; shift ;;
    -h|--help)
      echo "Usage: ./install.sh [--port 8080] [--server-name _] [--offline] [--skip-nginx]"
      exit 0
      ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
done

NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "ERROR: Node.js not found in PATH. Install Node.js v20+ or v22+ first."
  exit 1
fi
NODE_DIR="$(dirname "$NODE_BIN")"
NODE_ROOT="$(dirname "$NODE_DIR")"
echo "[1/5] Using Node.js: $NODE_BIN ($($NODE_BIN -v))"

echo "[2/5] Preparing backend dependencies..."
cd "$APP_DIR/backend"
if [[ "$OFFLINE_MODE" -eq 0 ]]; then
  npm install
else
  if [[ ! -d node_modules ]]; then
    echo "ERROR: Offline mode requires pre-bundled backend/node_modules."
    exit 1
  fi
  if ! "$NODE_BIN" -e "require('better-sqlite3')" >/dev/null 2>&1; then
    echo "Rebuilding better-sqlite3 offline using local Node headers ($NODE_ROOT)..."
    npm_config_nodedir="$NODE_ROOT" npm rebuild better-sqlite3
  fi
fi

echo "[3/5] Building and deploying frontend..."
cd "$APP_DIR/frontend"
if [[ "$OFFLINE_MODE" -eq 0 ]]; then
  npm install
  npm run build
elif [[ ! -d dist ]]; then
  npm run build
fi
sudo mkdir -p /var/www/topoforge
sudo rm -rf /var/www/topoforge/*
sudo cp -r dist/* /var/www/topoforge/

echo "[4/5] Configuring systemd service (topoforge.service)..."
sed \
  -e "s|__USER__|$APP_USER|g" \
  -e "s|__APP_DIR__|$APP_DIR|g" \
  -e "s|__NODE_BIN__|$NODE_BIN|g" \
  -e "s|__NODE_DIR__|$NODE_DIR|g" \
  "$APP_DIR/deploy/topoforge.service.template" | sudo tee /etc/systemd/system/topoforge.service >/dev/null

sudo systemctl daemon-reload
sudo systemctl enable topoforge.service
sudo systemctl restart topoforge.service

if [[ "$SKIP_NGINX" -eq 0 ]] && command -v nginx >/dev/null 2>&1; then
  echo "[5/5] Configuring Nginx on port $NGINX_PORT..."
  sed \
    -e "s|__PORT__|$NGINX_PORT|g" \
    -e "s|__SERVER_NAME__|$SERVER_NAME|g" \
    "$APP_DIR/deploy/nginx-topoforge.conf.template" | sudo tee /etc/nginx/sites-available/topoforge >/dev/null
  sudo ln -sf /etc/nginx/sites-available/topoforge /etc/nginx/sites-enabled/topoforge
  sudo nginx -t
  sudo systemctl reload nginx
else
  echo "[5/5] Skipping Nginx setup."
fi

echo ""
echo "TopoForge installed successfully!"
echo "Backend status: $(sudo systemctl is-active topoforge)"
echo "URL: http://<SERVER-IP>:${NGINX_PORT}"
