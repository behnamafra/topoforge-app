#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INCLUDE_DB=0
[[ "${1:-}" == "--include-db" ]] && INCLUDE_DB=1

VERSION="$(node -p "require('$APP_DIR/backend/package.json').version" 2>/dev/null || echo 'latest')"
OUT_FILE="$HOME/topoforge-offline-v${VERSION}.tar.gz"

EXCLUDES=(--exclude='*.tar.gz' --exclude='.git')
if [[ "$INCLUDE_DB" -eq 0 ]]; then
  EXCLUDES+=(--exclude='*.db' --exclude='*.db-wal' --exclude='*.db-shm' --exclude='*.sqlite' --exclude='*.sqlite3')
fi

tar -czf "$OUT_FILE" "${EXCLUDES[@]}" -C "$(dirname "$APP_DIR")" "$(basename "$APP_DIR")"
echo "Offline bundle created: $OUT_FILE"
echo "On target offline server run:"
echo "  tar -xzf $(basename "$OUT_FILE") && cd topoforge-app && ./install.sh --offline --port 8080"
