#!/usr/bin/env bash
# TopoForge 9.6.0: refuse to commit databases, keys and tokens (roadmap 10.7).
#
#   bash scripts/check-secrets.sh                 check every file git tracks (or would track)
#   bash scripts/check-secrets.sh --staged        only what is staged (used by the pre-commit hook)
#   bash scripts/check-secrets.sh --install-hook  run it automatically before every git commit
#
# A line that is a known false alarm can end with the comment  secrets-ok
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
MODE=all
case "${1:-}" in
  --staged) MODE=staged ;;
  --install-hook)
    [[ -d .git ]] || { echo "not a git repository: $ROOT" >&2; exit 2; }
    hook=.git/hooks/pre-commit
    if [[ -f "$hook" ]] && ! grep -q check-secrets "$hook"; then
      echo "A pre-commit hook already exists ($hook). Add this line to it yourself:"
      echo "  bash scripts/check-secrets.sh --staged || exit 1"
      exit 0
    fi
    printf '#!/usr/bin/env bash\n# TopoForge: stop commits that contain databases, keys or tokens\nbash scripts/check-secrets.sh --staged || exit 1\n' > "$hook"
    chmod +x "$hook"
    echo "Installed $hook: every git commit is checked first (skip once with: git commit --no-verify)."
    exit 0 ;;
  -h|--help) sed -n 2,9p "$0"; exit 0 ;;
esac

if [[ -d .git ]] && command -v git >/dev/null; then
  if [[ $MODE == staged ]]; then
    mapfile -t FILES < <(git diff --cached --name-only --diff-filter=ACMR)
  else
    mapfile -t FILES < <(git ls-files --cached --others --exclude-standard)
  fi
else
  mapfile -t FILES < <(find . -type f -not -path './.git/*' -not -path '*/node_modules/*' -not -path '*/.venv/*' \
    -not -path '*/dist/*' -not -path '*/__pycache__/*' -not -path '*/.patch-backup*' | sed 's#^\./##')
fi

BAD=()
# 1) files that must never be in the repository
for f in "${FILES[@]}"; do
  [[ -e "$f" ]] || continue
  case "$f" in
    *.db|*.db-wal|*.db-shm|*.db-journal|*.sqlite|*.sqlite3) BAD+=("$f: database file") ;;
    .env|*/.env|.env.*|*/.env.*) [[ "$f" == *.example ]] || BAD+=("$f: environment file") ;;
    secret.key|*/secret.key|*/.migration/*|.migration/*) BAD+=("$f: encryption key") ;;
    .patch-backup*|*/.patch-backup*) BAD+=("$f: patch backup folder (may hold old files)") ;;
    collector/.venv/*|*/node_modules/*) BAD+=("$f: installed packages") ;;
    topoforge-*.tar.gz|*/topoforge-*.tar.gz) BAD+=("$f: offline bundle (may contain the database and key)") ;;
    id_rsa|*/id_rsa|id_ed25519|*/id_ed25519|id_ecdsa|*/id_ecdsa) BAD+=("$f: SSH private key") ;;
  esac
done

# 2) secrets inside text files
PATTERNS=(
  '[Tt]oken [0-9a-f]{40}\b'
  '(netbox|zabbix|api)_?token["'"'"' ]*[:=][ ]*["'"'"'][0-9a-f]{32,}["'"'"']'
  'auth_secret["'"'"' ]*[:=][ ]*["'"'"'][0-9a-f]{32,}'
)
for f in "${FILES[@]}"; do
  [[ -f "$f" ]] || continue
  case "$f" in *.png|*.jpg|*.jpeg|*.gif|*.ico|*.woff|*.woff2|*.ttf|*.whl|*.gz|*.zip|*.pdf|*.docx|*.xlsx) continue ;; esac
  [[ "$f" == scripts/check-secrets.sh ]] && continue
  [[ $(stat -c %s "$f" 2>/dev/null || echo 0) -gt 2000000 ]] && continue
  # a private key = the BEGIN line followed by a line of key data (a placeholder text alone is fine)
  if grep -qE -- '-----BEGIN ([A-Z]+ )?PRIVATE KEY-----' "$f" 2>/dev/null; then
    n="$(grep -nE -A1 -- '-----BEGIN ([A-Z]+ )?PRIVATE KEY-----' "$f" | grep -E '^[0-9]+-[A-Za-z0-9+/=]{40,}$' | head -1 | cut -d- -f1)"
    [[ -n "$n" ]] && BAD+=("$f:$n: private key")
  fi
  for p in "${PATTERNS[@]}"; do
    while IFS= read -r hit; do
      [[ -z "$hit" ]] && continue
      [[ "$hit" == *secrets-ok* ]] && continue
      BAD+=("$f:${hit%%:*}: looks like a secret (${p:0:32}…)")
    done < <(grep -nE -- "$p" "$f" 2>/dev/null | cut -c1-200)
  done
done

if (( ${#BAD[@]} )); then
  echo "Secrets check: ${#BAD[@]} problem(s) — do not commit these:"
  printf '  %s\n' "${BAD[@]}"
  echo "Remove them from git (git rm --cached <file>), add them to .gitignore, or end a false alarm line with: secrets-ok"
  exit 1
fi
echo "Secrets check: OK (${#FILES[@]} files)"
