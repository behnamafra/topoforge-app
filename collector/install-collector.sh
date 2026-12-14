#!/usr/bin/env bash
# Install / upgrade the TopoForge collector (Python venv + systemd service).
#
#   Online :  bash collector/install-collector.sh
#   Offline:  (on an online machine with the same OS/arch/Python minor version)
#               bash collector/install-collector.sh --bundle      -> creates collector/wheels/
#             copy the repo (incl. collector/wheels/) to the offline server, then:
#               bash collector/install-collector.sh --offline
#
# Options: --user <name>  service user (default: same User= as topoforge.service)
#          --no-service   only build the venv
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODE=online; SVC_USER=""; WITH_SERVICE=1
while [[ $# -gt 0 ]]; do
  case "$1" in
    --offline) MODE=offline ;;
    --bundle) MODE=bundle ;;
    --user) SVC_USER="$2"; shift ;;
    --no-service) WITH_SERVICE=0 ;;
    *) echo "unknown option: $1" >&2; exit 1 ;;
  esac
  shift
done

PY="${PYTHON:-python3}"
"$PY" - <<'PYCHK' || { echo "ERROR: Python >= 3.10 required" >&2; exit 1; }
import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)
PYCHK
"$PY" -m venv --help >/dev/null 2>&1 || { echo "ERROR: python venv module missing (sudo apt install python3-venv)" >&2; exit 1; }

if [[ $MODE == bundle ]]; then
  mkdir -p "$HERE/wheels"
  "$PY" -m pip download --dest "$HERE/wheels" -r "$HERE/requirements.txt"
  echo "Wheels saved to $HERE/wheels (Python $("$PY" -c 'import sys;print(sys.version.split()[0])'))."
  exit 0
fi

echo "==> Creating venv in $HERE/.venv"
"$PY" -m venv "$HERE/.venv"
if [[ $MODE == offline ]]; then
  [[ -d "$HERE/wheels" ]] || { echo "ERROR: $HERE/wheels not found (run --bundle on an online machine first)" >&2; exit 1; }
  "$HERE/.venv/bin/pip" install --no-index --find-links "$HERE/wheels" -r "$HERE/requirements.txt"
else
  "$HERE/.venv/bin/pip" install --upgrade pip >/dev/null
  "$HERE/.venv/bin/pip" install -r "$HERE/requirements.txt"
fi
"$HERE/.venv/bin/python" -c "import paramiko, netmiko, pysnmp, pydantic; assert int(paramiko.__version__.split('.')[0]) < 4, 'paramiko must be <4 for legacy IOS'; print('    deps OK: paramiko', paramiko.__version__, '| netmiko', netmiko.__version__)"

[[ $WITH_SERVICE == 1 ]] || { echo "Done (venv only)."; exit 0; }

if [[ -z "$SVC_USER" ]]; then
  SVC_USER="$(systemctl show -p User --value topoforge 2>/dev/null || true)"
  SVC_USER="${SVC_USER:-$(id -un)}"
fi
BACKEND_PORT="$(systemctl show -p Environment --value topoforge 2>/dev/null | tr ' ' '\n' | sed -n 's/^PORT=//p')"
BACKEND_PORT="${BACKEND_PORT:-3001}"

echo "==> Installing systemd unit (user=$SVC_USER, backend port=$BACKEND_PORT)"
sed -e "s#__USER__#$SVC_USER#g" -e "s#__COLLECTOR_DIR__#$HERE#g" -e "s#__BACKEND_PORT__#$BACKEND_PORT#g" \
  "$HERE/deploy/topoforge-collector.service.template" | sudo tee /etc/systemd/system/topoforge-collector.service >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable --now topoforge-collector
sleep 2
sudo systemctl --no-pager --lines=5 status topoforge-collector || true
echo
echo "Logs:  sudo journalctl -u topoforge-collector -f"
