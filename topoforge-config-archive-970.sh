#!/usr/bin/env bash
# TopoForge 9.7.0 - Configuration archive (roadmap phase 13)
#
#  13.1 Collector 0.6.0: new "config" job, read-only: IOS/IOS-XE and NX-OS "show running-config"
#       (enable mode when the credential has an enable secret), Junos "show configuration | display set",
#       FortiGate the REST API backup (scope=global: all VDOMs; GET, or POST on FortiOS 7.6). Contract config/v1.
#  13.2 Versions in TopoForge's own database (config_snapshots), encrypted like every secret (AES-256-GCM).
#       A new version only when the configuration changed: secrets hidden and lines that change on every
#       read removed before comparing ("Last configuration change", ntp clock-period, FortiOS re-encrypted
#       ENC values, conf_file_ver...). No Ansible or other server is needed.
#  13.3 Passwords, keys, communities and private keys are shown as ••• in the page and the diff.
#       The full text only through the admin download, recorded in the audit log.
#  13.4 Device Discovery > Configs: devices, versions, diff (one column or side by side), view, download.
#       Device panel: "Configuration" (last change, last backup, Back up now, History & diff).
#  13.5 Schedules: "Back up configs" per site. Alerts: config_changed (info, with +added -removed) and
#       config_failed (a scheduled backup failed). Right-click a device > "Back up config now".
#  13.6 Automation: keep config versions 90 days, but always the newest 10 per device (both settings).
#
# Requires: topoforge-ci-fix-962.sh (9.6.2) applied.
# Usage:    cd ~/topoforge-app && bash topoforge-config-archive-970.sh
set -euo pipefail
cd "${1:-$(pwd)}"
NEW_VERSION="9.7.0"
TAG=970

[[ -f backend/server.js && -d frontend/src && -d collector/topoforge_collector ]] || { echo "ERROR: run from topoforge-app root." >&2; exit 1; }
if [[ -f backend/modules/configs/configs.service.js ]]; then echo "Already applied (9.7.0)."; exit 0; fi
grep -q 'NODE_BIN=' tests/run.sh 2>/dev/null || { echo "ERROR: apply topoforge-ci-fix-962.sh (9.6.2) first." >&2; exit 1; }

BACKUP_DIR=".patch-backup-970-$(date +%Y%m%d-%H%M%S)"
FILES=(backend/modules/discovery/automation.settings.js backend/modules/discovery/discovery.db.js
       backend/modules/discovery/discovery.routes.js backend/modules/discovery/discovery.service.js
       backend/modules/discovery/schedule.service.js backend/modules/index.js backend/server.js
       backend/services/auditLog.service.js
       collector/topoforge_collector/__init__.py collector/topoforge_collector/drivers/fortigate.py
       collector/topoforge_collector/drivers/ssh_cli.py collector/topoforge_collector/main.py
       collector/topoforge_collector/runner.py
       frontend/src/App.jsx frontend/src/components/canvas/CanvasContextMenu.jsx
       frontend/src/components/canvas/DevicePanel.jsx frontend/src/components/modals/AlertsTab.jsx
       frontend/src/components/modals/DiscoveryModal.jsx frontend/src/components/modals/SchedulesTab.jsx
       tests/fakes/fake_devices.py tests/run.sh)
EXEC_FILES=(tests/run.sh)
TESTS=(backend/modules/configs/configs.calc.test.js)
PATCH_FILE="$(mktemp)"
trap 'rm -f -- "$PATCH_FILE"' EXIT
cat > "$PATCH_FILE" <<'PATCH_EOF'
diff --git a/backend/modules/configs/configs.calc.js b/backend/modules/configs/configs.calc.js
new file mode 100644
index 0000000..dc8d74b
--- /dev/null
+++ b/backend/modules/configs/configs.calc.js
@@ -0,0 +1,236 @@
+'use strict';
+/**
+ * Phase 13: pure parts of the configuration archive (no database, no network).
+ *
+ *   maskSecrets(text, format)   passwords, keys, communities and private keys -> •••
+ *   normalize(text, format)     masked, without the lines that change on every read -> what is compared and hashed
+ *   diffLines(a, b)             line diff with context (Myers), for the Configs tab and the change alert
+ *
+ * FortiOS encrypts each ENC value again on every backup, and IOS rewrites "ntp clock-period" by itself:
+ * comparing the normalized text keeps those from looking like changes.
+ */
+const crypto = require('crypto');
+
+const MASK = '•••';
+const FORMATS = ['ios', 'nxos', 'junos-set', 'fortios'];
+
+// ------------------------------------------------------------------ secrets
+const CISCO_RULES = [
+  // enable secret 5 x · username u privilege 15 secret 5 x · password 7 x · NX-OS username u password 5 x role r
+  /(\b(?:secret|password)\s+(?:\d{1,2}\s+)?)("[^"]*"|\S+)/gi,
+  // key-string / key 7 x / authentication-key / pre-shared-key / crypto isakmp key x address …
+  /(\b(?:key-string|authentication-key|pre-shared-key)\s+(?:\d{1,2}\s+)?)(?!md5\b|sha\b|\d{1,2}\s+(?:md5|sha)\b)("[^"]*"|\S+)/gi,
+  /(\bkey\s+(?:\d{1,2}\s+)?)(?!\d+\s*$)(?!chain\b|config-key\b|generate\b|zeroize\b|pubkey-chain\b|storage\b|md5\b|sha\b|\d{1,2}\s+(?:md5|sha)\b)("[^"]*"|[^\s-]\S*)/gi,
+  // ip ospf message-digest-key 1 md5 7 x · standby 1 authentication md5 key-string x (key-string rule masks that one)
+  /(\bmd5\s+(?:\d{1,2}\s+)?)(?!key-string\b|key-chain\b|key\b)("[^"]*"|\S+)/gi,
+  // snmp-server community x RO · snmp-server user u g v3 auth sha x priv aes 128 y
+  /(\bsnmp-server\s+community\s+)(\S+)/gi,
+  /(\bauth\s+(?:md5|sha\S*)\s+)(\S+)/gi,
+  /(\bpriv\s+(?:(?:aes|aes-\d+|des|3des)(?:\s+\d+)?\s+)?)(?!localizedkey\b)(\S+)/gi,
+  /(\bwpa-psk\s+(?:ascii|hex)\s+(?:\d\s+)?)(\S+)/gi
+];
+const JUNOS_RULES = [
+  /(\b(?:encrypted-password|secret|authentication-key|ascii-text|hexadecimal|simple-password|password)\s+)("[^"]*"|\S+)/gi,
+  /(\bkey\s+)(?!ascii-text\b|hexadecimal\b)("[^"]*"|\S+)/gi,
+  /(^set\s+snmp\s+community\s+)(\S+)/gi,
+  /(^set\s+snmp\s+.*\bauthentication-(?:md5|sha)\s+authentication-(?:password|key)\s+)("[^"]*"|\S+)/gi
+];
+// FortiOS: "set <field> <value>" where the field is a secret
+const FORTI_SECRET_FIELD = /^(?:[\w-]*-)?(?:password|passwd|passphrase|psksecret|secret|key|pwd|psk|auth-key|private-key|pre-shared-key|community|token|api-key|sso-password)$/i;
+
+function maskFortiLine(line, ctx) {
+  const m = line.match(/^(\s*set\s+)(\S+)(\s+)(.*)$/);
+  if (!m) return { line, masked: false };
+  const [, pre, field, sp, value] = m;
+  const inSnmpCommunity = /^config system snmp community$/.test(ctx.block || '');
+  if (!(FORTI_SECRET_FIELD.test(field) || (inSnmpCommunity && field === 'name'))) return { line, masked: false };
+  // a quoted value that goes on over the next lines (certificates and keys)
+  if (value.startsWith('"') && !/"\s*$/.test(value.slice(1))) ctx.openQuote = true;
+  return { line: `${pre}${field}${sp}${MASK}`, masked: true };
+}
+
+/** @returns {{ text: string, count: number }} */
+function maskSecrets(text, format) {
+  const lines = String(text || '').split('\n');
+  const out = [];
+  let count = 0;
+  let inPem = false;
+  const ctx = { block: '', blocks: [], openQuote: false };
+  for (const raw of lines) {
+    let line = raw;
+    if (ctx.openQuote) {
+      // the rest of a masked multi-line value
+      if (/"\s*$/.test(line)) ctx.openQuote = false;
+      continue;
+    }
+    if (format === 'fortios') {
+      const c = line.match(/^\s*config\s+(.+?)\s*$/);
+      if (c) { ctx.blocks.push(`config ${c[1]}`); ctx.block = ctx.blocks[ctx.blocks.length - 1]; }
+      else if (/^\s*end\s*$/.test(line)) { ctx.blocks.pop(); ctx.block = ctx.blocks[ctx.blocks.length - 1] || ''; }
+      const r = maskFortiLine(line, ctx);
+      if (r.masked) count++;
+      out.push(r.line);
+      continue;
+    }
+    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(line)) {
+      inPem = true;
+      out.push(line.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----.*$/, `${MASK} (private key)`));
+      count++;
+      if (/-----END [A-Z ]*PRIVATE KEY-----/.test(line)) inPem = false;
+      continue;
+    }
+    if (inPem) {
+      if (/-----END [A-Z ]*PRIVATE KEY-----/.test(line)) inPem = false;
+      continue;
+    }
+    const rules = format === 'junos-set' ? JUNOS_RULES : CISCO_RULES;
+    if (format !== 'junos-set' && /^\s*(description|banner|remark)\b/i.test(line)) { out.push(line); continue; }
+    for (const re of rules) {
+      line = line.replace(re, (all, pre, val) => {
+        if (val === MASK) return all;
+        count++;
+        return `${pre}${MASK}`;
+      });
+    }
+    out.push(line);
+  }
+  return { text: out.join('\n'), count };
+}
+
+// ------------------------------------------------------------------ normalize
+const VOLATILE = {
+  ios: [/^Building configuration/, /^Current configuration\s*:/, /^! Last configuration change/, /^! NVRAM config last updated/, /^! No configuration change since last restart/, /^ntp clock-period\b/],
+  nxos: [/^!Command:/, /^!Time:/, /^!Running configuration last done at/],
+  'junos-set': [/^## Last commit/, /^## Last changed/],
+  fortios: [/^#conf_file_ver=/, /^#buildno=/]
+};
+
+function normalize(text, format) {
+  const masked = maskSecrets(String(text || '').replace(/\r\n?/g, '\n'), format).text;
+  const drop = VOLATILE[format] || [];
+  const lines = [];
+  for (let line of masked.split('\n')) {
+    line = line.replace(/\s+$/, '');
+    if (drop.some((re) => re.test(line))) continue;
+    if (format === 'fortios' && line.startsWith('#config-version=')) line = line.replace(/:user=\S*/, '');
+    lines.push(line);
+  }
+  while (lines.length && !lines[0]) lines.shift();
+  while (lines.length && !lines[lines.length - 1]) lines.pop();
+  return lines.join('\n');
+}
+
+const hashOf = (normalized) => crypto.createHash('sha256').update(normalized).digest('hex');
+
+// ------------------------------------------------------------------ diff
+/** Myers O(ND) on the middle part (common start and end removed first); falls back to "replace all" past maxD */
+function editScript(a, b, maxD = 4000) {
+  let s = 0;
+  while (s < a.length && s < b.length && a[s] === b[s]) s++;
+  let ea = a.length, eb = b.length;
+  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
+  const A = a.slice(s, ea), B = b.slice(s, eb);
+  const N = A.length, M = B.length;
+  const ops = [];
+  for (let i = 0; i < s; i++) ops.push(['=', i, i]);
+  let mid = null;
+  if (N === 0 || M === 0) {
+    mid = [];
+    for (let i = 0; i < N; i++) mid.push(['-', s + i, null]);
+    for (let j = 0; j < M; j++) mid.push(['+', null, s + j]);
+  } else {
+    const max = Math.min(N + M, maxD);
+    const off = max;
+    const V = new Int32Array(2 * max + 2);
+    const trace = [];
+    let found = -1;
+    for (let d = 0; d <= max && found < 0; d++) {
+      trace.push(V.slice(off - d - 1 < 0 ? 0 : off - d - 1, off + d + 2));
+      for (let k = -d; k <= d; k += 2) {
+        let x = (k === -d || (k !== d && V[off + k - 1] < V[off + k + 1])) ? V[off + k + 1] : V[off + k - 1] + 1;
+        let y = x - k;
+        while (x < N && y < M && A[x] === B[y]) { x++; y++; }
+        V[off + k] = x;
+        if (x >= N && y >= M) { found = d; break; }
+      }
+    }
+    if (found < 0) {
+      mid = [];
+      for (let i = 0; i < N; i++) mid.push(['-', s + i, null]);
+      for (let j = 0; j < M; j++) mid.push(['+', null, s + j]);
+    } else {
+      // walk back through the saved V of each d
+      mid = [];
+      let x = N, y = M;
+      for (let d = found; d > 0; d--) {
+        const Vd = trace[d]; // V as it was before step d (indices off-d-1 .. off+d+1)
+        const base = off - d - 1 < 0 ? 0 : off - d - 1;
+        const get = (k) => Vd[off + k - base];
+        const k = x - y;
+        const prevK = (k === -d || (k !== d && get(k - 1) < get(k + 1))) ? k + 1 : k - 1;
+        const prevX = get(prevK);
+        const prevY = prevX - prevK;
+        while (x > prevX && y > prevY) { mid.push(['=', s + x - 1, s + y - 1]); x--; y--; }
+        if (prevK === k + 1) { mid.push(['+', null, s + y - 1]); y--; } else { mid.push(['-', s + x - 1, null]); x--; }
+      }
+      while (x > 0 && y > 0) { mid.push(['=', s + x - 1, s + y - 1]); x--; y--; }
+      mid.reverse();
+    }
+  }
+  ops.push(...mid);
+  for (let i = 0; i < a.length - ea; i++) ops.push(['=', ea + i, eb + i]);
+  return ops;
+}
+
+/**
+ * @returns {{ added: number, removed: number, hunks: Array<{ aStart:number, aLen:number, bStart:number, bLen:number,
+ *            lines: Array<{ t: ' '|'-'|'+', a: number|null, b: number|null, text: string }> }>, truncated: boolean }}
+ * Line numbers start at 1.
+ */
+function diffLines(aText, bText, { context = 3, maxLines = 5000 } = {}) {
+  const a = aText === '' ? [] : String(aText).split('\n');
+  const b = bText === '' ? [] : String(bText).split('\n');
+  const ops = editScript(a, b);
+  let added = 0, removed = 0;
+  for (const o of ops) { if (o[0] === '+') added++; else if (o[0] === '-') removed++; }
+  const hunks = [];
+  let shown = 0, truncated = false;
+  let i = 0;
+  while (i < ops.length) {
+    if (ops[i][0] === '=') { i++; continue; }
+    let start = Math.max(0, i - context);
+    if (hunks.length) {
+      const last = hunks[hunks.length - 1];
+      if (start <= last._end) start = last._end; // joins the previous hunk
+    }
+    let j = i;
+    let lastChange = i;
+    while (j < ops.length) {
+      if (ops[j][0] !== '=') lastChange = j;
+      else if (j - lastChange > 2 * context) break;
+      j++;
+    }
+    const end = Math.min(ops.length, lastChange + context + 1);
+    const prev = hunks.length && start === hunks[hunks.length - 1]._end ? hunks[hunks.length - 1] : null;
+    const h = prev || { lines: [], _end: 0 };
+    for (let k = start; k < end; k++) {
+      const [t, ai, bi] = ops[k];
+      if (shown >= maxLines) { truncated = true; break; }
+      h.lines.push({ t: t === '=' ? ' ' : t, a: ai === null ? null : ai + 1, b: bi === null ? null : bi + 1, text: t === '+' ? b[bi] : a[ai] });
+      shown++;
+    }
+    h._end = end;
+    if (!prev) hunks.push(h);
+    if (truncated) break;
+    i = end;
+  }
+  for (const h of hunks) {
+    const as = h.lines.filter((l) => l.a !== null), bs = h.lines.filter((l) => l.b !== null);
+    h.aStart = as.length ? as[0].a : 0; h.aLen = as.length;
+    h.bStart = bs.length ? bs[0].b : 0; h.bLen = bs.length;
+    delete h._end;
+  }
+  return { added, removed, hunks, truncated };
+}
+
+module.exports = { MASK, FORMATS, maskSecrets, normalize, hashOf, diffLines, editScript };
diff --git a/backend/modules/configs/configs.calc.test.js b/backend/modules/configs/configs.calc.test.js
new file mode 100644
index 0000000..ea31900
--- /dev/null
+++ b/backend/modules/configs/configs.calc.test.js
@@ -0,0 +1,106 @@
+'use strict';
+// Phase 13: secrets masking, normalizing and the line diff (pure, no database)
+const assert = require('assert');
+const { maskSecrets, normalize, hashOf, diffLines, MASK } = require('./configs.calc');
+let n = 0;
+const t = (name, fn) => { fn(); n++; };
+const has = (text, s) => assert.ok(text.includes(s), `missing: ${s}\n${text}`);
+const hasNot = (text, s) => assert.ok(!text.includes(s), `still visible: ${s}\n${text}`);
+
+const IOS = [
+  'Building configuration...', 'Current configuration : 2817 bytes', '!',
+  '! Last configuration change at 09:12:44 IRST Tue Dec 29 2026 by netops',
+  'hostname ACC-FL2-01', 'service password-encryption', 'enable secret 5 $1$mERr$hx5rVt7rPNoS4',
+  'username netops privilege 15 secret 5 $1$Xk2c$Q0sWw7Ruyv1Gk', 'username backup privilege 1 password 7 0822455D0A16',
+  'ntp clock-period 36029056', 'interface Vlan10', ' description password reset desk',
+  ' standby 1 authentication md5 key-string HsrpKey2026', 'ip ospf message-digest-key 1 md5 7 094F471A1A0A',
+  'snmp-server community Publ1cR0 RO', 'snmp-server user nms g v3 auth sha AuthPass123 priv aes 128 PrivPass123',
+  'tacacs-server host 10.0.0.5 key 7 104D000A0618', 'radius-server key Rad1usKey', 'crypto isakmp key VpnPsk2026 address 203.0.113.10',
+  'key chain OSPF-KEYS', ' key 1', '  key-string 7 0457', 'line vty 0 4', ' password 7 110A1016141D', 'end'
+].join('\n');
+
+t('IOS: every secret hidden, names and structure kept', () => {
+  const { text, count } = maskSecrets(IOS, 'ios');
+  for (const s of ['hx5rVt7rPNoS4', 'Q0sWw7Ruyv1Gk', '0822455D0A16', 'HsrpKey2026', '094F471A1A0A', 'Publ1cR0', 'AuthPass123', 'PrivPass123', '104D000A0618', 'Rad1usKey', 'VpnPsk2026', '0457', '110A1016141D']) hasNot(text, s);
+  for (const s of ['enable secret 5 •••', 'snmp-server community ••• RO', 'crypto isakmp key ••• address 203.0.113.10', 'key chain OSPF-KEYS', ' key 1', 'service password-encryption', ' description password reset desk']) has(text, s);
+  assert.ok(count >= 13, `count ${count}`);
+});
+
+t('NX-OS, Junos and FortiOS', () => {
+  const nx = maskSecrets('username admin password 5 $5$KLMN$abc  role network-admin\nsnmp-server community N9kComm group network-operator\ntacacs-server key 7 "N9kTacKey"', 'nxos').text;
+  hasNot(nx, '$5$KLMN'); hasNot(nx, 'N9kComm'); hasNot(nx, 'N9kTacKey'); has(nx, 'role network-admin');
+  const j = maskSecrets('set system root-authentication encrypted-password "$6$abcd$Root"\nset snmp community JunComm authorization read-only\nset security ike policy P pre-shared-key ascii-text "$9$Psk"\nset protocols ospf area 0 interface ge-0/0/1.0 authentication md5 1 key "$9$Md5"', 'junos-set').text;
+  for (const s of ['$6$abcd', 'JunComm', '$9$Psk', '$9$Md5']) hasNot(j, s);
+  has(j, 'pre-shared-key ascii-text •••');
+  const f = maskSecrets([
+    'config system admin', '    edit "admin"', '        set password ENC SH2nlSm9Vbrz', '    next', 'end',
+    'config system snmp community', '    edit 1', '        set name "FgtCommunity"', '    next', 'end',
+    'config firewall address', '    edit "srv"', '        set name "keep-me"', '    next', 'end',
+    'config vpn certificate local', '    edit "c"', '        set private-key "-----BEGIN ENCRYPTED PRIVATE KEY-----', 'abcdefgh', '-----END ENCRYPTED PRIVATE KEY-----"',
+    '        set certificate "-----BEGIN CERTIFICATE-----', 'PUBLIC', '-----END CERTIFICATE-----"', '    next', 'end',
+    'config system interface', '    edit "port1"', '        set keepalive 10', '    next', 'end'
+  ].join('\n'), 'fortios').text;
+  for (const s of ['SH2nlSm9Vbrz', 'FgtCommunity', 'abcdefgh']) hasNot(f, s);
+  for (const s of ['set name "keep-me"', 'set private-key •••', 'PUBLIC', 'set keepalive 10']) has(f, s);
+});
+
+t('a private key anywhere is hidden', () => {
+  const x = maskSecrets('a\n-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----\nb', 'ios').text;
+  hasNot(x, 'MIIEow'); has(x, `${MASK} (private key)`); has(x, '\nb');
+});
+
+t('normalize drops the lines that change on every read', () => {
+  const a = normalize(IOS, 'ios');
+  const b = normalize(IOS.replace('09:12:44', '10:00:01').replace('2817 bytes', '2830 bytes').replace('36029056', '36029100').replace(/\n/g, '\r\n'), 'ios');
+  assert.strictEqual(a, b);
+  assert.strictEqual(hashOf(a), hashOf(b));
+  hasNot(a, 'Building configuration'); hasNot(a, 'ntp clock-period');
+  // FortiOS: a new ENC value on every backup, a new conf_file_ver and the user of the backup
+  const f1 = '#config-version=FGT100F-7.4.4-FW-build2662:opmode=0:vdom=0:user=api1\n#conf_file_ver=111\nconfig system admin\n    edit "admin"\n        set password ENC AAAA\n    next\nend';
+  const f2 = f1.replace('user=api1', 'user=api2').replace('=111', '=222').replace('ENC AAAA', 'ENC BBBB');
+  assert.strictEqual(hashOf(normalize(f1, 'fortios')), hashOf(normalize(f2, 'fortios')));
+  assert.notStrictEqual(hashOf(normalize(f1, 'fortios')), hashOf(normalize(f1.replace('7.4.4', '7.4.5'), 'fortios')));
+});
+
+t('diff of a one-line change shows that line', () => {
+  const a = normalize(IOS, 'ios');
+  const b = a.replace('hostname ACC-FL2-01', 'hostname ACC-FL2-02');
+  const d = diffLines(a, b);
+  assert.deepStrictEqual([d.added, d.removed, d.hunks.length], [1, 1, 1]);
+  const changed = d.hunks[0].lines.filter((l) => l.t !== ' ');
+  assert.deepStrictEqual(changed.map((l) => `${l.t}${l.text}`), ['-hostname ACC-FL2-01', '+hostname ACC-FL2-02']);
+  assert.ok(d.hunks[0].lines.length <= 7);
+});
+
+t('diff: additions, removals, separate hunks, identical, empty', () => {
+  const base = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
+  const next = base.slice();
+  next.splice(2, 1); // remove line 3
+  next.splice(30, 0, 'new A', 'new B'); // add two lines far away
+  const d = diffLines(base.join('\n'), next.join('\n'));
+  assert.deepStrictEqual([d.added, d.removed, d.hunks.length], [2, 1, 2]);
+  assert.strictEqual(d.hunks[0].lines.find((l) => l.t === '-').a, 3);
+  assert.deepStrictEqual(d.hunks[1].lines.filter((l) => l.t === '+').map((l) => l.text), ['new A', 'new B']);
+  assert.deepStrictEqual(diffLines('x\ny', 'x\ny'), { added: 0, removed: 0, hunks: [], truncated: false });
+  const e = diffLines('', 'a\nb');
+  assert.deepStrictEqual([e.added, e.removed], [2, 0]);
+});
+
+t('diff: random edits reproduce the new text', () => {
+  let seed = 7;
+  const rnd = (m) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % m; };
+  for (let round = 0; round < 30; round++) {
+    const a = Array.from({ length: 60 + rnd(60) }, () => `v${rnd(12)}`);
+    const b = a.slice();
+    for (let k = 0; k < 1 + rnd(15); k++) {
+      const p = rnd(b.length + 1);
+      if (rnd(2)) b.splice(p, 1); else b.splice(p, 0, `n${rnd(12)}`);
+    }
+    const d = diffLines(a.join('\n'), b.join('\n'), { context: 100000 });
+    const rebuilt = d.hunks.flatMap((h) => h.lines.filter((l) => l.t !== '-').map((l) => l.text));
+    const kept = d.hunks.length ? rebuilt : a;
+    assert.deepStrictEqual(kept, b, `round ${round}`);
+  }
+});
+
+console.log(`configs.calc: ${n} passed, 0 failed`);
diff --git a/backend/modules/configs/configs.routes.js b/backend/modules/configs/configs.routes.js
new file mode 100644
index 0000000..22afd30
--- /dev/null
+++ b/backend/modules/configs/configs.routes.js
@@ -0,0 +1,58 @@
+'use strict';
+/**
+ * Phase 13 (9.7.0): /api/configs
+ *   admin:        device list, versions, one version (secrets hidden), diff, download (full text, audit log), back up now
+ *   signed in:    GET /node/:nodeId/summary (times and counts for the device panel, no text)
+ */
+const express = require('express');
+const { requireAuth, requireAdmin } = require('../../middleware/auth');
+const { recordAuditLog, normalizeIp } = require('../../services/auditLog.service');
+const svc = require('./configs.service');
+const { DiscoveryError } = require('../discovery/discovery.service');
+
+svc.start();
+
+const router = express.Router();
+const wrap = (fn) => (req, res) => {
+  try {
+    res.json(fn(req));
+  } catch (err) {
+    const status = err instanceof DiscoveryError ? err.status : 500;
+    if (status === 500) console.error('[Configs]', err);
+    res.status(status).json({ error: status === 500 ? 'Internal error' : err.message });
+  }
+};
+
+router.get('/node/:nodeId/summary', requireAuth, wrap((req) => svc.nodeSummary(req.params.nodeId)));
+
+router.use(requireAuth, requireAdmin);
+router.get('/targets', wrap((req) => ({ targets: svc.listTargets(req.query.siteId || null) })));
+router.get('/targets/:id/snapshots', wrap((req) => svc.listSnapshots(req.params.id)));
+router.get('/snapshots/:id', wrap((req) => svc.getSnapshot(req.params.id)));
+router.get('/diff', wrap((req) => svc.diff(String(req.query.a || ''), req.query.b ? String(req.query.b) : null)));
+router.get('/jobs/:id', wrap((req) => svc.getJob(req.params.id)));
+router.post('/backup', wrap((req) => {
+  const b = req.body || {};
+  if (b.nodeId) return { queued: 1, skipped: [], jobs: [svc.backupNode(b.nodeId, req.user?.username)] };
+  return svc.enqueueMany({ targetIds: b.targetIds, siteId: b.siteId }, req.user?.username);
+}));
+
+router.get('/snapshots/:id/download', (req, res) => {
+  try {
+    const f = svc.rawSnapshot(req.params.id);
+    recordAuditLog({
+      username: req.user?.username || '', userRole: req.user?.role || '', ipAddress: normalizeIp(req.headers['x-real-ip'] || req.ip || ''),
+      category: 'discovery', action: 'CONFIG_DOWNLOAD', targetName: f.name,
+      details: `Downloaded the configuration of ${f.name} from ${new Date(f.collectedAt).toISOString()} (full text)`
+    });
+    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
+    res.setHeader('Content-Disposition', `attachment; filename="${f.filename}"`);
+    res.setHeader('Cache-Control', 'no-store');
+    res.send(f.text);
+  } catch (err) {
+    const status = err instanceof DiscoveryError ? err.status : 500;
+    res.status(status).json({ error: status === 500 ? 'Internal error' : err.message });
+  }
+});
+
+module.exports = router;
diff --git a/backend/modules/configs/configs.service.js b/backend/modules/configs/configs.service.js
new file mode 100644
index 0000000..d4e5ab3
--- /dev/null
+++ b/backend/modules/configs/configs.service.js
@@ -0,0 +1,364 @@
+'use strict';
+/**
+ * Phase 13 (9.7.0): configuration archive.
+ *
+ *   back up  = a "config" job for the collector (>= 0.6.0): show running-config / display set / FortiGate API backup
+ *   store    = a new version only when the normalized text changed (secrets hidden, volatile lines removed);
+ *              otherwise the latest version gets "last seen" and one more read
+ *   show     = secrets hidden (•••); the device's full text only through the admin download (audit log)
+ *   alerts   = config_changed:<target> (info) when a device's configuration changed;
+ *              config_failed:<target> (warning) when a scheduled backup failed, resolved by the next good one
+ *   keep     = Automation: versions newer than configKeepDays, and always the newest configKeepMin of each device
+ */
+const crypto = require('crypto');
+const { db } = require('../discovery/discovery.db');
+const svc = require('../discovery/discovery.service');
+const alerts = require('../discovery/alerts.service');
+const { getAutomation } = require('../discovery/automation.settings');
+const { encrypt, decrypt } = require('../../services/crypto.service');
+const calc = require('./configs.calc');
+
+const { DiscoveryError } = svc;
+const now = () => Date.now();
+const DAY = 24 * 3600 * 1000;
+const LEASE_MS = 10 * 60 * 1000;
+const MAX_ATTEMPTS = 2;
+const JOB_TIMEOUT_SEC = 60;
+const MAX_TEXT = 40 * 1024 * 1024;
+
+// ------------------------------------------------------------------ jobs
+function jobToPublic(j) {
+  return j && {
+    id: j.id, targetId: j.target_id, kind: 'config', status: j.status, attempts: j.attempts, error: j.error,
+    requestedBy: j.requested_by, createdAt: j.created_at, startedAt: j.started_at, finishedAt: j.finished_at
+  };
+}
+
+function canBackUp(target) {
+  if (!target.credential_id) return 'no SSH or API credential (SNMP cannot read a configuration)';
+  if (target.driver === 'snmp') return 'read over SNMP only';
+  return '';
+}
+
+/** queue a backup of one target (idempotent: a queued or running one is returned) */
+function enqueue(targetId, requestedBy = '') {
+  const target = db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(String(targetId));
+  if (!target) throw new DiscoveryError('Target not found', 404);
+  const why = canBackUp(target);
+  if (why) throw new DiscoveryError(`${target.name}: cannot back up the configuration: ${why}`);
+  const pending = db.prepare("SELECT * FROM config_jobs WHERE target_id = ? AND status IN ('queued', 'running')").get(target.id);
+  if (pending) return jobToPublic(pending);
+  const id = crypto.randomUUID();
+  db.prepare("INSERT INTO config_jobs (id, target_id, status, requested_by, created_at) VALUES (?, ?, 'queued', ?, ?)").run(id, target.id, requestedBy || '', now());
+  return jobToPublic(db.prepare('SELECT * FROM config_jobs WHERE id = ?').get(id));
+}
+
+/** queue backups of several targets, or of every target of a site; devices that cannot be backed up are listed */
+function enqueueMany({ targetIds = null, siteId = null } = {}, requestedBy = '') {
+  let targets;
+  if (Array.isArray(targetIds) && targetIds.length) {
+    targets = targetIds.slice(0, 5000).map((id) => db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(String(id))).filter(Boolean);
+  } else if (siteId) {
+    targets = db.prepare('SELECT * FROM discovery_targets WHERE site_id = ? AND enabled = 1').all(String(siteId));
+  } else {
+    throw new DiscoveryError('targetIds or siteId is required');
+  }
+  const queued = [], skipped = [];
+  for (const t of targets) {
+    const why = !t.enabled ? 'disabled' : canBackUp(t);
+    if (why) { skipped.push({ targetId: t.id, name: t.name, reason: why }); continue; }
+    queued.push(enqueue(t.id, requestedBy));
+  }
+  return { queued: queued.length, skipped, jobs: queued };
+}
+
+function getJob(id) {
+  const j = db.prepare('SELECT * FROM config_jobs WHERE id = ?').get(String(id));
+  if (!j) throw new DiscoveryError('Backup job not found', 404);
+  return jobToPublic(j);
+}
+
+const isConfigJob = (id) => Boolean(db.prepare('SELECT 1 FROM config_jobs WHERE id = ?').get(String(id)));
+
+/** the platform seen by the last inventory read helps the collector pick the SSH driver for "auto" targets */
+function platformHint(targetId) {
+  const r = db.prepare('SELECT data_json FROM discovery_results WHERE target_id = ? ORDER BY collected_at DESC LIMIT 1').get(targetId);
+  if (!r) return null;
+  try { return JSON.parse(r.data_json)?.device?.platform || null; } catch (_) { return null; }
+}
+
+const leaseTx = db.transaction((collectorId) => {
+  const t = now();
+  const expired = db.prepare("SELECT id FROM config_jobs WHERE status = 'running' AND lease_until < ? AND attempts >= ?").all(t, MAX_ATTEMPTS).map((r) => r.id);
+  db.prepare(
+    `UPDATE config_jobs SET status = 'failed', finished_at = ?, error = 'Collector lease expired ' || attempts || ' times'
+     WHERE status = 'running' AND lease_until < ? AND attempts >= ?`
+  ).run(t, t, MAX_ATTEMPTS);
+  leaseTx.expired = expired;
+  const job = db.prepare(
+    `SELECT j.* FROM config_jobs j JOIN discovery_targets tg ON tg.id = j.target_id
+     WHERE tg.enabled = 1
+       AND (j.status = 'queued' OR (j.status = 'running' AND j.lease_until < ?))
+       AND NOT EXISTS (SELECT 1 FROM config_jobs r JOIN discovery_targets rt ON rt.id = r.target_id
+                       WHERE r.status = 'running' AND r.lease_until >= ? AND rt.mgmt_ip = tg.mgmt_ip AND r.id != j.id)
+       AND NOT EXISTS (SELECT 1 FROM discovery_jobs d JOIN discovery_targets dt ON dt.id = d.target_id
+                       WHERE d.status = 'running' AND d.lease_until >= ? AND dt.mgmt_ip = tg.mgmt_ip)
+     ORDER BY j.created_at LIMIT 1`
+  ).get(t, t, t);
+  if (!job) return null;
+  db.prepare(
+    "UPDATE config_jobs SET status = 'running', lease_owner = ?, lease_until = ?, attempts = attempts + 1, started_at = COALESCE(started_at, ?) WHERE id = ?"
+  ).run(collectorId, t + LEASE_MS, t, job.id);
+  return job;
+});
+
+function lease(collectorId) {
+  leaseTx.expired = [];
+  const job = leaseTx(collectorId);
+  for (const id of leaseTx.expired) afterJob(id);
+  if (!job) return null;
+  const target = db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(job.target_id);
+  db.prepare(
+    `INSERT INTO config_state (target_id, last_attempt_at) VALUES (?, ?)
+     ON CONFLICT(target_id) DO UPDATE SET last_attempt_at = excluded.last_attempt_at`
+  ).run(target.id, now());
+  return {
+    job: { id: job.id, kind: 'config', attempt: job.attempts + 1 },
+    target: {
+      id: target.id, name: target.name, mgmt_ip: target.mgmt_ip, driver: target.driver,
+      netbox_device_id: target.netbox_device_id, platform_hint: platformHint(target.id)
+    },
+    credentials: { primary: svc.credentialForCollector(target.credential_id), snmp: svc.credentialForCollector(target.snmp_credential_id) },
+    timeout_sec: JOB_TIMEOUT_SEC
+  };
+}
+
+function validResult(data, job) {
+  if (!data || typeof data !== 'object') return 'no data';
+  if (data.schema !== 'config/v1' || data.kind !== 'config') return 'not a config/v1 result';
+  if (!calc.FORMATS.includes(data.format)) return `unknown format ${data.format}`;
+  if (typeof data.text !== 'string' || !data.text.trim()) return 'empty configuration';
+  if (data.text.length > MAX_TEXT) return 'configuration too large';
+  if (data.target?.target_id !== job.target_id) return 'result target does not match the job target';
+  return '';
+}
+
+/** the collector's answer: store a new version when the configuration changed */
+function complete(jobId, collectorId, { status, data, error }) {
+  const job = db.prepare('SELECT * FROM config_jobs WHERE id = ?').get(String(jobId));
+  if (!job) throw new DiscoveryError('Job not found', 404);
+  if (job.status !== 'running' || job.lease_owner !== collectorId) throw new DiscoveryError('Job is not leased by this collector', 409);
+  let stored = null;
+  if (status === 'done') {
+    const bad = validResult(data, job);
+    if (bad) { status = 'failed'; error = `Result does not match config/v1: ${bad}`; }
+  }
+  const t = now();
+  db.transaction(() => {
+    if (status === 'done') {
+      stored = store(job.target_id, data, t);
+      db.prepare(
+        `INSERT INTO config_state (target_id, last_attempt_at, last_ok_at, last_error, last_changed_at) VALUES (?, ?, ?, '', ?)
+         ON CONFLICT(target_id) DO UPDATE SET last_ok_at = excluded.last_ok_at, last_error = '',
+           last_changed_at = COALESCE(excluded.last_changed_at, config_state.last_changed_at)`
+      ).run(job.target_id, t, t, stored.changed && stored.previous ? t : null);
+    } else {
+      db.prepare(
+        `INSERT INTO config_state (target_id, last_attempt_at, last_error) VALUES (?, ?, ?)
+         ON CONFLICT(target_id) DO UPDATE SET last_error = excluded.last_error`
+      ).run(job.target_id, t, String(error || 'failed').slice(0, 1000));
+    }
+    db.prepare("UPDATE config_jobs SET status = ?, error = ?, finished_at = ?, lease_until = NULL WHERE id = ?")
+      .run(status === 'done' ? 'done' : 'failed', status === 'done' ? '' : String(error || 'failed').slice(0, 2000), t, job.id);
+  })();
+  afterJob(job.id, stored);
+  return { ...getJob(job.id), stored };
+}
+
+/** alerts and retention after a job ended */
+function afterJob(jobId, stored = null) {
+  const j = db.prepare('SELECT j.*, t.name AS target_name, t.site_id FROM config_jobs j LEFT JOIN discovery_targets t ON t.id = j.target_id WHERE j.id = ?').get(jobId);
+  if (!j) return;
+  try {
+    if (j.status === 'done') {
+      alerts.resolve(`config_failed:${j.target_id}`);
+      if (stored?.changed && stored.previous) {
+        const prev = db.prepare('SELECT count FROM discovery_alerts WHERE key = ? AND resolved_at IS NULL').get(`config_changed:${j.target_id}`);
+        alerts.raise(`config_changed:${j.target_id}`, {
+          kind: 'config_changed', severity: 'info', siteId: j.site_id, targetId: j.target_id,
+          title: `${j.target_name || 'A device'}: configuration changed (+${stored.added} −${stored.removed})`,
+          detail: 'Device Discovery › Configs shows what changed',
+          count: (prev?.count || 0) + 1
+        });
+      }
+      prune(j.target_id);
+    } else if (j.status === 'failed' && j.requested_by === 'schedule') {
+      const prev = db.prepare('SELECT count FROM discovery_alerts WHERE key = ? AND resolved_at IS NULL').get(`config_failed:${j.target_id}`);
+      alerts.raise(`config_failed:${j.target_id}`, {
+        kind: 'config_failed', severity: 'warning', siteId: j.site_id, targetId: j.target_id,
+        title: `${j.target_name || 'A device'}: configuration backup failed`, detail: j.error || 'failed', count: (prev?.count || 0) + 1
+      });
+    }
+  } catch (err) {
+    console.error('[Configs] after job:', err.message);
+  }
+}
+
+// ------------------------------------------------------------------ versions
+function store(targetId, data, t = now()) {
+  const text = data.text.replace(/\r\n?/g, '\n');
+  const norm = calc.normalize(text, data.format);
+  const hash = calc.hashOf(norm);
+  const latest = db.prepare('SELECT * FROM config_snapshots WHERE target_id = ? ORDER BY collected_at DESC, rowid DESC LIMIT 1').get(targetId);
+  if (latest && latest.hash === hash) {
+    db.prepare('UPDATE config_snapshots SET last_seen_at = ?, reads = reads + 1 WHERE id = ?').run(t, latest.id);
+    return { changed: false, snapshotId: latest.id, previous: latest.id };
+  }
+  let added = null, removed = null;
+  if (latest) {
+    const d = calc.diffLines(calc.normalize(decrypt(latest.text_enc), latest.format), norm, { maxLines: 1 });
+    added = d.added; removed = d.removed;
+  }
+  const id = crypto.randomUUID();
+  db.prepare(
+    `INSERT INTO config_snapshots (id, target_id, collected_at, last_seen_at, reads, hash, format, size, line_count, added, removed, driver, text_enc)
+     VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`
+  ).run(id, targetId, t, t, hash, data.format, Buffer.byteLength(text), text.split('\n').length, added, removed, String(data.driver || '').slice(0, 60), encrypt(text));
+  return { changed: true, snapshotId: id, previous: latest ? latest.id : null, added: added || 0, removed: removed || 0 };
+}
+
+const snapToPublic = (s) => ({
+  id: s.id, targetId: s.target_id, collectedAt: s.collected_at, lastSeenAt: s.last_seen_at, reads: s.reads,
+  hash: s.hash.slice(0, 12), format: s.format, size: s.size, lines: s.line_count, added: s.added, removed: s.removed, driver: s.driver
+});
+
+function getSnapshotRow(id) {
+  const s = db.prepare('SELECT * FROM config_snapshots WHERE id = ?').get(String(id));
+  if (!s) throw new DiscoveryError('Configuration version not found', 404);
+  return s;
+}
+
+/** devices with their backup state (one site, or all) */
+function listTargets(siteId = null) {
+  const rows = db.prepare(
+    `SELECT t.*, s.name AS site_name, st.last_attempt_at, st.last_ok_at, st.last_error, st.last_changed_at,
+       (SELECT COUNT(*) FROM config_snapshots c WHERE c.target_id = t.id) AS versions,
+       (SELECT MAX(collected_at) FROM config_snapshots c WHERE c.target_id = t.id) AS latest_at,
+       (SELECT j.status FROM config_jobs j WHERE j.target_id = t.id ORDER BY j.created_at DESC LIMIT 1) AS job_status
+     FROM discovery_targets t LEFT JOIN sites s ON s.id = t.site_id LEFT JOIN config_state st ON st.target_id = t.id
+     ${siteId ? 'WHERE t.site_id = ?' : ''}
+     ORDER BY t.name COLLATE NOCASE`
+  ).all(...(siteId ? [String(siteId)] : []));
+  return rows.map((r) => ({
+    targetId: r.id, name: r.name, mgmtIp: r.mgmt_ip, driver: r.driver, siteId: r.site_id, siteName: r.site_name || null,
+    enabled: Boolean(r.enabled), canBackUp: !canBackUp(r), reason: canBackUp(r),
+    versions: r.versions, latestAt: r.latest_at, lastAttemptAt: r.last_attempt_at, lastOkAt: r.last_ok_at,
+    lastError: r.last_error || '', lastChangedAt: r.last_changed_at, jobStatus: r.job_status || null
+  }));
+}
+
+function listSnapshots(targetId) {
+  const target = db.prepare('SELECT id, name, mgmt_ip FROM discovery_targets WHERE id = ?').get(String(targetId));
+  if (!target) throw new DiscoveryError('Target not found', 404);
+  const rows = db.prepare('SELECT * FROM config_snapshots WHERE target_id = ? ORDER BY collected_at DESC, rowid DESC').all(target.id);
+  return { targetId: target.id, name: target.name, mgmtIp: target.mgmt_ip, snapshots: rows.map(snapToPublic) };
+}
+
+/** one version with its secrets hidden */
+function getSnapshot(id) {
+  const s = getSnapshotRow(id);
+  const m = calc.maskSecrets(decrypt(s.text_enc), s.format);
+  return { ...snapToPublic(s), text: m.text, maskedCount: m.count };
+}
+
+/** the device's own text (admin download) */
+function rawSnapshot(id) {
+  const s = getSnapshotRow(id);
+  const t = db.prepare('SELECT name FROM discovery_targets WHERE id = ?').get(s.target_id);
+  const ext = s.format === 'fortios' ? 'conf' : 'txt';
+  const stamp = new Date(s.collected_at).toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
+  const safe = String(t?.name || 'device').replace(/[^\w.-]+/g, '_');
+  return { filename: `${safe}-${stamp}.${ext}`, text: decrypt(s.text_enc), name: t?.name || '', collectedAt: s.collected_at };
+}
+
+/** differences between two versions of the same device (secrets hidden); b defaults to the one after a */
+function diff(aId, bId = null) {
+  const a = getSnapshotRow(aId);
+  let b = bId ? getSnapshotRow(bId) : null;
+  if (!b) {
+    b = db.prepare('SELECT * FROM config_snapshots WHERE target_id = ? AND (collected_at > ? OR (collected_at = ? AND rowid > (SELECT rowid FROM config_snapshots WHERE id = ?))) ORDER BY collected_at, rowid LIMIT 1')
+      .get(a.target_id, a.collected_at, a.collected_at, a.id);
+    if (!b) throw new DiscoveryError('This is the newest version: choose two versions to compare');
+  }
+  if (a.target_id !== b.target_id) throw new DiscoveryError('Both versions must be of the same device');
+  // older first
+  const [x, y] = a.collected_at <= b.collected_at ? [a, b] : [b, a];
+  const d = calc.diffLines(calc.normalize(decrypt(x.text_enc), x.format), calc.normalize(decrypt(y.text_enc), y.format));
+  return { from: snapToPublic(x), to: snapToPublic(y), ...d };
+}
+
+// ------------------------------------------------------------------ retention
+function prune(targetId = null) {
+  const { configKeepDays, configKeepMin } = getAutomation();
+  const before = now() - configKeepDays * DAY;
+  const targets = targetId ? [targetId] : db.prepare('SELECT DISTINCT target_id FROM config_snapshots').all().map((r) => r.target_id);
+  let removed = 0;
+  for (const id of targets) {
+    removed += db.prepare(
+      `DELETE FROM config_snapshots WHERE target_id = ? AND last_seen_at < ? AND id NOT IN (
+         SELECT id FROM config_snapshots WHERE target_id = ? ORDER BY collected_at DESC, rowid DESC LIMIT ?)`
+    ).run(id, before, id, Math.max(1, configKeepMin)).changes;
+  }
+  // old finished jobs
+  db.prepare("DELETE FROM config_jobs WHERE status IN ('done', 'failed', 'cancelled') AND created_at < ?").run(now() - 30 * DAY);
+  return removed;
+}
+
+// ------------------------------------------------------------------ device panel
+/** the backup state of a topology device (for every signed-in user: times and counts, no text) */
+function nodeSummary(nodeId) {
+  const node = db.prepare('SELECT * FROM nodes WHERE id = ?').get(String(nodeId));
+  if (!node) throw new DiscoveryError('Node not found', 404);
+  const target = require('../discovery/devicesync.service').targetForNode(node);
+  if (!target) return { nodeId: node.id, target: null };
+  const st = db.prepare('SELECT * FROM config_state WHERE target_id = ?').get(target.id) || {};
+  const latest = db.prepare('SELECT * FROM config_snapshots WHERE target_id = ? ORDER BY collected_at DESC, rowid DESC LIMIT 1').get(target.id);
+  const versions = db.prepare('SELECT COUNT(*) AS c FROM config_snapshots WHERE target_id = ?').get(target.id).c;
+  return {
+    nodeId: node.id,
+    target: { id: target.id, name: target.name, canBackUp: !canBackUp(target), reason: canBackUp(target) },
+    versions,
+    latestAt: latest?.collected_at || null,
+    lastSeenAt: latest?.last_seen_at || null,
+    lastChangedAt: st.last_changed_at || null,
+    lastOkAt: st.last_ok_at || null,
+    lastError: st.last_error || '',
+    lastChange: latest && latest.added !== null ? { added: latest.added, removed: latest.removed } : null
+  };
+}
+
+function backupNode(nodeId, requestedBy = '') {
+  const node = db.prepare('SELECT * FROM nodes WHERE id = ?').get(String(nodeId));
+  if (!node) throw new DiscoveryError('Node not found', 404);
+  const target = require('../discovery/devicesync.service').targetForNode(node);
+  if (!target) throw new DiscoveryError(`${node.name || 'This device'} is not in Device Discovery yet (add it as a target first)`);
+  if (!svc.collectorsOnline().some((c) => (c.capabilities || []).includes('config'))) {
+    throw new DiscoveryError('No collector 0.6.0 or newer is online (configuration backups need it)', 409);
+  }
+  return enqueue(target.id, requestedBy);
+}
+
+let timer = null;
+function start() {
+  if (timer) return;
+  const safe = () => { try { prune(); } catch (err) { console.error('[Configs] retention:', err.message); } };
+  const first = setTimeout(safe, 90 * 1000);
+  first.unref?.();
+  timer = setInterval(safe, 6 * 3600 * 1000);
+  timer.unref?.();
+}
+
+module.exports = {
+  enqueue, enqueueMany, getJob, isConfigJob, lease, complete, store,
+  listTargets, listSnapshots, getSnapshot, rawSnapshot, diff, prune, nodeSummary, backupNode, start
+};
diff --git a/backend/modules/discovery/automation.settings.js b/backend/modules/discovery/automation.settings.js
index ff1f4e3..93f135d 100644
--- a/backend/modules/discovery/automation.settings.js
+++ b/backend/modules/discovery/automation.settings.js
@@ -8,7 +8,9 @@
 const { getSetting, setSetting } = require('../../services/settings.service');
 const { DiscoveryError } = require('./discovery.service');
 
-const LIMITS = { staleDays: [1, 365, 30], alertRetentionDays: [7, 730, 90], historyDays: [7, 365, 30] };
+// 9.7.0: configKeepDays / configKeepMin - configuration versions older than configKeepDays are deleted,
+//        but the newest configKeepMin of each device always stay
+const LIMITS = { staleDays: [1, 365, 30], alertRetentionDays: [7, 730, 90], historyDays: [7, 365, 30], configKeepDays: [7, 3650, 90], configKeepMin: [1, 1000, 10] };
 
 function getAutomation() {
   let raw = {};
diff --git a/backend/modules/discovery/discovery.db.js b/backend/modules/discovery/discovery.db.js
index f0dfbd0..fac469c 100644
--- a/backend/modules/discovery/discovery.db.js
+++ b/backend/modules/discovery/discovery.db.js
@@ -306,6 +306,53 @@ db.exec(`
   CREATE INDEX IF NOT EXISTS idx_discovery_alerts_key ON discovery_alerts(key, resolved_at);
   CREATE INDEX IF NOT EXISTS idx_discovery_alerts_last ON discovery_alerts(last_at);
 `);
+// Phase 13 (9.7.0): configuration backups. Own job queue (discovery_jobs only allows probe/facts);
+// the lease of either queue never gives out a device that is busy in the other one.
+db.exec(`
+  CREATE TABLE IF NOT EXISTS config_jobs (
+    id TEXT PRIMARY KEY,
+    target_id TEXT NOT NULL,
+    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
+    requested_by TEXT DEFAULT '',
+    attempts INTEGER NOT NULL DEFAULT 0,
+    lease_owner TEXT DEFAULT '',
+    lease_until INTEGER,
+    error TEXT DEFAULT '',
+    created_at INTEGER NOT NULL,
+    started_at INTEGER,
+    finished_at INTEGER
+  );
+  CREATE INDEX IF NOT EXISTS idx_config_jobs_status ON config_jobs(status, created_at);
+  CREATE INDEX IF NOT EXISTS idx_config_jobs_target ON config_jobs(target_id, created_at);
+
+  CREATE TABLE IF NOT EXISTS config_snapshots (
+    id TEXT PRIMARY KEY,
+    target_id TEXT NOT NULL,
+    collected_at INTEGER NOT NULL,      -- first read with this content
+    last_seen_at INTEGER NOT NULL,      -- last read that still had this content
+    reads INTEGER NOT NULL DEFAULT 1,
+    hash TEXT NOT NULL,                 -- sha256 of the normalized text (secrets hidden, volatile lines removed)
+    format TEXT NOT NULL,
+    size INTEGER NOT NULL,
+    line_count INTEGER NOT NULL,
+    added INTEGER,                      -- against the version before it (NULL for the first one)
+    removed INTEGER,
+    driver TEXT DEFAULT '',
+    text_enc TEXT NOT NULL              -- the device's output, AES-256-GCM like every secret
+  );
+  CREATE INDEX IF NOT EXISTS idx_config_snapshots_target ON config_snapshots(target_id, collected_at);
+
+  CREATE TABLE IF NOT EXISTS config_state (
+    target_id TEXT PRIMARY KEY,
+    last_attempt_at INTEGER,
+    last_ok_at INTEGER,
+    last_error TEXT DEFAULT '',
+    last_changed_at INTEGER
+  );
+`);
+try { db.exec('ALTER TABLE discovery_schedules ADD COLUMN backup_configs INTEGER NOT NULL DEFAULT 0'); } catch (_) { /* exists */ }
+db.prepare("UPDATE config_jobs SET status = 'queued', lease_owner = '', lease_until = NULL WHERE status = 'running'").run();
+
 db.prepare(
   "UPDATE discovery_schedule_runs SET status = 'failed', error = 'TopoForge restarted during the scheduled run', finished_at = ? WHERE status IN ('reading', 'applying', 'refreshing')"
 ).run(Date.now());
diff --git a/backend/modules/discovery/discovery.routes.js b/backend/modules/discovery/discovery.routes.js
index 734484f..2858196 100644
--- a/backend/modules/discovery/discovery.routes.js
+++ b/backend/modules/discovery/discovery.routes.js
@@ -234,6 +234,8 @@ collectorRouter.post('/lease', (req, res) => {
   const caps = Array.isArray(req.body?.capabilities) ? req.body.capabilities.map(String) : [];
   svc.touchCollector(collectorId, req.body?.version, caps);
   let payload = svc.leaseJob(collectorId, caps);
+  // 9.7.0: configuration backups (collector >= 0.6.0 advertises "config")
+  if (!payload && caps.includes('config')) payload = require('../configs/configs.service').lease(collectorId);
   // Phase 5: device jobs first, then a subnet sweep (collector >= 0.5.0 advertises "sweep")
   if (!payload && caps.includes('sweep')) payload = newdev.leaseSweep(collectorId);
   return res.json({ job_payload: payload });
@@ -243,6 +245,15 @@ collectorRouter.post('/jobs/:id/result', (req, res) => {
   try {
     const collectorId = String(req.body?.collector_id || '');
     svc.touchCollector(collectorId);
+    const configs = require('../configs/configs.service');
+    if (configs.isConfigJob(req.params.id)) {
+      const cj = configs.complete(req.params.id, collectorId, {
+        status: req.body?.status === 'done' ? 'done' : 'failed',
+        data: req.body?.data,
+        error: req.body?.error
+      });
+      return res.json({ success: true, status: cj.status });
+    }
     const job = svc.completeJob(req.params.id, collectorId, {
       status: req.body?.status === 'done' ? 'done' : 'failed',
       data: req.body?.data,
diff --git a/backend/modules/discovery/discovery.service.js b/backend/modules/discovery/discovery.service.js
index 6928d3f..f8c502b 100644
--- a/backend/modules/discovery/discovery.service.js
+++ b/backend/modules/discovery/discovery.service.js
@@ -252,6 +252,10 @@ function deleteTarget(id) {
   db.transaction(() => {
     db.prepare("UPDATE discovery_jobs SET status = 'cancelled', finished_at = ? WHERE target_id = ? AND status IN ('queued', 'running')").run(now(), id);
     db.prepare('DELETE FROM discovery_results WHERE target_id = ?').run(id);
+    // Phase 13: its configuration backups go with it
+    db.prepare("UPDATE config_jobs SET status = 'cancelled', finished_at = ? WHERE target_id = ? AND status IN ('queued', 'running')").run(now(), id);
+    db.prepare('DELETE FROM config_snapshots WHERE target_id = ?').run(id);
+    db.prepare('DELETE FROM config_state WHERE target_id = ?').run(id);
     db.prepare('DELETE FROM discovery_targets WHERE id = ?').run(id);
   })();
   notifyFinished(open);
@@ -398,9 +402,12 @@ const leaseTx = db.transaction((collectorId, capabilities) => {
          AND NOT EXISTS (
            SELECT 1 FROM discovery_jobs r JOIN discovery_targets rt ON rt.id = r.target_id
            WHERE r.status = 'running' AND r.lease_until >= ? AND rt.mgmt_ip = tg.mgmt_ip AND r.id != j.id)
+         AND NOT EXISTS (
+           SELECT 1 FROM config_jobs c JOIN discovery_targets ct ON ct.id = c.target_id
+           WHERE c.status = 'running' AND c.lease_until >= ? AND ct.mgmt_ip = tg.mgmt_ip)
        ORDER BY j.created_at LIMIT 1`
     )
-    .get(...kinds, t, t);
+    .get(...kinds, t, t, t);
   if (!job) return null;
 
   db.prepare(
@@ -510,7 +517,9 @@ function getStatus() {
     // Phase 1 needs a collector that advertises "facts" (collector >= 0.2.0)
     inventorySupported: online.some((c) => (c.capabilities || []).includes('facts')),
     // Phase 5 subnet sweeps need collector >= 0.5.0
-    sweepSupported: online.some((c) => (c.capabilities || []).includes('sweep'))
+    sweepSupported: online.some((c) => (c.capabilities || []).includes('sweep')),
+    // Phase 13 configuration backups need collector >= 0.6.0
+    configSupported: online.some((c) => (c.capabilities || []).includes('config'))
   };
 }
 
diff --git a/backend/modules/discovery/schedule.service.js b/backend/modules/discovery/schedule.service.js
index 38f064d..f873e57 100644
--- a/backend/modules/discovery/schedule.service.js
+++ b/backend/modules/discovery/schedule.service.js
@@ -66,6 +66,7 @@ function toPublic(site, r) {
     enabled: Boolean(r?.enabled),
     ...s,
     writeAuto: r ? Boolean(r.write_auto) : true,
+    backupConfigs: Boolean(r?.backup_configs), // 9.7.0
     description: calc.describe(s),
     nextRunAt: r?.enabled ? r.next_run_at : null,
     lastRunAt: r?.last_run_at || null,
@@ -99,6 +100,7 @@ function update(siteId, body = {}, username = '') {
   }
   const enabled = body.enabled !== undefined ? Boolean(body.enabled) : Boolean(cur?.enabled);
   const writeAuto = body.writeAuto !== undefined ? Boolean(body.writeAuto) : cur ? Boolean(cur.write_auto) : true;
+  const backupConfigs = body.backupConfigs !== undefined ? Boolean(body.backupConfigs) : Boolean(cur?.backup_configs);
   const t = now();
   const next = enabled ? calc.nextRun(s, t, cur?.last_run_at || null) : null;
   db.prepare(
@@ -107,6 +109,7 @@ function update(siteId, body = {}, username = '') {
      ON CONFLICT(site_id) DO UPDATE SET enabled = @en, mode = @mode, time = @time, weekdays = @wd, interval_hours = @ih,
        write_auto = @wa, next_run_at = @next, updated_by = @by, updated_at = @t`
   ).run({ site: site.id, en: enabled ? 1 : 0, mode: s.mode, time: s.time, wd: JSON.stringify(s.weekdays), ih: s.intervalHours, wa: writeAuto ? 1 : 0, next, by: username || '', t });
+  db.prepare('UPDATE discovery_schedules SET backup_configs = ? WHERE site_id = ?').run(backupConfigs ? 1 : 0, site.id);
   if (!enabled) alerts.resolve(`schedule:${site.id}`);
   return toPublic(site, db.prepare('SELECT * FROM discovery_schedules WHERE site_id = ?').get(site.id));
 }
@@ -163,6 +166,14 @@ function runSite(siteId, trigger = 'schedule', username = '') {
     return runToPublic(db.prepare('SELECT * FROM discovery_schedule_runs WHERE id = ?').get(id));
   }
   setRun(id, { run_id: run.id, targets: run.total, step_message: `Reading ${run.total} device(s)…` });
+  // 9.7.0: configuration backups of the same devices (queued now; the collector does them after the reads)
+  if (sched?.backup_configs) {
+    try {
+      require('../configs/configs.service').enqueueMany({ siteId: site.id }, 'schedule');
+    } catch (err) {
+      console.error('[Discovery] scheduled config backup', site.id, err.message);
+    }
+  }
   setImmediate(() => pipeline(id, site, run.id, writeAuto).catch((err) => {
     console.error('[Discovery] scheduled run', err);
     setRun(id, { status: 'failed', error: err.message, step_message: '', finished_at: now() });
diff --git a/backend/modules/index.js b/backend/modules/index.js
index 44aeba3..0b20872 100644
--- a/backend/modules/index.js
+++ b/backend/modules/index.js
@@ -7,6 +7,7 @@ const { startPingMonitor } = require('./ping/pingMonitor.service');
 const zabbixRoutes = require('./zabbix/zabbix.routes');
 const { startZabbixMonitor } = require('./zabbix/zabbix.service');
 const discovery = require('./discovery/discovery.routes');
+const configRoutes = require('./configs/configs.routes');
 
 function registerModules(app) {
   app.use('/api/ping', pingRoutes);
@@ -17,6 +18,7 @@ function registerModules(app) {
 
   app.use('/api/discovery', discovery.router);
   app.use('/api/internal/collector', discovery.collectorRouter);
+  app.use('/api/configs', configRoutes); // 9.7.0 configuration archive
 }
 
 module.exports = { registerModules };
diff --git a/backend/server.js b/backend/server.js
index dcd70d6..2504dc8 100644
--- a/backend/server.js
+++ b/backend/server.js
@@ -22,6 +22,8 @@ const { attachSshWebSocketServer } = require('./services/sshTerminal.service');
 
 const app = express();
 app.use(cors());
+// 9.7.0: configuration backups from the local collector can be large (a big FortiGate: tens of MB)
+app.use('/api/internal/collector', express.json({ limit: '50mb' }));
 app.use(express.json({ limit: '10mb' }));
 
 // 4. Mount core API routes
diff --git a/backend/services/auditLog.service.js b/backend/services/auditLog.service.js
index f38caf7..1eb522d 100644
--- a/backend/services/auditLog.service.js
+++ b/backend/services/auditLog.service.js
@@ -366,6 +366,12 @@ function buildAuditEvent(req, res, preState) {
 
   // Device discovery (names only - credential secrets are never logged)
   if (resource === 'internal') return null;
+  // 9.7.0 configuration archive (downloads are logged by the route itself)
+  if (resource === 'configs') {
+    if (res.statusCode >= 400 || subPath !== 'backup') return null;
+    const scope = body.nodeId ? `device ${body.nodeId}` : body.siteId ? `site ${body.siteId}` : `${(body.targetIds || []).length} device(s)`;
+    return { category: 'discovery', action: 'CONFIG_BACKUP', targetName: scope, details: `Configuration backup started (${scope})` };
+  }
   if (resource === 'discovery') {
     const what = subPath || 'discovery';
     if (subPath === 'policies') {
diff --git a/collector/tests/recorded_config/fortios_backup.conf b/collector/tests/recorded_config/fortios_backup.conf
new file mode 100644
index 0000000..e34a545
--- /dev/null
+++ b/collector/tests/recorded_config/fortios_backup.conf
@@ -0,0 +1,59 @@
+#config-version=FGT100F-7.4.4-FW-build2662-240514:opmode=0:vdom=0:user=topoforge-api
+#conf_file_ver=1987654321012345
+#buildno=2662
+#global_vdom=1
+config system global
+    set hostname "FW-BR-01"
+    set timezone "Asia/Tehran"
+end
+config system admin
+    edit "admin"
+        set accprofile "super_admin"
+        set password ENC SH2nlSm9Vbrz1G0FtZkFQGQx9wD6e6QB0ezWDoYNUhq3MHcSV6Y3
+    next
+end
+config system interface
+    edit "port1"
+        set vdom "root"
+        set ip 203.0.113.6 255.255.255.252
+        set allowaccess ping https ssh
+    next
+    edit "internal"
+        set vdom "root"
+        set ip 10.20.0.1 255.255.255.0
+    next
+end
+config system snmp community
+    edit 1
+        set name "FgtCommunity"
+    next
+end
+config vpn ipsec phase1-interface
+    edit "TO-HQ"
+        set interface "port1"
+        set remote-gw 203.0.113.10
+        set psksecret ENC kQ9tYq1cWn0pVx8uZ2rF5hJ3mB7dL4sA6gE1oI9yT2wR8eU5
+    next
+end
+config vpn certificate local
+    edit "Fortinet_SSL"
+        set password ENC Zx1Cv2Bn3Mm4Aa5Ss6Dd7Ff8Gg9Hh0
+        set private-key "-----BEGIN ENCRYPTED PRIVATE KEY-----
+abcdefghABCDEFGH
+-----END ENCRYPTED PRIVATE KEY-----"
+        set certificate "-----BEGIN CERTIFICATE-----
+PUBLICcertPART
+-----END CERTIFICATE-----"
+    next
+end
+config firewall policy
+    edit 1
+        set name "LAN-to-WAN"
+        set srcintf "internal"
+        set dstintf "port1"
+        set action accept
+        set schedule "always"
+        set service "ALL"
+        set nat enable
+    next
+end
diff --git a/collector/tests/recorded_config/ios_running.txt b/collector/tests/recorded_config/ios_running.txt
new file mode 100644
index 0000000..653bf3d
--- /dev/null
+++ b/collector/tests/recorded_config/ios_running.txt
@@ -0,0 +1,64 @@
+Building configuration...
+
+Current configuration : 2817 bytes
+!
+! Last configuration change at 09:12:44 IRST Tue Dec 29 2026 by netops
+! NVRAM config last updated at 09:13:02 IRST Tue Dec 29 2026 by netops
+!
+version 15.0
+no service pad
+service timestamps debug datetime msec
+service password-encryption
+!
+hostname ACC-FL2-01
+!
+boot-start-marker
+boot-end-marker
+!
+enable secret 5 $1$mERr$hx5rVt7rPNoS4wqbXKX7m0
+!
+username netops privilege 15 secret 5 $1$Xk2c$Q0sWw7Ruyv1GkTcmt9c3r/
+username backup privilege 1 password 7 0822455D0A16
+aaa new-model
+!
+aaa authentication login default group tacacs+ local
+!
+clock timezone IRST 3 30
+ntp clock-period 36029056
+!
+vlan 10
+ name USERS
+vlan 20
+ name VOICE
+!
+interface GigabitEthernet0/1
+ description UPLINK-DIST-B1-01
+ switchport mode trunk
+!
+interface GigabitEthernet0/2
+ description PC-ROOM-204
+ switchport access vlan 10
+ switchport mode access
+!
+interface Vlan10
+ ip address 10.10.10.12 255.255.255.0
+ standby 1 authentication md5 key-string HsrpKey2026
+!
+router ospf 1
+ area 0 authentication message-digest
+!
+ip ospf message-digest-key 1 md5 7 094F471A1A0A
+snmp-server community Publ1cR0 RO
+snmp-server community Wr1teRW RW 99
+snmp-server user nms-user nms-group v3 auth sha AuthPass123 priv aes 128 PrivPass123
+tacacs-server host 10.0.0.5 key 7 104D000A0618
+radius-server key Rad1usKey
+crypto isakmp key VpnPsk2026 address 203.0.113.10
+!
+line con 0
+ password 7 02050D480809
+line vty 0 4
+ password 7 110A1016141D
+ transport input ssh
+!
+end
diff --git a/collector/tests/recorded_config/junos_set.txt b/collector/tests/recorded_config/junos_set.txt
new file mode 100644
index 0000000..8edc0d4
--- /dev/null
+++ b/collector/tests/recorded_config/junos_set.txt
@@ -0,0 +1,13 @@
+## Last commit: 2026-12-29 09:30:00 IRST by netops
+set version 21.4R3-S5.4
+set system host-name SRX-EDGE-01
+set system root-authentication encrypted-password "$6$abcd$RootHashValueGoesHere0123456789"
+set system login user netops class super-user
+set system login user netops authentication encrypted-password "$6$efgh$UserHashValueGoesHere9876543210"
+set system services ssh
+set snmp community JunCommunity authorization read-only
+set security ike policy IKE-POL pre-shared-key ascii-text "$9$PskValueEncoded123"
+set protocols ospf area 0.0.0.0 interface ge-0/0/1.0 authentication md5 1 key "$9$Md5KeyEncoded456"
+set interfaces ge-0/0/0 description UPLINK-ISP
+set interfaces ge-0/0/0 unit 0 family inet address 203.0.113.2/30
+set interfaces ge-0/0/1 unit 0 family inet address 10.0.1.1/24
diff --git a/collector/tests/recorded_config/nxos_running.txt b/collector/tests/recorded_config/nxos_running.txt
new file mode 100644
index 0000000..5d456d5
--- /dev/null
+++ b/collector/tests/recorded_config/nxos_running.txt
@@ -0,0 +1,20 @@
+!Command: show running-config
+!Running configuration last done at: Tue Dec 29 09:20:11 2026
+!Time: Fri Jan  1 08:00:00 2027
+
+version 9.3(8) Bios:version 05.45
+hostname N9K-CORE-01
+feature tacacs+
+feature lacp
+username admin password 5 $5$KLMNOP$abcdefghijklmnopqrstuvwxyz0123456789ABCDE  role network-admin
+username netops password 5 $5$QRSTUV$zyxwvutsrqponmlkjihgfedcba9876543210EDCBA  role network-operator
+tacacs-server key 7 "N9kTacKey"
+snmp-server user nms network-admin auth sha 0x1234abcd priv aes-128 0x5678ef01 localizedkey
+snmp-server community N9kCommunity group network-operator
+vlan 1,10,20
+interface Ethernet1/1
+  description to DIST-B1-01
+  switchport mode trunk
+interface mgmt0
+  vrf member management
+  ip address 10.0.0.13/24
diff --git a/collector/tests/test_config.py b/collector/tests/test_config.py
new file mode 100644
index 0000000..3c745ac
--- /dev/null
+++ b/collector/tests/test_config.py
@@ -0,0 +1,141 @@
+"""Phase 13 (collector 0.6.0): configuration backup jobs (config/v1)."""
+import sys
+import threading
+from http.server import BaseHTTPRequestHandler, HTTPServer
+from pathlib import Path
+
+import pytest
+
+sys.path.insert(0, str(Path(__file__).parent))
+sys.path.insert(0, str(Path(__file__).parent.parent))
+from fakes.fake_ssh_device import PASSWORD, USERNAME, FakeDevice  # noqa: E402
+
+from topoforge_collector.drivers.base import DriverError  # noqa: E402
+from topoforge_collector.drivers.ssh_cli import clean_config  # noqa: E402
+from topoforge_collector.normalize.config_schema import ConfigResult  # noqa: E402
+from topoforge_collector.runner import run_job  # noqa: E402
+
+REC = Path(__file__).parent / "recorded_config"
+IOS_CFG = (REC / "ios_running.txt").read_text()
+JUNOS_CFG = (REC / "junos_set.txt").read_text()
+FGT_CFG = (REC / "fortios_backup.conf").read_text()
+TOKEN = "fgt-cfg-token"
+
+
+def crlf(s):
+    return s.replace("\n", "\r\n")
+
+
+def job(ip, driver, primary, snmp=None, port=None):
+    params = {"port": port} if port else {}
+    if primary == "ssh":
+        cred = {"kind": "ssh", "username": USERNAME, "params": params, "secret": {"password": PASSWORD}}
+    elif primary == "api":
+        cred = {"kind": "api_token", "params": {**params, "scheme": "http"}, "secret": {"token": TOKEN}}
+    else:
+        cred = None
+    return {
+        "job": {"id": "j1", "kind": "config"},
+        "target": {"id": "t1", "name": "x", "mgmt_ip": ip, "driver": driver},
+        "credentials": {"primary": cred, "snmp": snmp},
+        "timeout_sec": 10,
+    }
+
+
+def test_ios_running_config():
+    dev = FakeDevice("ACC-FL2-01#", {"show running-config": crlf(IOS_CFG)})
+    try:
+        r = run_job(job("127.0.0.1", "ios", "ssh", port=dev.port))
+    finally:
+        dev.close()
+    ConfigResult.model_validate(r)
+    assert r["schema"] == "config/v1" and r["format"] == "ios" and r["transport"] == "ssh"
+    assert "hostname ACC-FL2-01" in r["text"] and r["text"].rstrip().endswith("end")
+    assert "\r" not in r["text"]
+
+
+def test_junos_display_set():
+    dev = FakeDevice("netops@SRX-EDGE-01> ", {
+        "set cli screen-width 511": "Screen width set to 511", "set cli screen-length 0": "Screen length set to 0",
+        "set cli complete-on-space off": "Disabling complete-on-space",
+        "show configuration | display set | no-more": crlf(JUNOS_CFG)})
+    try:
+        r = run_job(job("127.0.0.1", "junos", "ssh", port=dev.port))
+    finally:
+        dev.close()
+    assert r["format"] == "junos-set" and "set system host-name SRX-EDGE-01" in r["text"]
+
+
+def test_ios_refused_says_privilege():
+    dev = FakeDevice("ACC-FL2-01#", {"show running-config": "% Invalid input detected at '^' marker."})
+    try:
+        with pytest.raises(DriverError, match="privilege 15"):
+            run_job(job("127.0.0.1", "ios", "ssh", port=dev.port))
+    finally:
+        dev.close()
+
+
+def test_snmp_only_target_cannot_back_up():
+    with pytest.raises(DriverError, match="SSH or API credential"):
+        run_job(job("127.0.0.1", "auto", None, snmp={"kind": "snmp_v2c", "secret": {"community": "x"}}))
+    with pytest.raises(DriverError, match="SNMP only"):
+        run_job(job("127.0.0.1", "snmp", "ssh"))
+
+
+def fgt_handler(mode):
+    class H(BaseHTTPRequestHandler):
+        def log_message(self, *a):
+            pass
+
+        def _text(self, code, body, ctype="text/plain"):
+            self.send_response(code)
+            self.send_header("Content-Type", ctype)
+            self.end_headers()
+            self.wfile.write(body.encode())
+
+        def do_GET(self):
+            if self.headers.get("Authorization") != f"Bearer {TOKEN}":
+                return self._text(401, "{}", "application/json")
+            if self.path == "/api/v2/monitor/system/config/backup?scope=global":
+                if mode == "get":
+                    return self._text(200, crlf(FGT_CFG), "application/octet-stream")
+                if mode == "forbidden":
+                    return self._text(403, "{}", "application/json")
+                return self._text(405, '{"status":"error"}', "application/json")  # 7.6: POST only
+            return self._text(404, "{}", "application/json")
+
+        def do_POST(self):
+            if self.headers.get("Authorization") != f"Bearer {TOKEN}":
+                return self._text(401, "{}", "application/json")
+            length = int(self.headers.get("Content-Length") or 0)
+            body = self.rfile.read(length).decode()
+            if self.path == "/api/v2/monitor/system/config/backup" and '"scope": "global"' in body and mode == "post":
+                return self._text(200, FGT_CFG)
+            return self._text(404, "{}", "application/json")
+    return H
+
+
+@pytest.mark.parametrize("mode", ["get", "post"])
+def test_fortigate_backup(mode):
+    srv = HTTPServer(("127.0.0.1", 0), fgt_handler(mode))
+    threading.Thread(target=srv.serve_forever, daemon=True).start()
+    try:
+        r = run_job(job("127.0.0.1", "fortigate", "api", port=srv.server_address[1]))
+    finally:
+        srv.shutdown()
+    assert r["format"] == "fortios" and r["transport"] == "api"
+    assert r["text"].startswith("#config-version=") and "\r" not in r["text"]
+
+
+def test_fortigate_backup_forbidden_explains():
+    srv = HTTPServer(("127.0.0.1", 0), fgt_handler("forbidden"))
+    threading.Thread(target=srv.serve_forever, daemon=True).start()
+    try:
+        with pytest.raises(DriverError, match="sysgrp"):
+            run_job(job("127.0.0.1", "fortigate", "api", port=srv.server_address[1]))
+    finally:
+        srv.shutdown()
+
+
+def test_clean_config_trims_blank_edges():
+    assert clean_config("\r\n\r\nhostname X\r\nend\r\n\r\n", "ios") == "hostname X\nend\n"
diff --git a/collector/topoforge_collector/__init__.py b/collector/topoforge_collector/__init__.py
index 5a23ce6..2eea1c4 100644
--- a/collector/topoforge_collector/__init__.py
+++ b/collector/topoforge_collector/__init__.py
@@ -1,2 +1,2 @@
 """TopoForge device collector."""
-__version__ = "0.5.2"
+__version__ = "0.6.0"
diff --git a/collector/topoforge_collector/drivers/fortigate.py b/collector/topoforge_collector/drivers/fortigate.py
index 8fe75d0..18e5463 100644
--- a/collector/topoforge_collector/drivers/fortigate.py
+++ b/collector/topoforge_collector/drivers/fortigate.py
@@ -46,7 +46,7 @@ class FortiGateDriver(Driver):
             self._session = s
         return self._session
 
-    def _get(self, path: str):
+    def _send(self, path: str, method: str = "GET", body: dict | None = None) -> requests.Response:
         c = self.credential
         if c.kind != "api_token":
             raise DriverError(
@@ -62,9 +62,9 @@ class FortiGateDriver(Driver):
         if not verify:
             urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)
         url = f"{scheme}://{self.host}:{port}{path}"
+        headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
         try:
-            r = self._http().get(url, headers={"Authorization": f"Bearer {token}", "Accept": "application/json"},
-                                 timeout=self.timeout, verify=verify, allow_redirects=False)
+            r = self._http().request(method, url, headers=headers, json=body, timeout=self.timeout, verify=verify, allow_redirects=False)
         except requests.exceptions.SSLError as e:
             raise FortiApiError("TLS verification failed (untick 'verify TLS' on the credential or install the CA)") from e
         except requests.exceptions.ConnectTimeout as e:
@@ -88,6 +88,10 @@ class FortiGateDriver(Driver):
                                 "to it, or the admin is limited to other VDOMs", 403)
         if r.status_code >= 400:
             raise FortiApiError(f"FortiGate API HTTP {r.status_code} on {path.split('?')[0]}", r.status_code)
+        return r
+
+    def _get(self, path: str):
+        r = self._send(path)
         try:
             return r.json()
         except ValueError as e:
@@ -142,3 +146,41 @@ class FortiGateDriver(Driver):
             warnings.append(f"neighbour parser failed: {type(e).__name__}: {e}")
         return ProbeResult(device=device, transport="api", driver=self.name, warnings=warnings + parse_warnings,
                            interfaces=interfaces, vlans=vlans, neighbors=neighbors)
+
+    BACKUP_PATH = "/api/v2/monitor/system/config/backup"
+
+    def config(self) -> tuple[str, str, list[str]]:
+        """Phase 13: the full configuration backup (all VDOMs with scope=global), read through the API.
+
+        FortiOS up to 7.4 answers GET; 7.6 wants POST with a JSON body. The answer is the backup file itself.
+        """
+        warnings: list[str] = []
+        self.timeout = max(self.timeout, 120)  # a big config takes a while to build
+        r = None
+        try:
+            r = self._send(f"{self.BACKUP_PATH}?scope=global")
+        except FortiApiError as e:
+            if e.status not in (400, 404, 405):
+                if e.status == 403:
+                    raise FortiApiError("FortiGate refused the configuration backup (HTTP 403): the API admin's profile needs "
+                                        "read access to System (sysgrp), and the admin must not be limited to one VDOM", 403) from e
+                raise
+        text = self._backup_text(r) if r is not None else ""
+        if not text:
+            r = self._send(self.BACKUP_PATH, method="POST", body={"destination": "file", "scope": "global"})
+            text = self._backup_text(r)
+        if not text:
+            raise FortiApiError("The FortiGate answered the backup request without a configuration file")
+        text = text.replace("\r\n", "\n")
+        if not text.endswith("\n"):
+            text += "\n"
+        return text, "fortios", warnings
+
+    @staticmethod
+    def _backup_text(r: requests.Response) -> str:
+        body = r.content.decode("utf-8", errors="replace")
+        head = body.lstrip()[:200]
+        if head.startswith("#config-version") or head.startswith("config "):
+            return body
+        return ""  # JSON (an error or a newer API's answer) is not a configuration
+
diff --git a/collector/topoforge_collector/drivers/ssh_cli.py b/collector/topoforge_collector/drivers/ssh_cli.py
index f594da3..4779086 100644
--- a/collector/topoforge_collector/drivers/ssh_cli.py
+++ b/collector/topoforge_collector/drivers/ssh_cli.py
@@ -27,6 +27,22 @@ NETMIKO_TYPES = {
     "junos": "juniper_junos",
 }
 VENDORS = {"ios": "Cisco", "nxos": "Cisco", "junos": "Juniper"}
+# Phase 13: the command that prints the whole configuration (read-only) and the format name of its output
+CONFIG_COMMANDS = {
+    "ios": ("show running-config", "ios"),
+    "nxos": ("show running-config", "nxos"),
+    "junos": ("show configuration | display set | no-more", "junos-set"),
+}
+
+
+def clean_config(text: str, platform: str) -> str:
+    """Drop the echo/prompt leftovers Netmiko may keep, keep the configuration itself unchanged."""
+    lines = (text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")
+    while lines and not lines[0].strip():
+        lines.pop(0)
+    while lines and not lines[-1].strip():
+        lines.pop()
+    return "\n".join(lines) + "\n" if lines else ""
 
 
 def hostname_from_prompt(prompt: str, platform: str) -> str | None:
@@ -141,3 +157,38 @@ class SshCliDriver(Driver):
         return ProbeResult(device=device, transport="ssh", driver=self.name,
                            warnings=warnings + parse_warnings + if_warnings + nb_warnings,
                            interfaces=interfaces, vlans=vlans, neighbors=neighbors)
+
+    def config(self) -> tuple[str, str, list[str]]:
+        """Phase 13: the running configuration (show command only; no config mode, nothing written)."""
+        cmd, fmt = CONFIG_COMMANDS[self.platform]
+        conn = self._connect()
+        warnings: list[str] = []
+        try:
+            prompt = conn.find_prompt()
+            # IOS shows the running config only at privilege 15: enter enable mode when the credential has the secret
+            if self.platform == "ios" and prompt.strip().endswith(">"):
+                if self.credential.secret.get("enable_secret"):
+                    try:
+                        conn.enable()
+                    except Exception as e:  # noqa: BLE001
+                        raise DriverError(f"enable failed ({type(e).__name__}): check the enable secret on the credential") from e
+                else:
+                    warnings.append("user is not at privilege 15 and the credential has no enable secret")
+            budget = max(180, self.timeout * 4)  # a big Nexus or a stack prints for a while
+            try:
+                out = conn.send_command(cmd, read_timeout=budget, strip_command=True, strip_prompt=True)
+            except Exception as e:  # noqa: BLE001
+                raise DriverError(f"{cmd}: no complete answer ({type(e).__name__})") from e
+        finally:
+            try:
+                conn.disconnect()
+            except Exception:  # noqa: BLE001
+                pass
+        if is_cli_error(out):
+            hint = " (the SSH user needs privilege 15, or an enable secret on the credential)" if self.platform == "ios" else ""
+            raise DriverError(f"{cmd} was refused by the device{hint}")
+        text = clean_config(out, self.platform)
+        if len(text.strip().splitlines()) < 3:
+            raise DriverError(f"{cmd} returned almost nothing{' (privilege too low?)' if self.platform == 'ios' else ''}")
+        return text, fmt, warnings
+
diff --git a/collector/topoforge_collector/main.py b/collector/topoforge_collector/main.py
index 8741185..05b6571 100644
--- a/collector/topoforge_collector/main.py
+++ b/collector/topoforge_collector/main.py
@@ -21,7 +21,7 @@ from .runner import run_job
 from .sweep import run_sweep
 
 log = logging.getLogger("topoforge.collector")
-CAPABILITIES = ["probe", "facts", "sweep"]
+CAPABILITIES = ["probe", "facts", "sweep", "config"]  # config: Phase 13 (0.6.0)
 
 
 class Collector:
diff --git a/collector/topoforge_collector/normalize/config_schema.py b/collector/topoforge_collector/normalize/config_schema.py
new file mode 100644
index 0000000..9335477
--- /dev/null
+++ b/collector/topoforge_collector/normalize/config_schema.py
@@ -0,0 +1,37 @@
+"""config/v1 - a device's configuration as text (Phase 13, collector >= 0.6.0).
+
+Sent by the collector for a job of kind "config". The text is the device's own output, unchanged:
+the backend stores it encrypted, hides secrets when showing it, and compares versions.
+"""
+from __future__ import annotations
+
+from typing import Literal
+
+from pydantic import BaseModel, ConfigDict, Field
+
+from .schema import Target
+
+SCHEMA_ID = "config/v1"
+MAX_CHARS = 40 * 1024 * 1024  # the backend accepts up to 50 MB of JSON on the collector API
+
+# ios: show running-config (IOS / IOS-XE) · nxos: show running-config · junos-set: show configuration | display set
+# fortios: the REST API backup (the same file as System > Configuration > Backup)
+FORMATS = ("ios", "nxos", "junos-set", "fortios")
+
+
+class ConfigResult(BaseModel):
+    model_config = ConfigDict(extra="forbid", populate_by_name=True)
+
+    schema_: Literal["config/v1"] = Field(default=SCHEMA_ID, alias="schema")
+    kind: Literal["config"] = "config"
+    target: Target
+    collected_at: str = Field(description="ISO-8601 UTC")
+    driver: str
+    transport: Literal["ssh", "api"]
+    duration_ms: int = Field(ge=0)
+    format: Literal["ios", "nxos", "junos-set", "fortios"]
+    text: str = Field(max_length=MAX_CHARS)
+    warnings: list[str] = Field(default_factory=list)
+
+    def to_wire(self) -> dict:
+        return self.model_dump(by_alias=True, mode="json")
diff --git a/collector/topoforge_collector/runner.py b/collector/topoforge_collector/runner.py
index 09c15b1..994dd03 100644
--- a/collector/topoforge_collector/runner.py
+++ b/collector/topoforge_collector/runner.py
@@ -9,6 +9,7 @@ from .drivers.base import Credential, DriverError, ProbeResult
 from .drivers.fortigate import FortiGateDriver
 from .drivers.snmp import SnmpDriver
 from .drivers.ssh_cli import NETMIKO_TYPES, SshCliDriver
+from .normalize.config_schema import MAX_CHARS, ConfigResult
 from .normalize.schema import DeviceFacts, Facts, Target
 
 SUPPORTED_DRIVERS = ("auto", "snmp", "ios", "nxos", "junos", "fortigate")
@@ -182,8 +183,54 @@ def run_facts(job: dict) -> dict:
     return facts.to_wire()
 
 
+def run_config(job: dict) -> dict:
+    """Phase 13: the device's configuration as text (config/v1). Needs the SSH or API credential."""
+    target = job["target"]
+    creds = job.get("credentials") or {}
+    host = target["mgmt_ip"]
+    driver = target.get("driver") or "auto"
+    if driver not in SUPPORTED_DRIVERS:
+        raise DriverError(f"Unknown driver {driver!r}")
+    if driver == "snmp":
+        raise DriverError("This target is read over SNMP only: a configuration backup needs an SSH or API credential")
+    timeout = float(job.get("timeout_sec") or 60)
+    primary_cred = Credential.from_wire(creds.get("primary"))
+    if primary_cred is None:
+        raise DriverError("A configuration backup needs the target's SSH or API credential (SNMP cannot read it)")
+
+    started = time.monotonic()
+    warnings: list[str] = []
+    platform_hint = driver if driver in NETMIKO_TYPES else target.get("platform_hint")
+    if platform_hint not in NETMIKO_TYPES and primary_cred.kind == "ssh":
+        snmp_cred = Credential.from_wire(creds.get("snmp"))
+        if snmp_cred is not None:
+            try:
+                platform_hint = SnmpDriver(host, snmp_cred, timeout=5).probe().device.platform
+            except DriverError as e:
+                warnings.append(f"snmp: {e}")
+    d = _primary_driver(driver, host, primary_cred, platform_hint, timeout)
+    if d is None or not hasattr(d, "config"):
+        raise DriverError("No driver can read the configuration of this target")
+    text, fmt, w = d.config()
+    if len(text) > MAX_CHARS:
+        raise DriverError(f"The configuration is larger than {MAX_CHARS // (1024 * 1024)} MB")
+    result = ConfigResult(
+        target=Target(target_id=target["id"], mgmt_ip=host, netbox_device_id=target.get("netbox_device_id")),
+        collected_at=datetime.now(timezone.utc).isoformat(timespec="seconds"),
+        driver=d.name,
+        transport=d.transport,
+        duration_ms=int((time.monotonic() - started) * 1000),
+        format=fmt,
+        text=text,
+        warnings=warnings + w,
+    )
+    return result.to_wire()
+
+
 def run_job(job: dict) -> dict:
     kind = job.get("job", {}).get("kind")
+    if kind == "config":
+        return run_config(job)
     if kind == "probe":
         return run_probe(job)
     if kind == "facts":
diff --git a/frontend/src/App.jsx b/frontend/src/App.jsx
index 43becc3..0a460ab 100644
--- a/frontend/src/App.jsx
+++ b/frontend/src/App.jsx
@@ -1299,6 +1299,31 @@ export default function App() {
   const [zabbixModalOpen, setZabbixModalOpen] = useState(false);
   const [discoveryModalOpen, setDiscoveryModalOpen] = useState(false);
   const [discoveryTab, setDiscoveryTab] = useState({ tab: null, key: 0 });
+  // 9.7.0: the device panel, the right-click menu and alerts open Device Discovery › Configs, or start a backup
+  useEffect(() => {
+    const open = (e) => {
+      setDiscoveryTab((t) => ({ tab: 'configs', key: t.key + 1, focus: e.detail?.targetId || null }));
+      setDiscoveryModalOpen(true);
+    };
+    const backup = async (e) => {
+      const { nodeId, name } = e.detail || {};
+      try {
+        const resp = await apiFetch('/configs/backup', { method: 'POST', body: JSON.stringify({ nodeId }) });
+        const data = await resp.json().catch(() => ({}));
+        if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
+        showToast(`Backing up the configuration of ${name || 'the device'}… (Device Discovery › Configs)`);
+        window.dispatchEvent(new CustomEvent('topoforge:config-backup-queued', { detail: { nodeId, job: data.jobs?.[0] } }));
+      } catch (err) {
+        showToast(`Config backup: ${err.message}`);
+      }
+    };
+    window.addEventListener('topoforge:open-configs', open);
+    window.addEventListener('topoforge:backup-config', backup);
+    return () => {
+      window.removeEventListener('topoforge:open-configs', open);
+      window.removeEventListener('topoforge:backup-config', backup);
+    };
+  }, [showToast]);
 
   // 8.4.0: right-click > "Read device now": collector read -> automatic NetBox changes -> topology update
   const handleReadDevice = useCallback(async (node) => {
@@ -2509,6 +2534,7 @@ export default function App() {
           onToast={showToast}
           initialTab={discoveryTab.tab}
           initialTabKey={discoveryTab.key}
+          initialFocus={discoveryTab.focus}
           onClose={() => setDiscoveryModalOpen(false)}
         />
       )}
diff --git a/frontend/src/components/canvas/CanvasContextMenu.jsx b/frontend/src/components/canvas/CanvasContextMenu.jsx
index ad3e444..5e395ff 100644
--- a/frontend/src/components/canvas/CanvasContextMenu.jsx
+++ b/frontend/src/components/canvas/CanvasContextMenu.jsx
@@ -11,7 +11,8 @@ import {
   Radar,
   RefreshCw,
   PanelRight,
-  Cable
+  Cable,
+  FileCode2
 } from 'lucide-react';
 import { LINK_COLORS } from '../../constants/topology';
 
@@ -278,6 +279,24 @@ export default function CanvasContextMenu({
           </div>
         )}
 
+        {/* 9.7.0: configuration backup of this device (admins; needs a Device Discovery target with SSH/API) */}
+        {isAdmin && !isRemotePeer && node.type !== 'cloud' && (
+          <div className="py-1 border-t border-neutral-800" data-testid="node-config-menu">
+            <button
+              type="button"
+              onClick={() => {
+                onClose();
+                window.dispatchEvent(new CustomEvent('topoforge:backup-config', { detail: { nodeId: node.id, name: node.name } }));
+              }}
+              className="w-full px-3.5 py-1.5 text-left text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5 transition-colors"
+              title="The collector reads the device's configuration now; a new version is kept if it changed"
+            >
+              <FileCode2 className="w-3.5 h-3.5 text-violet-300" />
+              <span>Back up config now</span>
+            </button>
+          </div>
+        )}
+
         {/* Edit / Duplicate / Delete */}
         <div className="py-1 border-t border-neutral-800">
           <button
diff --git a/frontend/src/components/canvas/DevicePanel.jsx b/frontend/src/components/canvas/DevicePanel.jsx
index f82cd3f..932951c 100644
--- a/frontend/src/components/canvas/DevicePanel.jsx
+++ b/frontend/src/components/canvas/DevicePanel.jsx
@@ -1,7 +1,7 @@
 import React, { useCallback, useEffect, useMemo, useState } from 'react';
 import {
   X, Cpu, MemoryStick, Thermometer, Timer, Activity, Wifi, AlertTriangle, CheckCircle2, ExternalLink,
-  Terminal, ScanLine, Loader2, Server, Database, Clock, Info, Network, Link2, Search, ArrowDown, ArrowUp, ChevronRight
+  Terminal, ScanLine, Loader2, Server, Database, Clock, Info, Network, Link2, Search, ArrowDown, ArrowUp, ChevronRight, FileCode2, Play
 } from 'lucide-react';
 import { apiFetch } from '../../api/client';
 import { ifKey } from '../../utils/ifname';
@@ -172,6 +172,65 @@ function PingHistory({ nodeId, width }) {
   );
 }
 
+// 9.7.0: configuration backups of this device (times and counts for everyone; history and backup for admins)
+function ConfigSummary({ nodeId, isAdmin }) {
+  const [s, setS] = useState(null);
+  const [err, setErr] = useState('');
+  const [waiting, setWaiting] = useState(false);
+  const load = useCallback(() => getJson(`/configs/node/${encodeURIComponent(nodeId)}/summary`).then((d) => { setS(d); setErr(''); return d; }).catch((e) => { setErr(e.message); return null; }), [nodeId]);
+  useEffect(() => { setS(null); load(); }, [load]);
+  useEffect(() => {
+    let timer = null, tries = 0, before = null;
+    const onQueued = (e) => {
+      if (e.detail?.nodeId !== nodeId) return;
+      before = s?.lastOkAt || null;
+      setWaiting(true);
+      tries = 0;
+      clearInterval(timer);
+      timer = setInterval(async () => {
+        tries++;
+        const d = await load();
+        if ((d && (d.lastOkAt !== before || d.lastError)) || tries > 60) { clearInterval(timer); setWaiting(false); }
+      }, 3000);
+    };
+    window.addEventListener('topoforge:config-backup-queued', onQueued);
+    return () => { window.removeEventListener('topoforge:config-backup-queued', onQueued); clearInterval(timer); };
+  }, [nodeId, load, s?.lastOkAt]);
+  if (err) return <div className="text-neutral-500">{err}</div>;
+  if (!s) return <Loader2 className="w-4 h-4 animate-spin text-neutral-500" />;
+  if (!s.target) return <div className="text-neutral-500" data-testid="panel-config-none">Not in Device Discovery: no configuration backups.</div>;
+  return (
+    <div className="space-y-1.5" data-testid="panel-config">
+      {s.versions ? (
+        <>
+          <div className="flex justify-between"><span className="text-neutral-400">Last change</span>
+            <span className="text-neutral-200" data-testid="panel-config-changed" title={s.lastChangedAt ? new Date(s.lastChangedAt).toLocaleString() : ''}>
+              {s.lastChangedAt ? ago(s.lastChangedAt) : 'none seen yet'}
+              {s.lastChange && <span className="ml-1.5 font-mono"><span className="text-emerald-400">+{s.lastChange.added}</span> <span className="text-red-400">−{s.lastChange.removed}</span></span>}
+            </span>
+          </div>
+          <div className="flex justify-between"><span className="text-neutral-400">Last backup</span><span className="text-neutral-300">{ago(s.lastOkAt || s.lastSeenAt)} · {s.versions} version{s.versions === 1 ? '' : 's'}</span></div>
+        </>
+      ) : (
+        <div className="text-neutral-500">{s.target.canBackUp ? 'Not backed up yet.' : `Cannot back up: ${s.target.reason}.`}</div>
+      )}
+      {s.lastError && <div className="text-red-300 flex gap-1.5"><AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" />{s.lastError}</div>}
+      {isAdmin && (
+        <div className="flex gap-1.5 pt-1">
+          <button type="button" disabled={!s.target.canBackUp || waiting} onClick={() => window.dispatchEvent(new CustomEvent('topoforge:backup-config', { detail: { nodeId } }))} className="flex items-center gap-1 px-2 py-1 rounded-lg bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700 disabled:opacity-40" data-testid="panel-config-backup">
+            {waiting ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}Back up now
+          </button>
+          {s.versions > 0 && (
+            <button type="button" onClick={() => window.dispatchEvent(new CustomEvent('topoforge:open-configs', { detail: { targetId: s.target.id } }))} className="flex items-center gap-1 px-2 py-1 rounded-lg bg-neutral-800 border border-neutral-700 text-violet-200 hover:bg-neutral-700" data-testid="panel-config-history">
+              <FileCode2 className="w-3 h-3" />History &amp; diff
+            </button>
+          )}
+        </div>
+      )}
+    </div>
+  );
+}
+
 function Section({ title, icon: Icon, right, children, testid }) {
   return (
     <section className="px-4 py-3 border-t border-neutral-800" data-testid={testid}>
@@ -624,6 +683,13 @@ export default function DevicePanel({ node, nodes = [], isAdmin, onClose, onOpen
           </Section>
         )}
 
+        {/* 9.7.0 configuration */}
+        {id && node?.type !== 'remote_peer' && node?.type !== 'cloud' && (
+          <Section title="Configuration" icon={FileCode2} testid="panel-config-section">
+            <ConfigSummary nodeId={id} isAdmin={isAdmin} />
+          </Section>
+        )}
+
         {/* problems */}
         {z && (
           <Section title="Problems" icon={AlertTriangle} testid="panel-problems" right={z.links?.problems && <a href={z.links.problems} target="_blank" rel="noreferrer" className="text-[10px] text-sky-300 hover:underline">in Zabbix</a>}>
diff --git a/frontend/src/components/modals/AlertsTab.jsx b/frontend/src/components/modals/AlertsTab.jsx
index 55b6393..52b5b6c 100644
--- a/frontend/src/components/modals/AlertsTab.jsx
+++ b/frontend/src/components/modals/AlertsTab.jsx
@@ -23,8 +23,8 @@ const SEV = {
   info: { Icon: Info, cls: 'text-sky-300', row: 'border-l-sky-400' }
 };
 // where to go to act on an alert
-const TAB = { read_failed: 'targets', stale: 'targets', schedule: 'schedules', review: 'changes', new_devices: 'newdevices' };
-const KIND = { read_failed: 'Read failed', stale: 'Stale', schedule: 'Schedule', review: 'To review', new_devices: 'New devices' };
+const TAB = { read_failed: 'targets', stale: 'targets', schedule: 'schedules', review: 'changes', new_devices: 'newdevices', config_changed: 'configs', config_failed: 'configs' };
+const KIND = { read_failed: 'Read failed', stale: 'Stale', schedule: 'Schedule', review: 'To review', new_devices: 'New devices', config_changed: 'Config changed', config_failed: 'Config backup' };
 const when = (ts) => (ts ? new Date(ts).toLocaleString() : '-');
 
 export default function AlertsTab({ onToast, onGo }) {
@@ -103,7 +103,7 @@ export default function AlertsTab({ onToast, onGo }) {
                 </div>
                 <div className="flex gap-1.5 shrink-0">
                   {TAB[a.kind] && onGo && (
-                    <button type="button" className={btnGrey} onClick={() => onGo(TAB[a.kind])}>Open</button>
+                    <button type="button" className={btnGrey} onClick={() => (a.kind.startsWith('config_') && a.targetId ? window.dispatchEvent(new CustomEvent('topoforge:open-configs', { detail: { targetId: a.targetId } })) : onGo(TAB[a.kind]))}>Open</button>
                   )}
                   {a.status === 'open' && (
                     <button type="button" className={btnGrey} disabled={busy} onClick={() => act(() => api(`/alerts/${a.id}/ack`, { method: 'POST' }))} data-testid="alert-ack">
diff --git a/frontend/src/components/modals/ConfigsTab.jsx b/frontend/src/components/modals/ConfigsTab.jsx
new file mode 100644
index 0000000..8b5f6d9
--- /dev/null
+++ b/frontend/src/components/modals/ConfigsTab.jsx
@@ -0,0 +1,385 @@
+import React, { useCallback, useEffect, useMemo, useState } from 'react';
+import { FileCode2, Loader2, Download, Search, CheckCircle2, AlertTriangle, Play, Columns2, Rows3, Eye, GitCompareArrows, Lock } from 'lucide-react';
+import { apiFetch } from '../../api/client';
+
+// Phase 13 (9.7.0): configuration archive - versions per device, diff, download
+
+const inputCls = 'px-2.5 py-1.5 rounded-lg bg-[#1b1b1e] border border-neutral-700 text-xs text-neutral-100 focus:outline-none focus:border-violet-500';
+const btn = 'flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-40';
+const btnGrey = `${btn} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`;
+const btnViolet = `${btn} bg-violet-600 hover:bg-violet-500 text-white`;
+
+async function api(path, options = {}) {
+  const resp = await apiFetch(`/configs${path}`, { ...options, body: options.body ? JSON.stringify(options.body) : undefined });
+  const data = await resp.json().catch(() => ({}));
+  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
+  return data;
+}
+
+const timeAgo = (ts) => {
+  if (!ts) return '-';
+  const s = Math.max(0, (Date.now() - ts) / 1000);
+  if (s < 60) return 'just now';
+  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
+  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
+  const d = Math.floor(s / 86400);
+  return d === 1 ? 'yesterday' : `${d} days ago`;
+};
+const when = (ts) => (ts ? new Date(ts).toLocaleString([], { hour12: false }) : '-');
+const size = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : b >= 1024 ? `${Math.round(b / 1024)} KB` : `${b} B`);
+const busy = (s) => s === 'queued' || s === 'running';
+
+function ChangeBadge({ added, removed }) {
+  if (added === null || added === undefined) return <span className="text-neutral-500">first</span>;
+  return (
+    <span className="font-mono">
+      <span className="text-emerald-400">+{added}</span> <span className="text-red-400">−{removed}</span>
+    </span>
+  );
+}
+
+// ------------------------------------------------------------------ diff views
+function UnifiedDiff({ d }) {
+  return (
+    <div className="font-mono text-[11px] leading-[1.45]" data-testid="config-diff-unified">
+      {d.hunks.map((h, i) => (
+        <div key={i} className="mb-2 border border-neutral-800 rounded-lg overflow-hidden">
+          <div className="px-2 py-0.5 bg-[#1b1b1e] text-sky-300/80">@@ −{h.aStart},{h.aLen} +{h.bStart},{h.bLen} @@</div>
+          {h.lines.map((l, k) => (
+            <div key={k} className={`flex ${l.t === '+' ? 'bg-emerald-500/10 text-emerald-200' : l.t === '-' ? 'bg-red-500/10 text-red-200' : 'text-neutral-400'}`}>
+              <span className="w-10 shrink-0 text-right pr-1.5 text-neutral-600 select-none">{l.a ?? ''}</span>
+              <span className="w-10 shrink-0 text-right pr-1.5 text-neutral-600 select-none">{l.b ?? ''}</span>
+              <span className="w-4 shrink-0 select-none">{l.t === ' ' ? '' : l.t === '-' ? '−' : '+'}</span>
+              <span className="whitespace-pre-wrap break-all">{l.text}</span>
+            </div>
+          ))}
+        </div>
+      ))}
+    </div>
+  );
+}
+
+/** pair the removed and added lines of each block so a changed line sits next to its new form */
+function sideRows(h) {
+  const rows = [];
+  let del = [], add = [];
+  const flush = () => {
+    const n = Math.max(del.length, add.length);
+    for (let i = 0; i < n; i++) rows.push({ left: del[i] || null, right: add[i] || null });
+    del = []; add = [];
+  };
+  for (const l of h.lines) {
+    if (l.t === '-') del.push(l);
+    else if (l.t === '+') add.push(l);
+    else { flush(); rows.push({ left: l, right: l }); }
+  }
+  flush();
+  return rows;
+}
+
+function SideDiff({ d }) {
+  const cell = (l, side) => {
+    if (!l) return <div className="flex-1 min-w-0 bg-neutral-900/60" />;
+    const cls = l.t === ' ' ? 'text-neutral-400' : side === 'l' ? 'bg-red-500/10 text-red-200' : 'bg-emerald-500/10 text-emerald-200';
+    return (
+      <div className={`flex-1 min-w-0 flex ${cls}`}>
+        <span className="w-10 shrink-0 text-right pr-1.5 text-neutral-600 select-none">{side === 'l' ? l.a : l.b}</span>
+        <span className="whitespace-pre-wrap break-all">{l.text}</span>
+      </div>
+    );
+  };
+  return (
+    <div className="font-mono text-[11px] leading-[1.45]" data-testid="config-diff-side">
+      {d.hunks.map((h, i) => (
+        <div key={i} className="mb-2 border border-neutral-800 rounded-lg overflow-hidden">
+          <div className="px-2 py-0.5 bg-[#1b1b1e] text-sky-300/80">@@ −{h.aStart},{h.aLen} +{h.bStart},{h.bLen} @@</div>
+          {sideRows(h).map((r, k) => (
+            <div key={k} className="flex divide-x divide-neutral-800">{cell(r.left, 'l')}{cell(r.right, 'r')}</div>
+          ))}
+        </div>
+      ))}
+    </div>
+  );
+}
+
+// ------------------------------------------------------------------ one device
+function DeviceConfigs({ target, onToast, onBackup, refreshKey }) {
+  const [data, setData] = useState(null);
+  const [a, setA] = useState(null); // older
+  const [b, setB] = useState(null); // newer
+  const [mode, setMode] = useState('diff'); // diff | view
+  const [layout, setLayout] = useState('unified');
+  const [diff, setDiff] = useState(null);
+  const [view, setView] = useState(null);
+  const [loading, setLoading] = useState(false);
+
+  const load = useCallback(async () => {
+    try {
+      const d = await api(`/targets/${target.targetId}/snapshots`);
+      setData(d);
+      const s = d.snapshots;
+      setB((cur) => (cur && s.some((x) => x.id === cur) ? cur : s[0]?.id || null));
+      setA((cur) => (cur && s.some((x) => x.id === cur) ? cur : s[1]?.id || null));
+    } catch (err) {
+      onToast?.(err.message, 'error');
+    }
+  }, [target.targetId, onToast]);
+  useEffect(() => { setA(null); setB(null); setDiff(null); setView(null); load(); }, [target.targetId]); // eslint-disable-line react-hooks/exhaustive-deps
+  useEffect(() => { if (refreshKey) load(); }, [refreshKey]); // eslint-disable-line react-hooks/exhaustive-deps
+
+  useEffect(() => {
+    let live = true;
+    const run = async () => {
+      setLoading(true);
+      try {
+        if (mode === 'diff' && a && b) {
+          const d = await api(`/diff?a=${a}&b=${b}`);
+          if (live) setDiff(d);
+        } else if (mode === 'view' && b) {
+          const v = await api(`/snapshots/${b}`);
+          if (live) setView(v);
+        }
+      } catch (err) {
+        if (live) onToast?.(err.message, 'error');
+      } finally {
+        if (live) setLoading(false);
+      }
+    };
+    run();
+    return () => { live = false; };
+  }, [mode, a, b]); // eslint-disable-line react-hooks/exhaustive-deps
+
+  const download = async (id) => {
+    try {
+      const resp = await apiFetch(`/configs/snapshots/${id}/download`);
+      if (!resp.ok) throw new Error((await resp.json().catch(() => ({}))).error || `HTTP ${resp.status}`);
+      const name = (resp.headers.get('content-disposition') || '').match(/filename="([^"]+)"/)?.[1] || 'config.txt';
+      const url = URL.createObjectURL(await resp.blob());
+      const link = document.createElement('a');
+      link.href = url;
+      link.download = name;
+      link.click();
+      setTimeout(() => URL.revokeObjectURL(url), 2000);
+      onToast?.(`Downloaded ${name} (full text, recorded in the audit log)`);
+    } catch (err) {
+      onToast?.(err.message, 'error');
+    }
+  };
+
+  const snaps = data?.snapshots || [];
+  const pick = (id) => {
+    // a click chooses the newer side; shift-click (or a click on an older one with B set) the older side
+    const idx = snaps.findIndex((s) => s.id === id);
+    const bi = snaps.findIndex((s) => s.id === b);
+    if (mode === 'view' || bi < 0 || idx <= bi) { setB(id); if (snaps[idx + 1] && (!a || snaps.findIndex((s) => s.id === a) <= idx)) setA(snaps[idx + 1].id); }
+    else setA(id);
+  };
+
+  return (
+    <div className="flex flex-col min-h-0 h-full" data-testid="config-device">
+      <div className="flex items-center gap-2 mb-2">
+        <div className="min-w-0 flex-1">
+          <div className="text-sm text-white font-medium truncate">{target.name}</div>
+          <div className="text-[11px] text-neutral-500 font-mono">{target.mgmtIp}{target.siteName ? ` · ${target.siteName}` : ''}</div>
+        </div>
+        <button type="button" className={btnGrey} disabled={!target.canBackUp || busy(target.jobStatus)} onClick={() => onBackup([target.targetId])} title={target.canBackUp ? 'Back up this device now' : target.reason} data-testid="config-backup-one">
+          {busy(target.jobStatus) ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}Back up now
+        </button>
+      </div>
+      {target.lastError && <div className="mb-2 text-[11px] text-red-300 flex gap-1.5"><AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" />Last backup failed: {target.lastError}</div>}
+      {!data && <Loader2 className="w-4 h-4 animate-spin text-neutral-500" />}
+      {data && !snaps.length && <div className="text-xs text-neutral-500 py-6 text-center">No configuration backed up yet.</div>}
+      {snaps.length > 0 && (
+        <>
+          <div className="rounded-lg border border-neutral-800 max-h-44 overflow-y-auto mb-2" data-testid="config-versions">
+            <table className="w-full text-[11px]">
+              <thead className="text-neutral-500 sticky top-0 bg-[#1e1e22]">
+                <tr><th className="text-left px-2 py-1 font-normal w-8">{mode === 'diff' ? 'A/B' : ''}</th><th className="text-left py-1 font-normal">Version</th><th className="text-left py-1 font-normal">Change</th><th className="text-left py-1 font-normal">Size</th><th className="text-left py-1 font-normal">Seen</th><th /></tr>
+              </thead>
+              <tbody>
+                {snaps.map((s, i) => {
+                  const isA = s.id === a, isB = s.id === b;
+                  return (
+                    <tr key={s.id} onClick={(e) => (e.shiftKey && mode === 'diff' ? setA(s.id) : pick(s.id))} className={`cursor-pointer border-t border-neutral-800/70 ${isB ? 'bg-violet-500/15' : isA && mode === 'diff' ? 'bg-sky-500/10' : 'hover:bg-neutral-800/50'}`} data-testid="config-version">
+                      <td className="px-2 py-1 font-mono text-[10px]">{mode === 'diff' ? (isB ? <span className="text-violet-300">B</span> : isA ? <span className="text-sky-300">A</span> : '') : (isB ? <Eye className="w-3 h-3 text-violet-300" /> : '')}</td>
+                      <td className="py-1 text-neutral-200 whitespace-nowrap" title={`first seen ${when(s.collectedAt)} · last seen ${when(s.lastSeenAt)}`}>{when(s.collectedAt)}{i === 0 && <span className="ml-1.5 text-[10px] text-emerald-400">latest</span>}</td>
+                      <td className="py-1"><ChangeBadge added={s.added} removed={s.removed} /></td>
+                      <td className="py-1 text-neutral-400">{size(s.size)} · {s.lines} lines</td>
+                      <td className="py-1 text-neutral-500" title={`last seen ${when(s.lastSeenAt)}`}>{s.reads}×</td>
+                      <td className="py-1 pr-2 text-right">
+                        <button type="button" onClick={(e) => { e.stopPropagation(); download(s.id); }} className="p-1 text-neutral-400 hover:text-white" title="Download the full text (secrets included; recorded in the audit log)" data-testid="config-download"><Download className="w-3 h-3" /></button>
+                      </td>
+                    </tr>
+                  );
+                })}
+              </tbody>
+            </table>
+          </div>
+          <div className="flex items-center gap-2 mb-2">
+            <div className="flex rounded-lg border border-neutral-700 overflow-hidden">
+              <button type="button" onClick={() => setMode('diff')} disabled={snaps.length < 2} className={`px-2.5 py-1 text-[11px] flex items-center gap-1 disabled:opacity-40 ${mode === 'diff' ? 'bg-violet-600 text-white' : 'text-neutral-400 hover:text-white'}`} data-testid="config-mode-diff"><GitCompareArrows className="w-3 h-3" />Compare</button>
+              <button type="button" onClick={() => setMode('view')} className={`px-2.5 py-1 text-[11px] flex items-center gap-1 ${mode === 'view' ? 'bg-violet-600 text-white' : 'text-neutral-400 hover:text-white'}`} data-testid="config-mode-view"><Eye className="w-3 h-3" />View</button>
+            </div>
+            {mode === 'diff' && (
+              <div className="flex rounded-lg border border-neutral-700 overflow-hidden">
+                <button type="button" onClick={() => setLayout('unified')} className={`px-2 py-1 ${layout === 'unified' ? 'bg-neutral-700 text-white' : 'text-neutral-400'}`} title="One column"><Rows3 className="w-3 h-3" /></button>
+                <button type="button" onClick={() => setLayout('side')} className={`px-2 py-1 ${layout === 'side' ? 'bg-neutral-700 text-white' : 'text-neutral-400'}`} title="Side by side" data-testid="config-layout-side"><Columns2 className="w-3 h-3" /></button>
+              </div>
+            )}
+            <span className="flex-1 text-[10px] text-neutral-500">
+              {mode === 'diff' ? 'Click a version for B (newer); shift-click for A (older)' : 'Click a version to view it'}
+            </span>
+            {loading && <Loader2 className="w-3.5 h-3.5 animate-spin text-neutral-500" />}
+            <span className="flex items-center gap-1 text-[10px] text-neutral-500" title="Passwords, keys and communities are shown as •••. The download has the full text."><Lock className="w-3 h-3" />secrets hidden</span>
+          </div>
+          <div className="flex-1 min-h-0 overflow-auto rounded-lg border border-neutral-800 bg-[#19191c] p-2">
+            {mode === 'diff' && snaps.length < 2 && <div className="text-xs text-neutral-500 py-4 text-center">Only one version so far: nothing to compare.</div>}
+            {mode === 'diff' && diff && a && b && (
+              <>
+                <div className="text-[11px] text-neutral-400 mb-2" data-testid="config-diff-summary">
+                  A {when(diff.from.collectedAt)} → B {when(diff.to.collectedAt)} · <span className="text-emerald-400">+{diff.added}</span> <span className="text-red-400">−{diff.removed}</span>
+                  {diff.truncated && <span className="text-amber-300"> · long diff, first 5000 lines shown</span>}
+                </div>
+                {!diff.hunks.length ? <div className="text-xs text-neutral-500 py-4 text-center">No differences (only hidden secrets or timestamps changed).</div> : layout === 'side' ? <SideDiff d={diff} /> : <UnifiedDiff d={diff} />}
+              </>
+            )}
+            {mode === 'view' && view && (
+              <pre className="font-mono text-[11px] leading-[1.45] text-neutral-300 whitespace-pre-wrap break-all" data-testid="config-view">
+                {view.text.split('\n').map((line, i) => (
+                  <div key={i} className="flex"><span className="w-10 shrink-0 text-right pr-2 text-neutral-600 select-none">{i + 1}</span><span>{line}</span></div>
+                ))}
+              </pre>
+            )}
+          </div>
+        </>
+      )}
+    </div>
+  );
+}
+
+// ------------------------------------------------------------------ the tab
+export default function ConfigsTab({ activeSite, status, onToast, focusTargetId }) {
+  const [scope, setScope] = useState(activeSite && activeSite.kind !== 'custom' ? 'site' : 'all');
+  const [targets, setTargets] = useState(null);
+  const [q, setQ] = useState('');
+  const [sel, setSel] = useState(focusTargetId || null);
+  const [checked, setChecked] = useState(new Set());
+  const [refreshKey, setRefreshKey] = useState(0);
+
+  const load = useCallback(async () => {
+    try {
+      const d = await api(`/targets${scope === 'site' && activeSite ? `?siteId=${encodeURIComponent(activeSite.id)}` : ''}`);
+      setTargets((prev) => {
+        // a backup just finished for the open device: reload its versions
+        const before = new Map((prev || []).map((t) => [t.targetId, t]));
+        if (d.targets.some((t) => t.targetId === sel && busy(before.get(t.targetId)?.jobStatus) && !busy(t.jobStatus))) setRefreshKey((k) => k + 1);
+        return d.targets;
+      });
+    } catch (err) {
+      onToast?.(err.message, 'error');
+    }
+  }, [scope, activeSite, onToast, sel]);
+  useEffect(() => { load(); }, [scope, activeSite?.id]); // eslint-disable-line react-hooks/exhaustive-deps
+  useEffect(() => { if (focusTargetId) { setSel(focusTargetId); setScope('all'); } }, [focusTargetId]);
+  const anyBusy = (targets || []).some((t) => busy(t.jobStatus));
+  useEffect(() => {
+    if (!anyBusy) return undefined;
+    const id = setInterval(load, 2000);
+    return () => clearInterval(id);
+  }, [anyBusy, load]);
+
+  const shown = useMemo(() => {
+    const s = q.trim().toLowerCase();
+    return (targets || []).filter((t) => !s || t.name.toLowerCase().includes(s) || t.mgmtIp.includes(s));
+  }, [targets, q]);
+  const selected = (targets || []).find((t) => t.targetId === sel) || null;
+
+  const backup = async (body, label) => {
+    try {
+      const r = await api('/backup', { method: 'POST', body });
+      const skip = r.skipped?.length ? ` · ${r.skipped.length} skipped (${r.skipped.slice(0, 2).map((x) => `${x.name}: ${x.reason}`).join('; ')}${r.skipped.length > 2 ? '…' : ''})` : '';
+      onToast?.(`${r.queued} backup(s) queued${label ? ` for ${label}` : ''}${skip}`);
+      setChecked(new Set());
+      load();
+    } catch (err) {
+      onToast?.(err.message, 'error');
+    }
+  };
+
+  const toggle = (id) => setChecked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
+  const canSite = scope === 'site' && activeSite && activeSite.kind !== 'custom';
+
+  return (
+    <div className="text-xs" data-testid="configs-tab">
+      {status && status.configSupported === false && (
+        <div className="mb-3 px-3 py-2 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-200 flex gap-2">
+          <AlertTriangle className="w-4 h-4 shrink-0" />No collector 0.6.0 or newer is online: configuration backups wait until it is (update and restart topoforge-collector).
+        </div>
+      )}
+      <div className="flex flex-wrap items-center gap-2 mb-3">
+        <div className="flex rounded-lg border border-neutral-700 overflow-hidden">
+          <button type="button" disabled={!activeSite || activeSite.kind === 'custom'} onClick={() => setScope('site')} className={`px-2.5 py-1.5 disabled:opacity-40 ${scope === 'site' ? 'bg-violet-600 text-white' : 'text-neutral-400 hover:text-white'}`}>{activeSite && activeSite.kind !== 'custom' ? activeSite.name : 'This site'}</button>
+          <button type="button" onClick={() => setScope('all')} className={`px-2.5 py-1.5 ${scope === 'all' ? 'bg-violet-600 text-white' : 'text-neutral-400 hover:text-white'}`}>All sites</button>
+        </div>
+        <div className="relative">
+          <Search className="w-3.5 h-3.5 text-neutral-500 absolute left-2 top-1/2 -translate-y-1/2" />
+          <input className={`${inputCls} pl-7 w-52`} placeholder="Device or IP" value={q} onChange={(e) => setQ(e.target.value)} data-testid="configs-search" />
+        </div>
+        <div className="flex-1" />
+        {checked.size > 0 && <button type="button" className={btnViolet} onClick={() => backup({ targetIds: [...checked] }, `${checked.size} device(s)`)} data-testid="configs-backup-selected"><Play className="w-3.5 h-3.5" />Back up {checked.size} selected</button>}
+        {canSite && <button type="button" className={btnGrey} onClick={() => backup({ siteId: activeSite.id }, activeSite.name)} data-testid="configs-backup-site"><Play className="w-3.5 h-3.5" />Back up {activeSite.name}</button>}
+      </div>
+
+      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] gap-4 min-h-[420px]">
+        <div className="rounded-xl border border-neutral-800 overflow-hidden self-start">
+          {!targets && <div className="p-4"><Loader2 className="w-4 h-4 animate-spin text-neutral-500" /></div>}
+          {targets && !shown.length && <div className="p-6 text-center text-neutral-500">{targets.length ? 'No device matches.' : 'No targets here yet (Targets tab).'}</div>}
+          {shown.length > 0 && (
+            <div className="max-h-[60vh] overflow-y-auto">
+              <table className="w-full" data-testid="configs-devices">
+                <thead className="text-neutral-500 sticky top-0 bg-[#1e1e22]">
+                  <tr>
+                    <th className="w-7 px-2 py-1.5"><input type="checkbox" checked={shown.filter((t) => t.canBackUp).every((t) => checked.has(t.targetId)) && shown.some((t) => t.canBackUp)} onChange={(e) => setChecked(e.target.checked ? new Set(shown.filter((t) => t.canBackUp).map((t) => t.targetId)) : new Set())} /></th>
+                    <th className="text-left py-1.5 font-normal">Device</th>
+                    <th className="text-left py-1.5 font-normal">Versions</th>
+                    <th className="text-left py-1.5 font-normal">Last change</th>
+                    <th className="text-left py-1.5 pr-2 font-normal">Last backup</th>
+                  </tr>
+                </thead>
+                <tbody>
+                  {shown.map((t) => (
+                    <tr key={t.targetId} onClick={() => setSel(t.targetId)} className={`cursor-pointer border-t border-neutral-800/70 ${sel === t.targetId ? 'bg-violet-500/15' : 'hover:bg-neutral-800/40'}`} data-testid="configs-device">
+                      <td className="px-2 py-1.5" onClick={(e) => e.stopPropagation()}><input type="checkbox" disabled={!t.canBackUp} checked={checked.has(t.targetId)} onChange={() => toggle(t.targetId)} title={t.reason || ''} /></td>
+                      <td className="py-1.5 min-w-0">
+                        <div className="text-neutral-100 truncate max-w-[180px]">{t.name}</div>
+                        <div className="text-[10px] text-neutral-500 font-mono">{t.mgmtIp}</div>
+                      </td>
+                      <td className="py-1.5 text-neutral-300">{t.versions || (t.canBackUp ? '0' : <span className="text-neutral-600" title={t.reason}>n/a</span>)}</td>
+                      <td className="py-1.5 text-neutral-300" title={when(t.lastChangedAt)}>{t.lastChangedAt ? timeAgo(t.lastChangedAt) : '-'}</td>
+                      <td className="py-1.5 pr-2 whitespace-nowrap">
+                        {busy(t.jobStatus) ? <span className="flex items-center gap-1 text-violet-300"><Loader2 className="w-3 h-3 animate-spin" />{t.jobStatus}</span>
+                          : t.lastError ? <span className="flex items-center gap-1 text-red-300" title={t.lastError}><AlertTriangle className="w-3 h-3" />failed</span>
+                          : t.lastOkAt ? <span className="flex items-center gap-1 text-neutral-300" title={when(t.lastOkAt)}><CheckCircle2 className="w-3 h-3 text-emerald-400" />{timeAgo(t.lastOkAt)}</span>
+                          : <span className="text-neutral-600">{t.canBackUp ? 'never' : t.reason.split(' (')[0]}</span>}
+                      </td>
+                    </tr>
+                  ))}
+                </tbody>
+              </table>
+            </div>
+          )}
+        </div>
+        <div className="rounded-xl border border-neutral-800 bg-[#1e1e22] p-3 min-h-[420px] max-h-[70vh] flex flex-col">
+          {selected ? (
+            <DeviceConfigs target={selected} onToast={onToast} refreshKey={refreshKey} onBackup={(ids) => backup({ targetIds: ids }, selected.name)} />
+          ) : (
+            <div className="flex-1 flex flex-col items-center justify-center text-neutral-500 gap-2">
+              <FileCode2 className="w-8 h-8 text-neutral-700" />
+              Choose a device to see its configuration versions.
+            </div>
+          )}
+        </div>
+      </div>
+    </div>
+  );
+}
diff --git a/frontend/src/components/modals/DiscoveryModal.jsx b/frontend/src/components/modals/DiscoveryModal.jsx
index fcc625f..2a0a84a 100644
--- a/frontend/src/components/modals/DiscoveryModal.jsx
+++ b/frontend/src/components/modals/DiscoveryModal.jsx
@@ -24,7 +24,8 @@ import {
   ChevronDown,
   ChevronRight,
   CalendarClock,
-  Bell
+  Bell,
+  FileCode2
 } from 'lucide-react';
 import { apiFetch } from '../../api/client';
 import InventoryTab from './InventoryTab';
@@ -32,6 +33,7 @@ import ChangesTab from './ChangesTab';
 import NewDevicesTab from './NewDevicesTab';
 import SchedulesTab from './SchedulesTab';
 import AlertsTab from './AlertsTab';
+import ConfigsTab from './ConfigsTab';
 
 const KIND_LABELS = { ssh: 'SSH', snmp_v2c: 'SNMP v2c', snmp_v3: 'SNMP v3', api_token: 'API token' };
 const DRIVER_LABELS = {
@@ -735,7 +737,7 @@ function TargetsTab({ targets, credentials, activeSite, reload, onToast }) {
 }
 
 // ------------------------------------------------------------------ modal
-export default function DiscoveryModal({ isOpen, onClose, activeSite, onToast, initialTab, initialTabKey }) {
+export default function DiscoveryModal({ isOpen, onClose, activeSite, onToast, initialTab, initialTabKey, initialFocus }) {
   const [tab, setTab] = useState('targets');
   // opened from the activity bar: go to that tab
   useEffect(() => {
@@ -809,6 +811,7 @@ export default function DiscoveryModal({ isOpen, onClose, activeSite, onToast, i
             ['inventory', 'Inventory', ClipboardList],
             ['changes', 'Changes', GitPullRequestArrow],
             ['newdevices', 'New devices', PackagePlus],
+            ['configs', 'Configs', FileCode2],
             ['schedules', 'Schedules', CalendarClock],
             ['alerts', `Alerts${alertSum?.open ? ` (${alertSum.open})` : ''}`, Bell]
           ].map(([key, label, Icon]) => (
@@ -842,6 +845,7 @@ export default function DiscoveryModal({ isOpen, onClose, activeSite, onToast, i
             />
           )}
           {tab === 'changes' && <ChangesTab onToast={onToast} focusId={focusChangeset} />}
+          {tab === 'configs' && <ConfigsTab activeSite={activeSite} status={status} onToast={onToast} focusTargetId={initialTab === 'configs' ? initialFocus : null} />}
           {tab === 'schedules' && <SchedulesTab onToast={onToast} />}
           {tab === 'alerts' && <AlertsTab onToast={onToast} onGo={setTab} />}
           {tab === 'newdevices' && (
diff --git a/frontend/src/components/modals/SchedulesTab.jsx b/frontend/src/components/modals/SchedulesTab.jsx
index 7b3b81e..8c18087 100644
--- a/frontend/src/components/modals/SchedulesTab.jsx
+++ b/frontend/src/components/modals/SchedulesTab.jsx
@@ -74,16 +74,16 @@ function Row({ s, onSaved, onToast }) {
   const [open, setOpen] = useState(false);
   const [hist, setHist] = useState(null);
   // the list refreshes every few seconds: only take over saved values when they really changed
-  const saved = JSON.stringify([s.enabled, s.mode, s.time, s.weekdays, s.intervalHours, s.writeAuto]);
+  const saved = JSON.stringify([s.enabled, s.mode, s.time, s.weekdays, s.intervalHours, s.writeAuto, s.backupConfigs]);
   useEffect(() => setD(s), [saved]); // eslint-disable-line react-hooks/exhaustive-deps
-  const dirty = ['enabled', 'mode', 'time', 'intervalHours', 'writeAuto'].some((k) => d[k] !== s[k]) || JSON.stringify(d.weekdays) !== JSON.stringify(s.weekdays);
+  const dirty = ['enabled', 'mode', 'time', 'intervalHours', 'writeAuto', 'backupConfigs'].some((k) => d[k] !== s[k]) || JSON.stringify(d.weekdays) !== JSON.stringify(s.weekdays);
   const running = s.last && ACTIVE.includes(s.last.status);
 
   const save = async (patch = {}) => {
     setBusy(true);
     try {
       const body = { ...d, ...patch };
-      await api(`/schedules/${s.siteId}`, { method: 'PUT', body: { enabled: body.enabled, mode: body.mode, time: body.time, weekdays: body.weekdays, intervalHours: Number(body.intervalHours), writeAuto: body.writeAuto } });
+      await api(`/schedules/${s.siteId}`, { method: 'PUT', body: { enabled: body.enabled, mode: body.mode, time: body.time, weekdays: body.weekdays, intervalHours: Number(body.intervalHours), writeAuto: body.writeAuto, backupConfigs: Boolean(body.backupConfigs) } });
       onToast?.(`Schedule of ${s.siteName} saved`);
       onSaved();
     } catch (err) {
@@ -169,6 +169,10 @@ function Row({ s, onSaved, onToast }) {
             <input type="checkbox" checked={d.writeAuto} disabled={busy} onChange={(e) => setD({ ...d, writeAuto: e.target.checked })} data-testid="schedule-write" />
             Write automatic changes
           </label>
+          <label className="flex items-center gap-1.5 text-neutral-300 mt-1" title="Also back up each device's configuration (needs its SSH or API credential). A new version is kept only when the configuration changed.">
+            <input type="checkbox" checked={Boolean(d.backupConfigs)} disabled={busy} onChange={(e) => setD({ ...d, backupConfigs: e.target.checked })} data-testid="schedule-backup-configs" />
+            Back up configs
+          </label>
         </td>
         <td className="py-2 pr-2 text-neutral-300 whitespace-nowrap" data-testid="schedule-next">
           {s.enabled && s.nextRunAt ? (
@@ -225,7 +229,7 @@ function AutomationSettings({ onToast }) {
   const save = async () => {
     setBusy(true);
     try {
-      const c = await api('/automation', { method: 'PUT', body: { staleDays: Number(d.staleDays), alertRetentionDays: Number(d.alertRetentionDays), historyDays: Number(d.historyDays) } });
+      const c = await api('/automation', { method: 'PUT', body: { staleDays: Number(d.staleDays), alertRetentionDays: Number(d.alertRetentionDays), historyDays: Number(d.historyDays), configKeepDays: Number(d.configKeepDays), configKeepMin: Number(d.configKeepMin) } });
       setCfg(c);
       setD(c);
       onToast?.('Automation settings saved');
@@ -235,12 +239,12 @@ function AutomationSettings({ onToast }) {
       setBusy(false);
     }
   };
-  const field = (k, label, min, max, hint) => (
+  const field = (k, label, min, max, hint, unit = 'days') => (
     <label className="flex flex-col gap-1 text-neutral-300" title={hint}>
       <span>{label}</span>
       <span className="flex items-center gap-1.5">
         <input type="number" min={min} max={max} className={`${inputCls} w-20`} value={d[k]} disabled={busy} onChange={(e) => setD({ ...d, [k]: e.target.value })} data-testid={`auto-${k}`} />
-        <span className="text-neutral-500">days</span>
+        <span className="text-neutral-500">{unit}</span>
       </span>
     </label>
   );
@@ -251,6 +255,8 @@ function AutomationSettings({ onToast }) {
         {field('staleDays', 'Device is stale after', 1, 365, 'A target that has not been read successfully for this long raises an alert')}
         {field('alertRetentionDays', 'Keep resolved alerts', 7, 730, 'Resolved alerts are deleted after this long')}
         {field('historyDays', 'Keep runs and history', 7, 365, 'Inventory runs, jobs and schedule history older than this are deleted; the 30 newest runs always stay')}
+        {d.configKeepDays !== undefined && field('configKeepDays', 'Keep config versions', 7, 3650, 'Configuration versions not seen for this long are deleted')}
+        {d.configKeepMin !== undefined && field('configKeepMin', 'but always the newest', 1, 1000, 'The newest versions of each device are never deleted, however old', 'per device')}
         <button type="button" className={btnViolet} disabled={busy || !dirty} onClick={save}><Save className="w-3.5 h-3.5" />Save</button>
       </div>
     </div>
diff --git a/tests/e2e/e2e970.js b/tests/e2e/e2e970.js
new file mode 100644
index 0000000..87692e0
--- /dev/null
+++ b/tests/e2e/e2e970.js
@@ -0,0 +1,168 @@
+// @title 9.7.0: config archive - backup over SSH/API, versions only on change, secrets hidden, diff, alerts, schedule, retention
+// @needs collector
+// 9.7.0 end-to-end: the collector (0.6.0) backs up the fake devices; $TF_TMP/fakedev/<ip>.cfg changes a device's configuration.
+const fs = require('fs');
+const path = require('path');
+const { spawn } = require('child_process');
+const BASE = 'http://127.0.0.1:3998';
+const LIVE = path.join(process.env.TF_TMP, 'fakedev');
+const REC = path.join(process.env.TF_ROOT, 'collector', 'tests', 'recorded_config');
+let pass = 0, fail = 0;
+const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  PASS ${n}`); } else { fail++; console.log(`  FAIL ${n} ${JSON.stringify(x).slice(0, 700)}`); } };
+const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
+async function api(p, { method = 'GET', token, body } = {}) { const r = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); const txt = await r.text(); let d = {}; try { d = JSON.parse(txt); } catch (_) { d = { raw: txt }; } return { status: r.status, data: d, headers: r.headers }; }
+let col = null;
+function startCollector() {
+  col = spawn(process.env.TF_PY, ['-m', 'topoforge_collector', '--backend', BASE, '--workers', '4', '--poll', '0.5'], {
+    cwd: process.env.TF_ROOT + '/collector', env: { ...process.env, TOPOFORGE_CONFIG_DIR: process.env.TF_CFG },
+    stdio: ['ignore', fs.openSync(process.env.TF_TMP + '/collector970.log', 'a'), fs.openSync(process.env.TF_TMP + '/collector970.log', 'a')]
+  });
+}
+async function waitJobs(token, ids) {
+  const out = {};
+  for (let i = 0; i < 240; i++) {
+    for (const id of ids) if (!out[id] || ['queued', 'running'].includes(out[id].status)) out[id] = (await api(`/api/configs/jobs/${id}`, { token })).data;
+    if (ids.every((id) => !['queued', 'running'].includes(out[id].status))) return out;
+    await sleep(500);
+  }
+  return out;
+}
+const backup = async (token, body) => (await api('/api/configs/backup', { method: 'POST', token, body })).data;
+
+(async () => {
+  try {
+    fs.mkdirSync(LIVE, { recursive: true });
+    const token = (await api('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } })).data.token;
+    await api('/api/users', { method: 'POST', token, body: { username: 'cfgviewer', password: 'view1234', role: 'viewer' } });
+    const vtok = (await api('/api/auth/login', { method: 'POST', body: { username: 'cfgviewer', password: 'view1234' } })).data.token;
+    await api('/api/sites', { method: 'POST', token, body: { id: 'site-hq', name: 'HQ', createdAt: Date.now() } });
+    const cred = async (body) => (await api('/api/discovery/credentials', { method: 'POST', token, body })).data.id;
+    const ssh = await cred({ kind: 'ssh', name: 'lab-ssh', username: 'netops', params: { port: 2222 }, secret: { password: 'lab-pass' } });
+    const fgt = await cred({ kind: 'api_token', name: 'fgt-api', params: { port: 8443, scheme: 'http' }, secret: { token: 'fgt-lab-token' } });
+    const snmp = await cred({ kind: 'snmp_v2c', name: 'snmp', params: { port: 16161 }, secret: { community: 'public' } });
+    const T = {};
+    for (const [name, ip, driver, c] of [['ACC-FL2-01', '127.0.0.12', 'ios', ssh], ['N9K-CORE-01', '127.0.0.13', 'nxos', ssh], ['SRX-EDGE-01', '127.0.0.14', 'junos', ssh], ['FW-DC-01', '127.0.0.15', 'fortigate', fgt]]) {
+      T[name] = (await api('/api/discovery/targets', { method: 'POST', token, body: { name, mgmtIp: ip, driver, siteId: 'site-hq', credentialId: c } })).data;
+    }
+    T.SNMPONLY = (await api('/api/discovery/targets', { method: 'POST', token, body: { name: 'SNMP-ONLY', mgmtIp: '127.0.0.16', driver: 'auto', siteId: 'site-hq', snmpCredentialId: snmp } })).data;
+    // a topology node linked to the IOS switch (device panel)
+    const Database = require(process.env.TF_BACKEND + '/node_modules/better-sqlite3');
+    const db = new Database(process.env.TF_BACKEND + '/database.db');
+    db.prepare("INSERT INTO nodes (id, siteId, type, name, description, url, x, y, netboxIp) VALUES ('n-acc', 'site-hq', 'switch_l2', 'ACC-FL2-01', '', '', 0, 0, '127.0.0.12/24')").run();
+
+    // ---------------- before a collector 0.6.0
+    let r = await api('/api/configs/backup', { method: 'POST', token, body: { nodeId: 'n-acc' } });
+    ok('no collector 0.6.0 online: back up from the panel says so', r.status === 409 && /0\.6\.0/.test(r.data.error), r);
+    ok('viewers cannot use the configs API', (await api('/api/configs/targets', { token: vtok })).status === 403);
+    startCollector();
+    for (let i = 0; i < 40; i++) { if ((await api('/api/discovery/status', { token })).data.configSupported) break; await sleep(500); }
+    ok('status: configSupported with collector 0.6.0', (await api('/api/discovery/status', { token })).data.configSupported === true);
+
+    // ---------------- first backup of the site
+    let q = await backup(token, { siteId: 'site-hq' });
+    ok('site backup: 4 queued, the SNMP-only device skipped with the reason', q.queued === 4 && q.skipped.length === 1 && /SNMP/.test(q.skipped[0].reason), q);
+    const again = await backup(token, { siteId: 'site-hq' });
+    ok('asking again while queued does not queue twice', again.jobs.every((j, i) => j.id === q.jobs[i].id), again);
+    let jobs = await waitJobs(token, q.jobs.map((j) => j.id));
+    ok('all four backups done (IOS, NX-OS, Junos over SSH; FortiGate over the API)', Object.values(jobs).every((j) => j.status === 'done'), Object.values(jobs).map((j) => [j.status, j.error]));
+    let list = (await api('/api/configs/targets?siteId=site-hq', { token })).data.targets;
+    const byName = (n) => list.find((x) => x.name === n);
+    ok('device list: one version each, SNMP-only cannot back up', ['ACC-FL2-01', 'N9K-CORE-01', 'SRX-EDGE-01', 'FW-DC-01'].every((n) => byName(n).versions === 1 && byName(n).lastOkAt) && byName('SNMP-ONLY').canBackUp === false, list);
+
+    // stored encrypted
+    const enc = db.prepare('SELECT text_enc, format FROM config_snapshots').all();
+    ok('stored encrypted (no readable text in the database)', enc.length === 4 && enc.every((x) => x.text_enc.startsWith('enc:v1:') && !x.text_enc.includes('hostname')), enc.map((x) => x.text_enc.slice(0, 12)));
+    ok('formats: ios, nxos, junos-set, fortios', ['ios', 'nxos', 'junos-set', 'fortios'].every((f) => enc.some((x) => x.format === f)));
+
+    // ---------------- view: secrets hidden
+    const accSnaps = (await api(`/api/configs/targets/${T['ACC-FL2-01'].id}/snapshots`, { token })).data;
+    const v1 = (await api(`/api/configs/snapshots/${accSnaps.snapshots[0].id}`, { token })).data;
+    ok('IOS view: secrets hidden, the rest readable', !/HsrpKey2026|Publ1cR0|VpnPsk2026|hx5rVt7r|0822455D0A16/.test(v1.text) && /hostname ACC-FL2-01/.test(v1.text) && v1.maskedCount >= 10, v1.maskedCount);
+    const fwSnaps = (await api(`/api/configs/targets/${T['FW-DC-01'].id}/snapshots`, { token })).data;
+    const fw1 = (await api(`/api/configs/snapshots/${fwSnaps.snapshots[0].id}`, { token })).data;
+    ok('FortiGate view: ENC values, SNMP community and private key hidden', !/SH2nlSm9|FgtCommunity|abcdefghABCDEFGH|kQ9tYq1c/.test(fw1.text) && /LAN-to-WAN/.test(fw1.text), fw1.text.slice(0, 300));
+    // download: full text, audit log
+    const dl = await fetch(`${BASE}/api/configs/snapshots/${accSnaps.snapshots[0].id}/download`, { headers: { Authorization: `Bearer ${token}` } });
+    const dlText = await dl.text();
+    ok('download: the device\'s own text as a file', dl.status === 200 && /attachment; filename="ACC-FL2-01-\d{8}-\d{4}\.txt"/.test(dl.headers.get('content-disposition')) && dlText.includes('HsrpKey2026'), dl.headers.get('content-disposition'));
+    ok('viewers cannot download', (await fetch(`${BASE}/api/configs/snapshots/${accSnaps.snapshots[0].id}/download`, { headers: { Authorization: `Bearer ${vtok}` } })).status === 403);
+    const audit = JSON.stringify((await api('/api/audit-logs?limit=100', { token })).data);
+    ok('audit log: download and backup recorded, no secret in it', audit.includes('CONFIG_DOWNLOAD') && audit.includes('CONFIG_BACKUP') && !/HsrpKey2026|Publ1cR0/.test(audit));
+
+    // ---------------- no change: no new version (FortiGate ENC values change on every backup)
+    const ios = fs.readFileSync(path.join(REC, 'ios_running.txt'), 'utf8');
+    fs.writeFileSync(path.join(LIVE, '127.0.0.12.cfg'), ios.replace('09:12:44', '11:00:00').replace('36029056', '36029999'));
+    fs.writeFileSync(path.join(LIVE, '127.0.0.15.cfg'), fs.readFileSync(path.join(REC, 'fortios_backup.conf'), 'utf8').replace('SH2nlSm9', 'XY9qwe12').replace('1987654321012345', '1987654321099999'));
+    q = await backup(token, { targetIds: [T['ACC-FL2-01'].id, T['FW-DC-01'].id] });
+    jobs = await waitJobs(token, q.jobs.map((j) => j.id));
+    list = (await api('/api/configs/targets?siteId=site-hq', { token })).data.targets;
+    ok('unchanged configuration (only timestamps / re-encrypted secrets): still one version', byName('ACC-FL2-01') && list.find((x) => x.name === 'ACC-FL2-01').versions === 1 && list.find((x) => x.name === 'FW-DC-01').versions === 1, list.map((x) => [x.name, x.versions]));
+    const seen = (await api(`/api/configs/targets/${T['ACC-FL2-01'].id}/snapshots`, { token })).data.snapshots[0];
+    ok('the version was seen again (reads 2)', seen.reads === 2 && seen.lastSeenAt > seen.collectedAt, seen);
+    let al = (await api('/api/discovery/alerts', { token })).data;
+    ok('no change alert yet', !al.some((a) => a.kind === 'config_changed'), al.map((a) => a.key));
+
+    // ---------------- a one-line change
+    fs.writeFileSync(path.join(LIVE, '127.0.0.12.cfg'), ios.replace(' switchport access vlan 10', ' switchport access vlan 30'));
+    q = await backup(token, { nodeId: 'n-acc' });
+    jobs = await waitJobs(token, q.jobs.map((j) => j.id));
+    const snaps = (await api(`/api/configs/targets/${T['ACC-FL2-01'].id}/snapshots`, { token })).data.snapshots;
+    ok('changed: a second version with +1 −1', snaps.length === 2 && snaps[0].added === 1 && snaps[0].removed === 1, snaps);
+    const d = (await api(`/api/configs/diff?a=${snaps[1].id}&b=${snaps[0].id}`, { token })).data;
+    const changed = d.hunks.flatMap((h) => h.lines.filter((l) => l.t !== ' ').map((l) => l.t + l.text));
+    ok('diff of a one-line change shows that line', d.hunks.length === 1 && JSON.stringify(changed) === JSON.stringify(['- switchport access vlan 10', '+ switchport access vlan 30']), changed);
+    const d2 = (await api(`/api/configs/diff?a=${snaps[1].id}`, { token })).data;
+    ok('diff with only "a": against the next version', d2.to.id === snaps[0].id && d2.added === 1);
+    ok('diff of two devices refused', (await api(`/api/configs/diff?a=${snaps[0].id}&b=${fwSnaps.snapshots[0].id}`, { token })).status === 400);
+    al = (await api('/api/discovery/alerts', { token })).data;
+    const ca = al.find((a) => a.key === `config_changed:${T['ACC-FL2-01'].id}`);
+    ok('alert: configuration changed (+1 −1)', ca && ca.severity === 'info' && /\+1 −1/.test(ca.title), al.map((a) => a.title));
+    const sum = (await api('/api/configs/node/n-acc/summary', { token: vtok })).data;
+    ok('device panel summary for viewers: versions and last change, no text', sum.versions === 2 && sum.lastChangedAt && sum.lastChange.added === 1 && !JSON.stringify(sum).includes('hostname'), sum);
+
+    // ---------------- failure on a schedule raises an alert; a good backup resolves it
+    fs.writeFileSync(path.join(LIVE, '127.0.0.13.cfg'), '% Permission denied\n');
+    await api('/api/discovery/schedules/site-hq', { method: 'PUT', token, body: { enabled: false, backupConfigs: true } });
+    const sch = (await api('/api/discovery/schedules', { token })).data.schedules.find((s) => s.siteId === 'site-hq');
+    ok('schedule: "Back up configs" is saved', sch.backupConfigs === true, sch);
+    await api('/api/discovery/schedules/site-hq/run', { method: 'POST', token });
+    let nxJob = null;
+    for (let i = 0; i < 120; i++) {
+      nxJob = db.prepare("SELECT * FROM config_jobs WHERE target_id = ? AND requested_by = 'schedule' ORDER BY created_at DESC LIMIT 1").get(T['N9K-CORE-01'].id);
+      if (nxJob && !['queued', 'running'].includes(nxJob.status)) break;
+      await sleep(500);
+    }
+    ok('scheduled run queued the config backups; the refused one failed', nxJob && nxJob.status === 'failed' && /refused|almost nothing/.test(nxJob.error), nxJob);
+    al = (await api('/api/discovery/alerts', { token })).data;
+    ok('alert: configuration backup failed', al.some((a) => a.key === `config_failed:${T['N9K-CORE-01'].id}` && a.severity === 'warning'), al.map((a) => a.key));
+    fs.unlinkSync(path.join(LIVE, '127.0.0.13.cfg'));
+    q = await backup(token, { targetIds: [T['N9K-CORE-01'].id] });
+    await waitJobs(token, q.jobs.map((j) => j.id));
+    al = (await api('/api/discovery/alerts', { token })).data;
+    ok('a good backup resolves it', !al.some((a) => a.key === `config_failed:${T['N9K-CORE-01'].id}`), al.map((a) => a.key));
+
+    // ---------------- retention: versions older than configKeepDays go, the newest configKeepMin stay
+    const au = await api('/api/discovery/automation', { method: 'PUT', token, body: { configKeepDays: 7, configKeepMin: 2 } });
+    ok('automation: config retention settings', au.data.configKeepDays === 7 && au.data.configKeepMin === 2, au.data);
+    ok('retention settings are checked', (await api('/api/discovery/automation', { method: 'PUT', token, body: { configKeepMin: 0 } })).status === 400);
+    const old = Date.now() - 30 * 86400000;
+    const tid = T['SRX-EDGE-01'].id;
+    const base = db.prepare('SELECT * FROM config_snapshots WHERE target_id = ?').get(tid);
+    for (let i = 1; i <= 4; i++) {
+      db.prepare('INSERT INTO config_snapshots (id, target_id, collected_at, last_seen_at, reads, hash, format, size, line_count, added, removed, driver, text_enc) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, 0, 0, ?, ?)')
+        .run(`old-${i}`, tid, old - i * 86400000, old - i * 86400000, `h${i}`, base.format, base.size, base.line_count, base.driver, base.text_enc);
+    }
+    fs.writeFileSync(path.join(LIVE, '127.0.0.14.cfg'), fs.readFileSync(path.join(REC, 'junos_set.txt'), 'utf8') + 'set system ntp server 10.0.0.1\n');
+    q = await backup(token, { targetIds: [tid] });
+    await waitJobs(token, q.jobs.map((j) => j.id));
+    const left = db.prepare('SELECT id FROM config_snapshots WHERE target_id = ? ORDER BY collected_at DESC').all(tid).map((x) => x.id);
+    ok('retention: the old versions are gone, the recent two stay', left.length === 2 && !left.some((x) => x.startsWith('old-')), left);
+
+    // ---------------- deleting the target deletes its versions
+    await api(`/api/discovery/targets/${tid}`, { method: 'DELETE', token });
+    ok('deleting a target deletes its configuration versions', db.prepare('SELECT COUNT(*) AS c FROM config_snapshots WHERE target_id = ?').get(tid).c === 0);
+  } catch (e) { fail++; console.log('ERROR', e); }
+  if (col) col.kill('SIGTERM');
+  console.log(`\n${pass} passed, ${fail} failed`);
+  process.exit(fail ? 1 : 0);
+})();
diff --git a/tests/fakes/fake_devices.py b/tests/fakes/fake_devices.py
index 3b43b51..7827078 100644
--- a/tests/fakes/fake_devices.py
+++ b/tests/fakes/fake_devices.py
@@ -25,16 +25,46 @@ def outs(case, cmds, suffix=''):
     return o
 
 IOS = ('show version', 'show inventory', 'show switch')
+
+# 9.7.0: configuration backups. $TF_TMP/fakedev/<ip>.cfg replaces a device's configuration while the test runs.
+CFG = COL / 'recorded_config'
+LIVE = Path(os.environ.get('TF_TMP', '/tmp')) / 'fakedev'
+
+
+class Live(dict):
+    """Command outputs; the configuration command answers from the override file when there is one."""
+    def __init__(self, ip, cfg_cmd, cfg_file, base):
+        super().__init__(base)
+        self.ip, self.cfg_cmd, self.cfg_file = ip, cfg_cmd, cfg_file
+
+    def get(self, key, default=None):
+        if key == self.cfg_cmd:
+            f = LIVE / f'{self.ip}.cfg'
+            src = f if f.exists() else CFG / self.cfg_file
+            return src.read_text().replace('\n', '\r\n') if src.exists() else ''
+        return super().get(key, default)
+
+
+def live(ip, cfg_cmd, cfg_file, base):
+    return Live(ip, cfg_cmd, cfg_file, base)
+
 devs = [
-    FakeDevice('DIST-B1-01#', outs('ios_3750e_stack', IOS), legacy=True, port=2222, bind='127.0.0.11'),
-    FakeDevice('ACC-FL2-01#', outs('ios_2960g', IOS), port=2222, bind='127.0.0.12'),
-    FakeDevice('N9K-CORE-01#', outs('nxos_9k_fex', ('show version', 'show inventory', 'show fex')), port=2222, bind='127.0.0.13'),
-    FakeDevice('netops@SRX-EDGE-01> ', {**JUNOS_PREP, **outs('junos_srx_cluster', ('show version', 'show chassis hardware', 'show chassis cluster status'), ' | no-more')}, port=2222, bind='127.0.0.14'),
+    FakeDevice('DIST-B1-01#', live('127.0.0.11', 'show running-config', 'ios_running.txt', outs('ios_3750e_stack', IOS)), legacy=True, port=2222, bind='127.0.0.11'),
+    FakeDevice('ACC-FL2-01#', live('127.0.0.12', 'show running-config', 'ios_running.txt', outs('ios_2960g', IOS)), port=2222, bind='127.0.0.12'),
+    FakeDevice('N9K-CORE-01#', live('127.0.0.13', 'show running-config', 'nxos_running.txt', outs('nxos_9k_fex', ('show version', 'show inventory', 'show fex'))), port=2222, bind='127.0.0.13'),
+    FakeDevice('netops@SRX-EDGE-01> ', live('127.0.0.14', 'show configuration | display set | no-more', 'junos_set.txt', {**JUNOS_PREP, **outs('junos_srx_cluster', ('show version', 'show chassis hardware', 'show chassis cluster status'), ' | no-more')}), port=2222, bind='127.0.0.14'),
 ]
 
 class F(BaseHTTPRequestHandler):
     def log_message(self, *a): pass
     def do_GET(self):
+        if self.path == '/api/v2/monitor/system/config/backup?scope=global':  # 9.7.0
+            if self.headers.get('Authorization') != 'Bearer fgt-lab-token':
+                self.send_response(401); self.end_headers(); return
+            f = LIVE / '127.0.0.15.cfg'
+            body = (f if f.exists() else CFG / 'fortios_backup.conf').read_bytes()
+            self.send_response(200); self.send_header('Content-Type', 'application/octet-stream'); self.end_headers()
+            self.wfile.write(body); return
         files = {'/api/v2/monitor/system/status': 'system_status.json', '/api/v2/monitor/system/ha-peer': 'ha_peer.json', '/api/v2/cmdb/system/interface?vdom=*': 'cmdb_system_interface.json', '/api/v2/monitor/network/lldp/neighbors': 'lldp_neighbors.json'}
         n = files.get(self.path)
         if self.headers.get('Authorization') != 'Bearer fgt-lab-token' or not n:
diff --git a/tests/run.sh b/tests/run.sh
index 52134e7..30dfec5 100755
--- a/tests/run.sh
+++ b/tests/run.sh
@@ -101,7 +101,7 @@ echo "Temporary folder: $TMP"
 # ---------------------------------------------------------------- fake devices (once)
 FAKES_PID=""
 if (( HAVE_COLLECTOR )); then
-  TF_ROOT="$ROOT" "$PY" "$TESTS/fakes/fake_devices.py" > "$TMP/fake_devices.log" 2>&1 &
+  TF_ROOT="$ROOT" TF_TMP="$TMP" "$PY" "$TESTS/fakes/fake_devices.py" > "$TMP/fake_devices.log" 2>&1 &
   FAKES_PID=$!; PIDS+=("$FAKES_PID")
   for _ in $(seq 1 40); do grep -q "fakes up" "$TMP/fake_devices.log" 2>/dev/null && break; sleep 0.25; done
   grep -q "fakes up" "$TMP/fake_devices.log" || { echo "fake devices did not start:"; tail -5 "$TMP/fake_devices.log"; HAVE_COLLECTOR=0; }
PATCH_EOF

echo "==> Dry run..."
MODE=""
if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1 \
   && git apply --whitespace=nowarn --check "$PATCH_FILE" 2>/tmp/topoforge-$TAG-apply.err; then
  MODE=git
elif command -v patch >/dev/null 2>&1 && patch -p1 --dry-run --forward --fuzz=3 < "$PATCH_FILE" >/tmp/topoforge-$TAG-patch.out 2>&1 \
   && ! grep -qiE "FAILED|reject|malformed" /tmp/topoforge-$TAG-patch.out; then
  # a file differs a little from the release (a local edit): patch with fuzz still finds every place
  MODE=patch
  grep -iE "fuzz|offset" /tmp/topoforge-$TAG-patch.out | sed 's/^/    note: /' || true
else
  command -v patch >/dev/null 2>&1 || echo "    (install 'patch' for a tolerant retry: sudo apt install patch)" >&2
  echo "ERROR: the patch does not fit these files. Nothing was changed." >&2
  cat /tmp/topoforge-$TAG-apply.err /tmp/topoforge-$TAG-patch.out 2>/dev/null | grep -iE "error|FAILED|hunk" | head -20 >&2
  echo "Files changed here since the release (send me this output):" >&2
  git status --short -- backend frontend/src tests 2>/dev/null | head -30 >&2 || true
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
for f in "${EXEC_FILES[@]}"; do [[ -f "$f" ]] && chmod +x "$f"; done

echo "==> Syntax check (backend)"
for f in backend/middleware/*.js backend/modules/*/*.js backend/routes/*.js backend/services/*.js backend/server.js; do node --check "$f"; done
bash -n tests/run.sh
[[ -f scripts/check-secrets.sh ]] && bash -n scripts/check-secrets.sh
echo "    OK"
echo "==> Self-tests"
for t in backend/modules/discovery/*.test.js backend/modules/zabbix/linktraffic.test.js "${TESTS[@]}"; do
  [[ -f "$t" ]] && node "$t" | tail -1
done

PY=""
for c in collector/.venv/bin/python python3; do command -v "$c" >/dev/null 2>&1 && { PY="$c"; break; }; done
if [[ -n "$PY" ]]; then
  echo "==> Syntax check (collector, $PY)"
  "$PY" - <<'PYEOF'
import pathlib
for p in pathlib.Path('collector/topoforge_collector').rglob('*.py'):
    compile(p.read_text(encoding='utf-8'), str(p), 'exec')
print('    OK')
PYEOF
  if [[ -x collector/.venv/bin/python ]]; then
    (cd collector && .venv/bin/python -c "import topoforge_collector as t, topoforge_collector.runner; print('    collector', t.__version__, 'imports OK')")
    if (cd collector && .venv/bin/python -c "import pytest" 2>/dev/null); then
      (cd collector && .venv/bin/python -m pytest -q tests 2>&1 | tail -1)
    fi
  fi
fi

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

### Added
- Configuration archive (collector 0.6.0): IOS/IOS-XE, NX-OS, Junos over SSH and FortiGate over the API;
  encrypted versions kept only when the configuration changed; secrets hidden in the page and the diff;
  Device Discovery > Configs (versions, diff, view, download), device panel section, right-click backup,
  'Back up configs' in Schedules, config_changed / config_failed alerts, retention in Automation.
"
if [[ -f CHANGELOG.md ]] && grep -q "^# Changelog" CHANGELOG.md; then
  ENTRY="$ENTRY" node -e '
    const fs = require("fs"); const s = fs.readFileSync("CHANGELOG.md", "utf8");
    fs.writeFileSync("CHANGELOG.md", s.replace(/^# Changelog\s*\n/m, (h) => h.trimEnd() + "\n\n" + process.env.ENTRY + "\n"));'
else
  printf '# Changelog\n\n%s' "$ENTRY" > CHANGELOG.md
fi
echo "    CHANGELOG.md updated"

if [[ -d frontend/node_modules ]]; then
  echo "==> Building frontend"
  if (cd frontend && npm run build >/dev/null); then
    echo "    OK"
  else
    echo "ERROR: frontend build failed (the patch IS applied). Run 'cd frontend && npm run build' to see why." >&2
    exit 1
  fi
else
  echo "    frontend/node_modules not found: run 'cd frontend && npm install && npm run build' yourself."
fi

cat <<'MSG'

Done. Next steps:

 1) Deploy the frontend, restart the backend AND the collector (collector goes to 0.6.0)
      sudo cp -r frontend/dist/. /var/www/topoforge/
      sudo systemctl restart topoforge topoforge-collector
      sudo journalctl -u topoforge-collector -n 5 --no-pager     # expect: collector 0.6.0 started
    No new Python packages: the collector's .venv stays as it is.

 2) First backup
      Device Discovery > Configs > "Back up <site>" (or tick devices > Back up selected)
    Needs each target's SSH or API credential (SNMP cannot read a configuration):
      - Cisco IOS: the SSH user at privilege 15, or an enable secret on the credential
      - FortiGate: the REST API admin's profile needs read access to System; not limited to one VDOM
    Then: Schedules > tick "Back up configs" on each site (with the scheduled read).
    Keep: Schedules > Alerts and history > "Keep config versions" (90 days, always the newest 10).

 3) Tests, then commit and push
      bash tests/run.sh
      git add -A
      git status --short | grep -Ei "\.db$|\.db-|\.sqlite|\.env$|patch-backup|dist/|wheels/|\.venv/" || echo clean
      git commit -m "Configuration archive: backups, versions, diff, alerts (9.7.0)"
      git tag -a v9.7.0 -m "TopoForge 9.7.0"
      git pull --rebase origin main && git push origin main --follow-tags

Offline server: run this script there too, copy frontend/dist from the test server, restart both services.
Rollback: copy the files back from the backup folder, delete backend/modules/configs,
collector/topoforge_collector/normalize/config_schema.py, frontend/src/components/modals/ConfigsTab.jsx,
rebuild, restart both services. The config_* tables stay in the database (older versions ignore them).
MSG
