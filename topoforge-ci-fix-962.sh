#!/usr/bin/env bash
# TopoForge 9.6.2 - Fix for the GitHub test run (tests only)
#
#  e2e961 replaced PATH for the test server, so on GitHub the server started with the runner's own
#  Node 22 instead of the Node 20 that built better-sqlite3 (ERR_DLOPEN_FAILED, "backend did not start").
#  tests/run.sh now starts the test server with the same node as the tests, and @env can use @PATH@.
#  Application code is not changed: no restart, no frontend build needed.
#
# Requires: topoforge-ping-961.sh (9.6.1) applied.
# Usage:    cd ~/topoforge-app && bash topoforge-ci-fix-962.sh
set -euo pipefail
cd "${1:-$(pwd)}"
NEW_VERSION="9.6.2"
TAG=962

[[ -f backend/server.js && -f tests/run.sh ]] || { echo "ERROR: run from topoforge-app root." >&2; exit 1; }
if grep -q 'NODE_BIN=' tests/run.sh; then echo "Already applied (9.6.2)."; exit 0; fi
[[ -f backend/modules/ping/ping.parse.js ]] || { echo "ERROR: apply topoforge-ping-961.sh (9.6.1) first." >&2; exit 1; }

BACKUP_DIR=".patch-backup-962-$(date +%Y%m%d-%H%M%S)"
FILES=(tests/run.sh tests/e2e/e2e961.js tests/README.md)
PATCH_FILE="$(mktemp)"
trap 'rm -f -- "$PATCH_FILE"' EXIT
cat > "$PATCH_FILE" <<'PATCH_EOF'
diff --git a/tests/README.md b/tests/README.md
index 831bc97..661c0a4 100644
--- a/tests/README.md
+++ b/tests/README.md
@@ -54,7 +54,7 @@ A test whose needs are missing is reported as `SKIP`, not as a failure.
 | `fakes/fake_netbox.js` | NetBox 4.x API with two sites (HQ, Branch), devices, interfaces, cables, VLANs, IPs; writable |
 | `fakes/fake_zabbix.js` | Zabbix 7 JSON-RPC: hosts, items, history, trends, problems, acknowledge |
 | `fakes/fake_devices.py` | SSH devices (IOS, NX-OS, Junos) from `collector/tests/recorded`, FortiGate REST |
-| `e2e/e2e*.js` | One file per release; the header says what it covers (`// @title`), what it needs (`// @needs`) and extra server settings (`// @env`; `@FAKES@` and `@TMP@` are replaced with the fakes folder and the temporary folder) |
+| `e2e/e2e*.js` | One file per release; the header says what it covers (`// @title`), what it needs (`// @needs`) and extra server settings (`// @env`; `@FAKES@`, `@TMP@` and `@PATH@` are replaced with the fakes folder, the temporary folder and the current PATH; the server always runs with the same node as the tests) |
 
 ## Writing a new test
 
diff --git a/tests/e2e/e2e961.js b/tests/e2e/e2e961.js
index b9a3fa2..9c36054 100644
--- a/tests/e2e/e2e961.js
+++ b/tests/e2e/e2e961.js
@@ -1,5 +1,5 @@
 // @title 9.6.1: ping - several pings per check, down after N failures, TCP ports, one check per address, history
-// @env PATH=@FAKES@/bin:/usr/local/bin:/usr/bin:/bin FAKE_PING_DIR=@TMP@/fakeping
+// @env PATH=@FAKES@/bin:@PATH@ FAKE_PING_DIR=@TMP@/fakeping
 // 9.6.1 end-to-end. The fake ping (tests/fakes/bin/ping) logs every call and can drop replies per host.
 const fs = require('fs');
 const path = require('path');
diff --git a/tests/run.sh b/tests/run.sh
index 08bd2a3..52134e7 100755
--- a/tests/run.sh
+++ b/tests/run.sh
@@ -132,6 +132,8 @@ stop_test_servers() {
   for p in "${SRV[@]:-}" "${NB[@]:-}" "${ZB[@]:-}"; do [[ -n "$p" ]] && wait "$p" 2>/dev/null; done
   SRV=(); NB=(); ZB=()
 }
+# the node that installed node_modules (an @env PATH must not switch to another node: native modules differ)
+NODE_BIN="$(command -v node)"
 start_test_servers() { # $1 = test name
   local t="$1" envline
   rm -rf "$BK" "$TMP/cfg"; mkdir -p "$BK" "$TMP/cfg"
@@ -140,9 +142,9 @@ start_test_servers() { # $1 = test name
   node "$TESTS/fakes/fake_netbox.js" > "$TMP/$t.netbox.log" 2>&1 & NB=($!)
   node "$TESTS/fakes/fake_zabbix.js" > "$TMP/$t.zabbix.log" 2>&1 & ZB=($!)
   envline="$(sed -n 's#^// @env ##p' "$TESTS/e2e/$t.js" | head -1)"
-  envline="${envline//@FAKES@/$TESTS/fakes}"; envline="${envline//@TMP@/$TMP}"
+  envline="${envline//@FAKES@/$TESTS/fakes}"; envline="${envline//@TMP@/$TMP}"; envline="${envline//@PATH@/$PATH}"
   # shellcheck disable=SC2086
-  (cd "$BK" && exec env "${BASE_ENV[@]}" TOPOFORGE_CONFIG_DIR="$TMP/cfg" $envline node server.js) > "$TMP/$t.server.log" 2>&1 & SRV=($!)
+  (cd "$BK" && exec env "${BASE_ENV[@]}" TOPOFORGE_CONFIG_DIR="$TMP/cfg" $envline "$NODE_BIN" server.js) > "$TMP/$t.server.log" 2>&1 & SRV=($!)
   for _ in $(seq 1 60); do
     [[ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3998/api/sites)" == "401" ]] && return 0
     sleep 0.25
PATCH_EOF

echo "==> Dry run..."
MODE=""
if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1 \
   && git apply --whitespace=nowarn --check "$PATCH_FILE" 2>/tmp/topoforge-$TAG-apply.err; then
  MODE=git
elif command -v patch >/dev/null 2>&1 && patch -p1 --dry-run --forward --fuzz=3 < "$PATCH_FILE" >/tmp/topoforge-$TAG-patch.out 2>&1 \
   && ! grep -qiE "FAILED|reject|malformed" /tmp/topoforge-$TAG-patch.out; then
  MODE=patch
else
  echo "ERROR: the patch does not fit these files. Nothing was changed." >&2
  cat /tmp/topoforge-$TAG-apply.err /tmp/topoforge-$TAG-patch.out 2>/dev/null | grep -iE "error|FAILED|hunk" | head -20 >&2
  git status --short -- tests 2>/dev/null | head -20 >&2 || true
  exit 1
fi
echo "    OK ($MODE)"

mkdir -p "$BACKUP_DIR"
for f in "${FILES[@]}" backend/package.json backend/package-lock.json frontend/package.json frontend/package-lock.json CHANGELOG.md; do
  [[ -f "$f" ]] || continue
  mkdir -p "$BACKUP_DIR/$(dirname "$f")"; cp -p "$f" "$BACKUP_DIR/$f"
done
echo "==> Applying patch (backup: $BACKUP_DIR)"
if [[ $MODE == git ]]; then git apply --whitespace=nowarn "$PATCH_FILE"; else patch -p1 --forward --fuzz=3 --no-backup-if-mismatch < "$PATCH_FILE" >/dev/null; fi
chmod +x tests/run.sh
bash -n tests/run.sh && echo "    tests/run.sh syntax OK"

echo "==> Version $NEW_VERSION"
NEW_VERSION="$NEW_VERSION" node - <<'NODE'
const fs = require('fs');
for (const dir of ['backend', 'frontend']) {
  for (const name of ['package.json', 'package-lock.json']) {
    const f = `${dir}/${name}`;
    if (!fs.existsSync(f)) continue;
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    const old = j.version;
    j.version = process.env.NEW_VERSION;
    if (j.packages && j.packages['']) j.packages[''].version = process.env.NEW_VERSION;
    fs.writeFileSync(f, JSON.stringify(j, null, 2) + '\n');
    if (name === 'package.json') console.log(`    ${f}: ${old} -> ${j.version}`);
  }
}
NODE

ENTRY="## $NEW_VERSION - $(date +%Y-%m-%d)

### Fixed
- Tests: the test server always runs with the same node as the tests (e2e961 failed on GitHub
  because its PATH picked the runner's other Node version).
"
if [[ -f CHANGELOG.md ]] && grep -q "^# Changelog" CHANGELOG.md; then
  ENTRY="$ENTRY" node -e '
    const fs = require("fs"); const s = fs.readFileSync("CHANGELOG.md", "utf8");
    fs.writeFileSync("CHANGELOG.md", s.replace(/^# Changelog\s*\n/m, (h) => h.trimEnd() + "\n\n" + process.env.ENTRY + "\n"));'
else
  printf '# Changelog\n\n%s' "$ENTRY" > CHANGELOG.md
fi
echo "    CHANGELOG.md updated"

cat <<'MSG'

Done. Nothing to restart or deploy (tests only).

  bash tests/run.sh e2e961 e2e960      # quick check here
  git add -A
  git status --short | grep -Ei "\.db$|\.db-|\.sqlite|\.env$|patch-backup|dist/|wheels/|\.venv/" || echo clean
  git commit -m "Tests: run the test server with the same node (9.6.2)"
  git tag -a v9.6.2 -m "TopoForge 9.6.2"
  git pull --rebase origin main && git push origin main --follow-tags

GitHub starts the test run again after the push (Actions tab).
MSG
