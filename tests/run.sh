#!/usr/bin/env bash
# TopoForge end-to-end tests.
#
#   bash tests/run.sh                 all API tests
#   bash tests/run.sh e2e940 e2e950   only these
#   bash tests/run.sh --list          list the tests
#   bash tests/run.sh --keep          keep the temporary folder (logs) afterwards
#   bash tests/run.sh --unit          only the unit tests (backend *.test.js + collector pytest), seconds
#   bash tests/run.sh --no-unit       skip the unit tests
#   TF_TMP_PARENT=/some/dir           where the temporary folder is made (default /tmp; CI uploads it)
#
# What it does, for every test:
#   - copies backend/ (code only, never database.db or secret.key) to a temporary folder
#   - starts that copy on port 3998 with an EMPTY database and its own secret key
#   - starts a fake NetBox (8099), a fake Zabbix (8098) and fake SSH / FortiGate devices (127.0.0.11-16)
#   - runs the test, then stops everything; the temporary folder is removed at the end
# The real service (topoforge, port 3001), its database, secret.key, NetBox and Zabbix are never touched.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TESTS="$ROOT/tests"
KEEP=0
LIST=0
UNIT=1
UNIT_ONLY=0
ONLY=()
for a in "$@"; do
  case "$a" in
    --keep) KEEP=1 ;;
    --list) LIST=1 ;;
    --unit) UNIT_ONLY=1 ;;
    --no-unit) UNIT=0 ;;
    -h|--help) sed -n 2,18p "$0"; exit 0 ;;
    *) ONLY+=("${a%.js}") ;;
  esac
done

mapfile -t ALL < <(cd "$TESTS/e2e" && ls e2e*.js | sed 's/\.js$//' | sort -V)
if (( LIST )); then
  for t in "${ALL[@]}"; do printf '%-8s %s\n' "$t" "$(sed -n 's#^// @title ##p' "$TESTS/e2e/$t.js" | head -1)"; done
  exit 0
fi
RUN=("${ALL[@]}")
(( ${#ONLY[@]} )) && RUN=("${ONLY[@]}")

# ---------------------------------------------------------------- checks
die() { echo "ERROR: $*" >&2; exit 2; }
command -v node >/dev/null || die "node not found"
command -v curl >/dev/null || die "curl not found"
[[ -d "$ROOT/backend/node_modules/better-sqlite3" ]] || die "backend/node_modules missing: run 'npm ci' in backend/ first"
PY="${TF_PY:-}"
[[ -z "$PY" && -x "$ROOT/collector/.venv/bin/python" ]] && PY="$ROOT/collector/.venv/bin/python"
[[ -z "$PY" ]] && PY="$(command -v python3 || true)"
HAVE_COLLECTOR=0
if [[ -n "$PY" ]] && "$PY" -c "import paramiko, netmiko, pysnmp, pydantic" 2>/dev/null; then HAVE_COLLECTOR=1; fi
busy() { (exec 3<>"/dev/tcp/$1/$2") 2>/dev/null; }
for hp in 127.0.0.1:3998 127.0.0.1:8098 127.0.0.1:8099 127.0.0.11:2222; do
  busy "${hp%:*}" "${hp#*:}" && die "port $hp is in use (another test run, or something else). Stop it first."
done

# ---------------------------------------------------------------- unit tests (no servers)
UNIT_FAILED=0
if (( UNIT || UNIT_ONLY )); then
  echo "Unit tests"
  while IFS= read -r f; do
    rel="${f#$ROOT/}"
    out="$(cd "$ROOT" && node "$rel" 2>&1)"; rc=$?
    line="$(printf '%s\n' "$out" | grep -E '[0-9]+ passed' | tail -1)"
    if (( rc == 0 )); then printf '  PASS  %-58s %s\n' "$rel" "$line"; else printf '  FAIL  %-58s %s\n' "$rel" "${line:-exit $rc}"; printf '%s\n' "$out" | grep -E 'FAIL|Error' | head -5 | sed 's/^/        /'; UNIT_FAILED=1; fi
  done < <(find "$ROOT/backend" -name '*.test.js' -not -path '*/node_modules/*' | sort)
  if [[ -f "$ROOT/scripts/check-secrets.sh" ]]; then
    out="$(bash "$ROOT/scripts/check-secrets.sh" 2>&1)"; rc=$?
    if (( rc == 0 )); then printf '  PASS  %-58s %s\n' "secrets check (scripts/check-secrets.sh)" "$(printf '%s' "$out" | tail -1 | sed 's/^Secrets check: //')"
    else printf '  FAIL  %-58s\n' "secrets check (scripts/check-secrets.sh)"; printf '%s\n' "$out" | sed -n '2,8p' | sed 's/^/      /'; UNIT_FAILED=1; fi
  fi
  if [[ -n "$PY" ]] && "$PY" -c "import pytest" 2>/dev/null; then
    out="$(cd "$ROOT/collector" && "$PY" -m pytest -q tests 2>&1 | tail -1)"; rc=${PIPESTATUS[0]}
    if [[ "$out" == *failed* || "$out" == *error* ]]; then printf '  FAIL  %-58s %s\n' "collector (pytest)" "$out"; UNIT_FAILED=1; else printf '  PASS  %-58s %s\n' "collector (pytest)" "$out"; fi
  else
    echo "  SKIP  collector (pytest not installed in the collector python)"
  fi
  echo
  if (( UNIT_ONLY )); then (( UNIT_FAILED )) && exit 1; exit 0; fi
fi

mkdir -p "${TF_TMP_PARENT:-/tmp}"
TMP="$(mktemp -d "${TF_TMP_PARENT:-/tmp}/topoforge-tests.XXXXXX")"
BK="$TMP/backend"
[[ "$(readlink -f "$BK")" == "$(readlink -f "$ROOT/backend")" ]] && die "refusing to run on the real backend folder"
PIDS=()
cleanup() {
  for p in "${PIDS[@]:-}"; do [[ -n "$p" ]] && kill "$p" 2>/dev/null; done
  sleep 0.3
  if (( KEEP )); then echo "Logs kept in $TMP"; else rm -rf "$TMP"; fi
}
trap cleanup EXIT INT TERM

echo "TopoForge tests · $(node --version) · collector tests: $([[ $HAVE_COLLECTOR == 1 ]] && echo "yes ($PY)" || echo "no (python with paramiko, netmiko, pysnmp, pydantic not found)")"
echo "Temporary folder: $TMP"

# ---------------------------------------------------------------- fake devices (once)
FAKES_PID=""
if (( HAVE_COLLECTOR )); then
  TF_ROOT="$ROOT" TF_TMP="$TMP" "$PY" "$TESTS/fakes/fake_devices.py" > "$TMP/fake_devices.log" 2>&1 &
  FAKES_PID=$!; PIDS+=("$FAKES_PID")
  for _ in $(seq 1 40); do grep -q "fakes up" "$TMP/fake_devices.log" 2>/dev/null && break; sleep 0.25; done
  grep -q "fakes up" "$TMP/fake_devices.log" || { echo "fake devices did not start:"; tail -5 "$TMP/fake_devices.log"; HAVE_COLLECTOR=0; }
fi

# SNMP agent for the sweep test (e2e5): the system's net-snmp snmpd on 127.0.0.1:16161, if installed
HAVE_SNMPD=0
SNMPD="$(command -v snmpd || ls /usr/sbin/snmpd 2>/dev/null || true)"
if [[ -n "$SNMPD" ]] && ! busy 127.0.0.1 16161; then
  mkdir -p "$TMP/snmp"
  cat > "$TMP/snmpd.conf" <<'CONF'
rocommunity public 127.0.0.1
sysName SW-SWEEP-01
sysDescr Cisco IOS Software, C2960X Software (C2960X-UNIVERSALK9-M), Version 15.2(7)E4, RELEASE SOFTWARE (fc2)
sysLocation TopoForge test
sysContact test
sysObjectID .1.3.6.1.4.1.9.1.1208
CONF
  SNMP_PERSISTENT_DIR="$TMP/snmp" "$SNMPD" -f -Lo -C -c "$TMP/snmpd.conf" udp:127.0.0.1:16161 > "$TMP/snmpd.log" 2>&1 &
  PIDS+=("$!"); sleep 0.5
  kill -0 "${PIDS[-1]}" 2>/dev/null && HAVE_SNMPD=1
fi

BASE_ENV=(PORT=3998 TOPOFORGE_DEVICE_READ_POLL_MS=300 TOPOFORGE_SCHEDULE_TICK_MS=1000 TOPOFORGE_ALERT_CHECK_MS=3600000 TOPOFORGE_CUSTOM_REFRESH_MS=1000)
SRV=(); NB=(); ZB=()
stop_test_servers() {
  for p in "${SRV[@]:-}" "${NB[@]:-}" "${ZB[@]:-}"; do [[ -n "$p" ]] && kill "$p" 2>/dev/null; done
  for p in "${SRV[@]:-}" "${NB[@]:-}" "${ZB[@]:-}"; do [[ -n "$p" ]] && wait "$p" 2>/dev/null; done
  SRV=(); NB=(); ZB=()
}
# the node that installed node_modules (an @env PATH must not switch to another node: native modules differ)
NODE_BIN="$(command -v node)"
start_test_servers() { # $1 = test name
  local t="$1" envline
  rm -rf "$BK" "$TMP/cfg"; mkdir -p "$BK" "$TMP/cfg"
  (cd "$ROOT/backend" && tar --exclude='./node_modules' --exclude='./database.db*' --exclude='./.patch-backup*' -cf - .) | (cd "$BK" && tar -xf -)
  ln -s "$ROOT/backend/node_modules" "$BK/node_modules"
  node "$TESTS/fakes/fake_netbox.js" > "$TMP/$t.netbox.log" 2>&1 & NB=($!)
  node "$TESTS/fakes/fake_zabbix.js" > "$TMP/$t.zabbix.log" 2>&1 & ZB=($!)
  envline="$(sed -n 's#^// @env ##p' "$TESTS/e2e/$t.js" | head -1)"
  envline="${envline//@FAKES@/$TESTS/fakes}"; envline="${envline//@TMP@/$TMP}"; envline="${envline//@PATH@/$PATH}"
  # shellcheck disable=SC2086
  (cd "$BK" && exec env "${BASE_ENV[@]}" TOPOFORGE_CONFIG_DIR="$TMP/cfg" $envline "$NODE_BIN" server.js) > "$TMP/$t.server.log" 2>&1 & SRV=($!)
  for _ in $(seq 1 60); do
    [[ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3998/api/sites)" == "401" ]] && return 0
    sleep 0.25
  done
  echo "backend did not start:"; tail -15 "$TMP/$t.server.log"; return 1
}

# ---------------------------------------------------------------- run
PASSED=(); FAILED=(); SKIPPED=()
for t in "${RUN[@]}"; do
  f="$TESTS/e2e/$t.js"
  [[ -f "$f" ]] || { echo "unknown test: $t"; FAILED+=("$t"); continue; }
  title="$(sed -n 's#^// @title ##p' "$f" | head -1)"
  if grep -q '^// @needs snmpd' "$f" && (( ! HAVE_SNMPD )); then
    printf '%-8s SKIP  %s (needs net-snmp snmpd: apt install snmpd)\n' "$t" "$title"; SKIPPED+=("$t"); continue
  fi
  if grep -q '^// @needs collector' "$f" && (( ! HAVE_COLLECTOR )); then
    printf '%-8s SKIP  %s (needs the collector python environment)\n' "$t" "$title"; SKIPPED+=("$t"); continue
  fi
  start_test_servers "$t" || { FAILED+=("$t"); stop_test_servers; continue; }
  started=$(date +%s)
  TF_ROOT="$ROOT" TF_PY="$PY" TF_CFG="$TMP/cfg" TF_TMP="$TMP" TF_BACKEND="$BK" \
    timeout 600 node "$f" > "$TMP/$t.out" 2>&1
  rc=$?
  summary="$(grep -E '[0-9]+ passed, [0-9]+ failed' "$TMP/$t.out" | tail -1)"
  secs=$(( $(date +%s) - started ))
  if (( rc == 0 )); then
    printf '%-8s PASS  %-52s %s (%ss)\n' "$t" "$title" "$summary" "$secs"; PASSED+=("$t")
  else
    printf '%-8s FAIL  %-52s %s (%ss)\n' "$t" "$title" "${summary:-exit $rc}" "$secs"; FAILED+=("$t")
    grep -E '^\s*(FAIL|ERROR)' "$TMP/$t.out" | head -8 | sed 's/^/           /'
    echo "           full output: $TMP/$t.out (use --keep to keep it)"
  fi
  stop_test_servers
done

echo
echo "Result: ${#PASSED[@]} passed, ${#FAILED[@]} failed, ${#SKIPPED[@]} skipped$( (( UNIT_FAILED )) && echo ' · unit tests FAILED')"
(( ${#FAILED[@]} )) && { echo "Failed: ${FAILED[*]}"; exit 1; }
(( UNIT_FAILED )) && exit 1
exit 0
