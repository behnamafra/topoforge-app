#!/usr/bin/env bash
# TopoForge 8.2.0 - Stage 3: credentials and driver by brand; FortiGate over the REST API
#
#  Why FortiGates were not read
#    - Import site gave every device of a site the same driver ("auto") and the same credential.
#      A FortiGate with an SSH credential cannot be read: TopoForge reads FortiOS only through the
#      REST API (API token). With "auto" and no SNMP the collector could not even say so.
#    - FortiGates with VDOMs answer the interface list as one block per VDOM; the collector expected one
#      block and the whole read crashed. An API admin limited to its own VDOM got HTTP 403 on it.
#    - An HTTP(S)_PROXY set on the collector host was used for the FortiGates too.
#  Fixed in the collector (0.5.2)
#    - every VDOM's interfaces are read and merged (VRF = VDOM); a VDOM-limited admin falls back to its
#      own VDOM; an odd answer only costs the interfaces, never the device facts
#    - FortiGates are reached directly, never through a proxy
#    - clear errors: wrong token / Trusted Hosts (401), profile or VDOM (403), refused port (admin HTTPS
#      port, often 8443/10443), no answer, redirect, non-JSON; SSH credential on a FortiGate says
#      "give the target an API token credential"
#  Credentials by brand (Targets tab)
#    - one rule per driver: Cisco IOS/IOS-XE, Cisco NX-OS, Juniper Junos -> an SSH credential;
#      FortiGate -> an API token; each with an optional SNMP credential
#    - brand from the NetBox device: platform, else manufacturer + model (Nexus/N5K/N9K -> NX-OS),
#      else what the collector read last time
#    - "Preview on targets" (a site or all) shows now -> after per target, with the reason; tick and
#      "Apply"; "Use these rules when importing a site" sets driver and credentials of new targets
#    - a driver chosen by hand must get the right kind of credential (fortigate = API token, ios/nxos/
#      junos = SSH); a wrong pair is refused with the reason
#  Version   backend + frontend 8.2.0 + CHANGELOG.md; collector 0.5.2. No new packages, no DB change.
#
# Requires: topoforge-stage2-apply-jobs.sh (8.1.0) applied.
# Usage:    cd ~/topoforge-app && bash topoforge-stage3-brand-credentials.sh
set -euo pipefail
cd "${1:-$(pwd)}"
NEW_VERSION="8.2.0"

[[ -f backend/server.js && -d frontend/src && -d collector/topoforge_collector ]] || { echo "ERROR: run from topoforge-app root." >&2; exit 1; }
[[ -f backend/modules/discovery/applyjobs.service.js ]] \
  || { echo "ERROR: apply topoforge-stage2-apply-jobs.sh (8.1.0) first." >&2; exit 1; }
if [[ -f backend/modules/discovery/credrules.service.js ]]; then echo "Already applied (credrules.service.js exists)."; exit 0; fi

BACKUP_DIR=".patch-backup-stage3-$(date +%Y%m%d-%H%M%S)"
FILES=(backend/modules/discovery/discovery.routes.js
       backend/modules/discovery/discovery.service.js
       collector/topoforge_collector/__init__.py
       collector/topoforge_collector/drivers/fortigate.py
       collector/topoforge_collector/runner.py
       frontend/src/components/modals/DiscoveryModal.jsx)
PATCH_FILE="$(mktemp)"
trap 'rm -f -- "$PATCH_FILE"' EXIT
cat > "$PATCH_FILE" <<'PATCH_EOF'
diff --git a/backend/modules/discovery/credrules.detect.js b/backend/modules/discovery/credrules.detect.js
new file mode 100644
index 0000000..d0e4c6d
--- /dev/null
+++ b/backend/modules/discovery/credrules.detect.js
@@ -0,0 +1,32 @@
+/** 8.2.0 (pure): the collector driver that fits a device, from NetBox platform / manufacturer / model or what was read. */
+const lc = (s) => String(s || '').toLowerCase();
+
+/**
+ * Pure: which collector driver fits a device.
+ * platform: NetBox platform name/slug · manufacturer: NetBox manufacturer · model: device type model
+ * read: platform the collector read last time ('ios', 'nxos', 'junos', 'fortios')
+ */
+function detectDriver({ platform = '', manufacturer = '', model = '', read = '' } = {}) {
+  const p = lc(platform);
+  if (p) {
+    if (/forti/.test(p)) return { driver: 'fortigate', by: 'NetBox platform' };
+    if (/nx-?os|nexus/.test(p)) return { driver: 'nxos', by: 'NetBox platform' };
+    if (/junos|juniper/.test(p)) return { driver: 'junos', by: 'NetBox platform' };
+    if (/ios(?!-?xr)/.test(p) && !/ios-?xr/.test(p)) return { driver: 'ios', by: 'NetBox platform' };
+  }
+  const m = lc(manufacturer);
+  const t = lc(model);
+  if (/fortinet/.test(m)) return { driver: 'fortigate', by: 'NetBox manufacturer' };
+  if (/juniper/.test(m)) return { driver: 'junos', by: 'NetBox manufacturer' };
+  if (/cisco/.test(m)) {
+    if (/nexus|^n[2-9]k|^n[3579][0-9]{3}[a-z]*$/.test(t)) return { driver: 'nxos', by: 'NetBox manufacturer + model' };
+    if (/asr9|ncs|xrv|crs/.test(t)) return { driver: null, by: 'Cisco IOS-XR is not supported' };
+    return { driver: 'ios', by: 'NetBox manufacturer' };
+  }
+  const r = lc(read);
+  if (r === 'fortios') return { driver: 'fortigate', by: 'read from the device' };
+  if (['ios', 'nxos', 'junos'].includes(r)) return { driver: r, by: 'read from the device' };
+  return { driver: null, by: 'brand unknown' };
+}
+
+module.exports = { detectDriver };
diff --git a/backend/modules/discovery/credrules.detect.test.js b/backend/modules/discovery/credrules.detect.test.js
new file mode 100644
index 0000000..42220e3
--- /dev/null
+++ b/backend/modules/discovery/credrules.detect.test.js
@@ -0,0 +1,22 @@
+// 8.2.0 brand detection (node credrules.detect.test.js)
+const { detectDriver: d } = require('./credrules.detect');
+let pass = 0, fail = 0;
+const ok = (n, c, x) => { if (c) pass++; else { fail++; console.log('FAIL', n, JSON.stringify(x ?? '')); } };
+const cases = [
+  [{ platform: 'cisco-ios' }, 'ios'], [{ platform: 'Cisco IOS-XE' }, 'ios'], [{ platform: 'cisco-nx-os' }, 'nxos'],
+  [{ platform: 'NX-OS' }, 'nxos'], [{ platform: 'juniper-junos' }, 'junos'], [{ platform: 'fortinet-fortios' }, 'fortigate'],
+  [{ platform: 'FortiOS 7.4' }, 'fortigate'], [{ platform: 'cisco-ios-xr' }, null],
+  [{ manufacturer: 'Fortinet', model: 'FortiGate 100F' }, 'fortigate'], [{ manufacturer: 'Juniper', model: 'EX4300' }, 'junos'],
+  [{ manufacturer: 'Cisco', model: 'N5K-C5672UP' }, 'nxos'], [{ manufacturer: 'Cisco', model: 'Nexus 5672UP' }, 'nxos'],
+  [{ manufacturer: 'Cisco', model: 'N9K-C93180YC-EX' }, 'nxos'], [{ manufacturer: 'Cisco', model: 'C9200L-48P-4G' }, 'ios'],
+  [{ manufacturer: 'Cisco', model: 'WS-C2960X-48TS-L' }, 'ios'], [{ manufacturer: 'Cisco', model: 'ASR9006' }, null],
+  [{ read: 'fortios' }, 'fortigate'], [{ read: 'nxos' }, 'nxos'], [{}, null], [{ manufacturer: 'HPE' }, null],
+  [{ platform: 'something-else', manufacturer: 'Fortinet' }, 'fortigate']
+];
+for (const [input, want] of cases) {
+  const got = d(input).driver;
+  ok(JSON.stringify(input), got === want, { got, want });
+}
+ok('says where it came from', d({ platform: 'cisco-ios' }).by === 'NetBox platform' && d({ read: 'junos' }).by === 'read from the device');
+console.log(`${pass} passed, ${fail} failed`);
+process.exit(fail ? 1 : 0);
diff --git a/backend/modules/discovery/credrules.service.js b/backend/modules/discovery/credrules.service.js
new file mode 100644
index 0000000..c047d1a
--- /dev/null
+++ b/backend/modules/discovery/credrules.service.js
@@ -0,0 +1,176 @@
+/**
+ * 8.2.0: credentials and driver by brand.
+ *
+ * A site often mixes Cisco IOS, Cisco NX-OS, Juniper and FortiGate. Each needs its own driver and its
+ * own kind of credential (SSH for the CLI drivers, an API token for FortiGate). The admin sets one rule
+ * per driver; the brand of each target comes from its NetBox device (platform, else manufacturer and
+ * model), else from what the collector last read from it (SNMP / CLI).
+ */
+const { db } = require('./discovery.db');
+const svc = require('./discovery.service');
+const { getSetting, setSetting } = require('../../services/settings.service');
+const { netboxFetchAll } = require('../../services/netbox.service');
+const { detectDriver } = require('./credrules.detect');
+
+const { DiscoveryError } = svc;
+const KEY = 'discovery_credential_rules';
+const DRIVERS = ['ios', 'nxos', 'junos', 'fortigate'];
+const PRIMARY_KIND = { ios: 'ssh', nxos: 'ssh', junos: 'ssh', fortigate: 'api_token' };
+const LABEL = { ios: 'Cisco IOS / IOS-XE', nxos: 'Cisco NX-OS', junos: 'Juniper Junos', fortigate: 'FortiGate (FortiOS)' };
+
+function getRules() {
+  let saved = {};
+  try {
+    saved = JSON.parse(getSetting(KEY, '{}')) || {};
+  } catch (_) {
+    saved = {};
+  }
+  const rules = {};
+  for (const d of DRIVERS) {
+    const r = saved.rules?.[d] || {};
+    rules[d] = { credentialId: r.credentialId || null, snmpCredentialId: r.snmpCredentialId || null };
+  }
+  return { rules, labels: LABEL, primaryKind: PRIMARY_KIND, applyOnImport: saved.applyOnImport !== false };
+}
+
+const configured = (rules) => DRIVERS.some((d) => rules[d].credentialId || rules[d].snmpCredentialId);
+
+function updateRules(body = {}) {
+  const cur = getRules();
+  const next = { rules: { ...cur.rules }, applyOnImport: body.applyOnImport ?? cur.applyOnImport };
+  for (const d of DRIVERS) {
+    const r = body.rules?.[d];
+    if (!r) continue;
+    const kindOf = (id) => (id ? db.prepare('SELECT kind FROM discovery_credentials WHERE id = ?').get(id)?.kind : null);
+    if (r.credentialId) {
+      const k = kindOf(r.credentialId);
+      if (!k) throw new DiscoveryError(`${LABEL[d]}: credential not found`);
+      if (k !== PRIMARY_KIND[d]) throw new DiscoveryError(`${LABEL[d]} needs ${PRIMARY_KIND[d] === 'ssh' ? 'an SSH' : 'an API token'} credential`);
+    }
+    if (r.snmpCredentialId) {
+      const k = kindOf(r.snmpCredentialId);
+      if (!k || !k.startsWith('snmp')) throw new DiscoveryError(`${LABEL[d]}: the SNMP credential must be SNMP v2c or v3`);
+    }
+    next.rules[d] = { credentialId: r.credentialId || null, snmpCredentialId: r.snmpCredentialId || null };
+  }
+  setSetting(KEY, JSON.stringify(next));
+  return getRules();
+}
+
+/** NetBox platform, manufacturer and model of these device IDs */
+async function netboxBrands(ids) {
+  const out = new Map();
+  const list = [...new Set(ids.filter(Boolean))];
+  for (let i = 0; i < list.length; i += 50) {
+    const part = list.slice(i, i + 50);
+    for (const d of await netboxFetchAll(`/dcim/devices/?${part.map((x) => `id=${x}`).join('&')}`)) {
+      out.set(d.id, {
+        platform: d.platform?.slug || d.platform?.name || '',
+        platformName: d.platform?.name || '',
+        manufacturer: d.device_type?.manufacturer?.name || '',
+        model: d.device_type?.model || ''
+      });
+    }
+  }
+  return out;
+}
+
+/** what the collector last read from each target (device.platform) */
+function readPlatforms(targetIds) {
+  const out = new Map();
+  for (const id of targetIds) {
+    const row = db.prepare('SELECT data_json FROM discovery_results WHERE target_id = ? ORDER BY collected_at DESC LIMIT 1').get(id);
+    if (!row) continue;
+    try {
+      const p = JSON.parse(row.data_json)?.device?.platform;
+      if (p) out.set(id, p);
+    } catch (_) {
+      /* ignore */
+    }
+  }
+  return out;
+}
+
+const credName = (id) => (id ? db.prepare('SELECT name FROM discovery_credentials WHERE id = ?').get(id)?.name || '(deleted)' : null);
+
+/**
+ * Preview: what the rules would change on these targets (none = every target, or a site's).
+ * Only fields a rule sets are changed; a rule without a credential leaves the target's one.
+ */
+async function plan({ siteId = null, targetIds = null } = {}) {
+  const { rules } = getRules();
+  let targets = db.prepare('SELECT * FROM discovery_targets ORDER BY name').all();
+  if (siteId) targets = targets.filter((t) => t.site_id === siteId);
+  if (Array.isArray(targetIds)) targets = targets.filter((t) => targetIds.includes(t.id));
+  let brands = new Map();
+  let netboxError = null;
+  try {
+    brands = await netboxBrands(targets.map((t) => t.netbox_device_id));
+  } catch (err) {
+    netboxError = err.message;
+  }
+  const read = readPlatforms(targets.map((t) => t.id));
+  const rows = targets.map((t) => {
+    const b = brands.get(t.netbox_device_id) || {};
+    const det = detectDriver({ platform: b.platform || b.platformName, manufacturer: b.manufacturer, model: b.model, read: read.get(t.id) });
+    const rule = det.driver ? rules[det.driver] : null;
+    const to = {
+      driver: det.driver || t.driver,
+      credentialId: rule?.credentialId || t.credential_id || null,
+      snmpCredentialId: rule?.snmpCredentialId || t.snmp_credential_id || null
+    };
+    const from = { driver: t.driver, credentialId: t.credential_id || null, snmpCredentialId: t.snmp_credential_id || null };
+    // a credential kept from before that no longer fits the driver (SSH on a FortiGate, a token on Cisco)
+    const kind = to.credentialId ? db.prepare('SELECT kind FROM discovery_credentials WHERE id = ?').get(to.credentialId)?.kind : null;
+    const mismatch = det.driver && kind && kind !== PRIMARY_KIND[det.driver]
+      ? `${LABEL[det.driver]} needs ${PRIMARY_KIND[det.driver] === 'ssh' ? 'an SSH' : 'an API token'} credential; set one in the rule for ${LABEL[det.driver]}`
+      : null;
+    if (mismatch) to.credentialId = from.credentialId; // never assign a wrong kind; the row explains it
+    const changes = ['driver', 'credentialId', 'snmpCredentialId'].filter((k) => (from[k] || null) !== (to[k] || null));
+    return {
+      targetId: t.id,
+      name: t.name,
+      mgmtIp: t.mgmt_ip,
+      brand: [b.manufacturer, b.platformName || b.platform, b.model].filter(Boolean).join(' · ') || (read.get(t.id) ? `read: ${read.get(t.id)}` : ''),
+      detected: det.driver,
+      by: det.by,
+      from: { ...from, credentialName: credName(from.credentialId), snmpCredentialName: credName(from.snmpCredentialId) },
+      to: { ...to, credentialName: credName(to.credentialId), snmpCredentialName: credName(to.snmpCredentialId) },
+      changes,
+      problem: mismatch || (!det.driver ? `No rule: ${det.by}` : !rule?.credentialId && !t.credential_id ? `No credential for ${LABEL[det.driver]}: set it in the rules` : null)
+    };
+  });
+  return { rows, netboxError, configured: configured(rules) };
+}
+
+/** apply the preview to these targets (same calculation again, so a stale preview cannot write) */
+async function apply({ siteId = null, targetIds } = {}) {
+  if (!Array.isArray(targetIds) || !targetIds.length) throw new DiscoveryError('Choose the targets to change');
+  const p = await plan({ siteId, targetIds });
+  let changed = 0;
+  const errors = [];
+  for (const r of p.rows) {
+    if (!r.changes.length) continue;
+    try {
+      svc.saveTarget({ driver: r.to.driver, credentialId: r.to.credentialId, snmpCredentialId: r.to.snmpCredentialId }, r.targetId);
+      changed++;
+    } catch (err) {
+      errors.push(`${r.name}: ${err.message}`);
+    }
+  }
+  return { changed, errors, rows: (await plan({ siteId, targetIds })).rows };
+}
+
+/** Import site: apply the rules to the targets just created (when rules exist and the option is on) */
+async function applyAfterImport(targetIds) {
+  const { rules, applyOnImport } = getRules();
+  if (!applyOnImport || !configured(rules) || !targetIds.length) return { changed: 0, errors: [] };
+  try {
+    const r = await apply({ targetIds });
+    return { changed: r.changed, errors: r.errors };
+  } catch (err) {
+    return { changed: 0, errors: [err.message] };
+  }
+}
+
+module.exports = { detectDriver, getRules, updateRules, plan, apply, applyAfterImport, PRIMARY_KIND, DRIVERS };
diff --git a/backend/modules/discovery/discovery.routes.js b/backend/modules/discovery/discovery.routes.js
index 2b165c0..c63b3a1 100644
--- a/backend/modules/discovery/discovery.routes.js
+++ b/backend/modules/discovery/discovery.routes.js
@@ -7,6 +7,7 @@ const inventory = require('./inventory.service');
 const { searchNetboxDevices } = require('./netboxLookup');
 const newdev = require('./newdevices.service');
 const applyJobs = require('./applyjobs.service');
+const credrules = require('./credrules.service');
 
 // ------------------------------------------------------------------ admin API (/api/discovery)
 const router = express.Router();
@@ -33,7 +34,6 @@ router.get('/targets', wrap((req) => svc.listTargets(req.query.siteId)));
 router.post('/targets', wrap((req) => svc.saveTarget(req.body || {})));
 router.put('/targets/:id', wrap((req) => svc.saveTarget(req.body || {}, req.params.id)));
 router.delete('/targets/:id', wrap((req) => svc.deleteTarget(req.params.id)));
-router.post('/targets/import-site/:siteId', wrap((req) => svc.importTargetsFromSite(req.params.siteId, req.body || {})));
 router.post('/targets/:id/probe', wrap((req) => svc.enqueueJob(req.params.id, 'probe', req.user?.username)));
 
 // ---- Phase 1: inventory runs + drift report (read-only)
@@ -47,6 +47,19 @@ const wrapAsync = (fn) => async (req, res) => {
     res.status(status).json({ error: status === 500 ? 'Internal error' : err.message });
   }
 };
+
+router.post('/targets/import-site/:siteId', wrapAsync(async (req) => {
+  const r = svc.importTargetsFromSite(req.params.siteId, req.body || {});
+  // 8.2.0: the brand rules then set driver and credentials of the new targets
+  const ruled = await credrules.applyAfterImport(r.createdIds);
+  return { ...r, ruled: ruled.changed, errors: [...r.errors, ...ruled.errors] };
+}));
+
+// 8.2.0: credentials and driver by brand
+router.get('/credential-rules', wrap(() => credrules.getRules()));
+router.put('/credential-rules', wrap((req) => credrules.updateRules(req.body || {})));
+router.post('/credential-rules/plan', wrapAsync((req) => credrules.plan({ siteId: req.body?.siteId || null, targetIds: req.body?.targetIds || null })));
+router.post('/credential-rules/apply', wrapAsync((req) => credrules.apply({ siteId: req.body?.siteId || null, targetIds: req.body?.targetIds })));
 // NetBox device search for linking a target by hand (read-only)
 router.get('/netbox-devices', wrapAsync(async (req) => {
   try {
diff --git a/backend/modules/discovery/discovery.service.js b/backend/modules/discovery/discovery.service.js
index 8797eae..45e1f15 100644
--- a/backend/modules/discovery/discovery.service.js
+++ b/backend/modules/discovery/discovery.service.js
@@ -206,6 +206,16 @@ function saveTarget(input, id = null) {
     merged.netboxDeviceId = null;
   }
   const credentialId = assertCredential(merged.credentialId || null, ['ssh', 'api_token'], 'Primary credential');
+  // 8.2.0: a driver chosen by hand must get the kind of credential it can use
+  if (credentialId && merged.driver && merged.driver !== 'auto' && merged.driver !== 'snmp') {
+    const kind = db.prepare('SELECT kind FROM discovery_credentials WHERE id = ?').get(credentialId).kind;
+    const need = merged.driver === 'fortigate' ? 'api_token' : 'ssh';
+    if (kind !== need) {
+      throw new DiscoveryError(merged.driver === 'fortigate'
+        ? 'The FortiGate driver reads the REST API: give this target an API token credential, not SSH'
+        : `The ${merged.driver} driver uses SSH: give this target an SSH credential, not an API token`);
+    }
+  }
   const snmpCredentialId = assertCredential(merged.snmpCredentialId || null, ['snmp_v2c', 'snmp_v3'], 'SNMP credential');
 
   const t = now();
@@ -258,6 +268,7 @@ function importTargetsFromSite(siteId, defaults = {}) {
   let created = 0;
   let skipped = 0;
   let linked = 0;
+  const createdIds = [];
   const errors = [];
   for (const n of nodes) {
     let ip;
@@ -279,7 +290,7 @@ function importTargetsFromSite(siteId, defaults = {}) {
       }
       continue;
     }
-    saveTarget({
+    const t = saveTarget({
       name: n.name,
       mgmtIp: ip,
       siteId,
@@ -289,9 +300,10 @@ function importTargetsFromSite(siteId, defaults = {}) {
       credentialId: defaults.credentialId || null,
       snmpCredentialId: defaults.snmpCredentialId || null
     });
+    createdIds.push(t.id);
     created++;
   }
-  return { site: site.name, created, skipped, linked, errors };
+  return { site: site.name, created, skipped, linked, errors, createdIds };
 }
 
 // ---------------------------------------------------------------- jobs
diff --git a/collector/tests/test_fortigate_api.py b/collector/tests/test_fortigate_api.py
new file mode 100644
index 0000000..12af379
--- /dev/null
+++ b/collector/tests/test_fortigate_api.py
@@ -0,0 +1,116 @@
+"""8.2.0 FortiGate REST API: several VDOMs, VDOM-limited admins, proxies, clear errors."""
+import json
+import socket
+import sys
+import threading
+from http.server import BaseHTTPRequestHandler, HTTPServer
+from pathlib import Path
+
+import pytest
+
+sys.path.insert(0, str(Path(__file__).parent.parent))
+from topoforge_collector.drivers.base import Credential, DriverError  # noqa: E402
+from topoforge_collector.drivers.fortigate import FortiGateDriver, merge_vdoms  # noqa: E402
+from topoforge_collector.runner import run_job  # noqa: E402
+
+TOKEN = "fgt-token"
+STATUS = {"results": {"model_name": "FortiGate", "model": "FG100F", "hostname": "FW-BR-01"}, "serial": "FG100FTK1", "version": "v7.4.4"}
+IF_ROOT = {"name": "port1", "type": "physical", "status": "up", "ip": "10.0.0.1 255.255.255.0", "vdom": "root"}
+IF_DMZ = {"name": "dmz-vl20", "type": "vlan", "status": "up", "ip": "10.20.0.1 255.255.255.0", "vlanid": 20, "interface": "port2"}
+
+
+def handler_for(mode):
+    class H(BaseHTTPRequestHandler):
+        def log_message(self, *a):
+            pass
+
+        def _send(self, code, body):
+            self.send_response(code)
+            self.send_header("Content-Type", "application/json")
+            self.end_headers()
+            self.wfile.write(json.dumps(body).encode())
+
+        def do_GET(self):
+            if self.headers.get("Authorization") != f"Bearer {TOKEN}":
+                return self._send(401, {})
+            if self.path.startswith("/api/v2/monitor/system/status"):
+                return self._send(200, STATUS)
+            if self.path.startswith("/api/v2/monitor/system/ha-peer"):
+                return self._send(200, {"results": []})
+            if self.path.startswith("/api/v2/cmdb/system/interface"):
+                if "vdom=*" in self.path:
+                    if mode == "multi":  # VDOMs on: one object per VDOM
+                        return self._send(200, [{"vdom": "root", "results": [IF_ROOT]}, {"vdom": "DMZ", "results": [IF_DMZ]}])
+                    if mode == "limited":  # admin limited to its VDOM
+                        return self._send(403, {})
+                return self._send(200, {"vdom": "root", "results": [IF_ROOT]})
+            return self._send(404, {})
+    return H
+
+
+@pytest.fixture(params=["multi", "limited"])
+def fgt(request):
+    srv = HTTPServer(("127.0.0.1", 0), handler_for(request.param))
+    threading.Thread(target=srv.serve_forever, daemon=True).start()
+    yield request.param, srv.server_address[1]
+    srv.shutdown()
+
+
+def cred(port, token=TOKEN):
+    return Credential("api_token", "", {"port": port, "scheme": "http"}, {"token": token})
+
+
+def test_merge_vdoms():
+    assert merge_vdoms({"results": [1]}) == {"results": [1]}
+    m = merge_vdoms([{"vdom": "root", "results": [{"name": "a"}]}, {"vdom": "B", "results": [{"name": "b", "vdom": "B"}]}, "junk"])
+    assert m == {"results": [{"name": "a", "vdom": "root"}, {"name": "b", "vdom": "B"}]}
+    assert merge_vdoms(None) == {"results": []}
+
+
+def test_interfaces_every_vdom_or_own_vdom(fgt):
+    mode, port = fgt
+    r = FortiGateDriver("127.0.0.1", cred(port), timeout=5).facts()
+    names = sorted(i.name for i in r.interfaces)
+    assert r.device.hostname == "FW-BR-01" and r.device.serial == "FG100FTK1"
+    if mode == "multi":
+        assert names == ["dmz-vl20", "port1"]
+        assert next(i for i in r.interfaces if i.name == "dmz-vl20").vrf == "DMZ"
+    else:
+        assert names == ["port1"]
+    assert not any("interface" in w for w in r.warnings)
+
+
+def test_proxy_environment_is_ignored(fgt, monkeypatch):
+    _, port = fgt
+    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")
+    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:9")
+    monkeypatch.delenv("NO_PROXY", raising=False)
+    monkeypatch.delenv("no_proxy", raising=False)
+    assert FortiGateDriver("127.0.0.1", cred(port), timeout=5).probe().device.hostname == "FW-BR-01"
+
+
+def test_wrong_token_names_trusted_hosts(fgt):
+    _, port = fgt
+    with pytest.raises(DriverError, match="Trusted Hosts"):
+        FortiGateDriver("127.0.0.1", cred(port, "bad"), timeout=5).probe()
+
+
+def test_refused_port_names_admin_port():
+    s = socket.socket()
+    s.bind(("127.0.0.1", 0))
+    port = s.getsockname()[1]
+    s.close()
+    with pytest.raises(DriverError, match="admin HTTPS port"):
+        FortiGateDriver("127.0.0.1", cred(port), timeout=3).probe()
+
+
+def _job(primary, driver, snmp=None):
+    return {"job": {"id": "j1", "kind": "facts", "attempt": 1},
+            "target": {"id": "t1", "name": "FW", "mgmt_ip": "127.0.0.1", "driver": driver, "netbox_device_id": None},
+            "credentials": {"primary": primary, "snmp": snmp}, "timeout_sec": 5}
+
+
+def test_ssh_credential_on_fortigate_says_what_to_do():
+    ssh = {"kind": "ssh", "username": "admin", "params": {"port": 22}, "secret": {"password": "x"}}
+    with pytest.raises(DriverError, match="API token"):
+        run_job(_job(ssh, "fortigate"))
diff --git a/collector/topoforge_collector/__init__.py b/collector/topoforge_collector/__init__.py
index 8297a04..5a23ce6 100644
--- a/collector/topoforge_collector/__init__.py
+++ b/collector/topoforge_collector/__init__.py
@@ -1,2 +1,2 @@
 """TopoForge device collector."""
-__version__ = "0.5.1"
+__version__ = "0.5.2"
diff --git a/collector/topoforge_collector/drivers/fortigate.py b/collector/topoforge_collector/drivers/fortigate.py
index 2be55ae..8fe75d0 100644
--- a/collector/topoforge_collector/drivers/fortigate.py
+++ b/collector/topoforge_collector/drivers/fortigate.py
@@ -13,14 +13,46 @@ from ..parsers import fortios, iface_fortios, nbr_fortios
 from .base import Driver, DriverError, ProbeResult
 
 
+class FortiApiError(DriverError):
+    def __init__(self, message: str, status: int | None = None):
+        super().__init__(message)
+        self.status = status
+
+
+def merge_vdoms(data) -> dict:
+    """`?vdom=*` answers one object per VDOM when VDOMs are on: merge them into one result list."""
+    if isinstance(data, list):
+        rows = []
+        for part in data:
+            if not isinstance(part, dict):
+                continue
+            vdom = part.get("vdom")
+            for row in part.get("results") or []:
+                if isinstance(row, dict):
+                    rows.append({**row, "vdom": row.get("vdom") or vdom})
+        return {"results": rows}
+    return data if isinstance(data, dict) else {"results": []}
+
+
 class FortiGateDriver(Driver):
     name = "api:fortios"
     transport = "api"
+    _session = None
 
-    def _get(self, path: str) -> dict:
+    def _http(self) -> requests.Session:
+        if self._session is None:
+            s = requests.Session()
+            s.trust_env = False  # devices are reached directly, never through HTTP(S)_PROXY of the host
+            self._session = s
+        return self._session
+
+    def _get(self, path: str):
         c = self.credential
         if c.kind != "api_token":
-            raise DriverError(f"Credential kind {c.kind!r} is not an API token")
+            raise DriverError(
+                f"The FortiGate driver reads the REST API, but this target's credential is {c.kind!r}: "
+                "give the target an API token credential (System > Administrators > REST API Admin)"
+            )
         token = c.secret.get("token")
         if not token:
             raise DriverError("API token credential is empty")
@@ -31,19 +63,45 @@ class FortiGateDriver(Driver):
             urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)
         url = f"{scheme}://{self.host}:{port}{path}"
         try:
-            r = requests.get(url, headers={"Authorization": f"Bearer {token}"}, timeout=self.timeout, verify=verify)
+            r = self._http().get(url, headers={"Authorization": f"Bearer {token}", "Accept": "application/json"},
+                                 timeout=self.timeout, verify=verify, allow_redirects=False)
         except requests.exceptions.SSLError as e:
-            raise DriverError("TLS verification failed (set verify_tls=false or install the CA)") from e
+            raise FortiApiError("TLS verification failed (untick 'verify TLS' on the credential or install the CA)") from e
+        except requests.exceptions.ConnectTimeout as e:
+            raise FortiApiError(f"No answer on {self.host}:{port} (firewall in between, wrong admin HTTPS port, or the "
+                                "interface does not allow HTTPS administrative access)") from e
+        except requests.exceptions.ConnectionError as e:
+            text = str(e).lower()
+            if "refused" in text:
+                raise FortiApiError(f"{self.host}:{port} refused the connection: the admin HTTPS port is probably different "
+                                    "(System > Settings > Administration port, often 8443/10443); set Port on the credential") from e
+            raise FortiApiError(f"FortiGate API unreachable on {self.host}:{port}: {type(e).__name__}") from e
         except requests.exceptions.RequestException as e:
-            raise DriverError(f"FortiGate API unreachable: {type(e).__name__}") from e
-        if r.status_code in (401, 403):
-            raise DriverError(f"FortiGate API rejected the token (HTTP {r.status_code}); check trusted hosts / profile")
+            raise FortiApiError(f"FortiGate API unreachable: {type(e).__name__}") from e
+        if r.status_code in (301, 302, 303, 307, 308):
+            raise FortiApiError(f"FortiGate redirected to {r.headers.get('location', '?')}: use scheme https and the admin HTTPS port", r.status_code)
+        if r.status_code == 401:
+            raise FortiApiError("FortiGate rejected the token (HTTP 401): wrong token, or this collector's IP is not in the API "
+                                "admin's Trusted Hosts", 401)
+        if r.status_code == 403:
+            raise FortiApiError(f"FortiGate refused {path.split('?')[0]} (HTTP 403): the API admin's profile has no read access "
+                                "to it, or the admin is limited to other VDOMs", 403)
         if r.status_code >= 400:
-            raise DriverError(f"FortiGate API HTTP {r.status_code}")
+            raise FortiApiError(f"FortiGate API HTTP {r.status_code} on {path.split('?')[0]}", r.status_code)
         try:
             return r.json()
         except ValueError as e:
-            raise DriverError("FortiGate API returned non-JSON") from e
+            raise FortiApiError("FortiGate answered without JSON (is this the admin HTTPS port of a FortiGate?)") from e
+
+    def _get_all_vdoms(self, path: str) -> dict:
+        """Every VDOM the token may see; an admin limited to its own VDOM gets that one."""
+        sep = "&" if "?" in path else "?"
+        try:
+            return merge_vdoms(self._get(f"{path}{sep}vdom=*"))
+        except FortiApiError as e:
+            if e.status in (400, 403, 404, 424):
+                return merge_vdoms(self._get(path))
+            raise
 
     def probe(self) -> ProbeResult:
         data = self._get("/api/v2/monitor/system/status")
@@ -69,13 +127,15 @@ class FortiGateDriver(Driver):
         device, parse_warnings = fortios.build_facts(status, ha)
         interfaces, vlans = [], []
         try:
-            interfaces, vlans, if_w = iface_fortios.build_interfaces(self._get("/api/v2/cmdb/system/interface?vdom=*"))
+            interfaces, vlans, if_w = iface_fortios.build_interfaces(self._get_all_vdoms("/api/v2/cmdb/system/interface"))
             warnings += if_w
         except DriverError as e:
             warnings.append(f"interfaces: {e}")
+        except Exception as e:  # noqa: BLE001 - one odd answer must not lose the device facts
+            warnings.append(f"interface parser failed: {type(e).__name__}: {e}")
         neighbors = []
         try:  # Phase 4, best effort: FortiOS 7.x only, and only where LLDP reception is on
-            neighbors = nbr_fortios.build_neighbors(self._get(nbr_fortios.PATH))
+            neighbors = nbr_fortios.build_neighbors(merge_vdoms(self._get(nbr_fortios.PATH)))
         except DriverError:
             pass
         except Exception as e:  # noqa: BLE001
diff --git a/collector/topoforge_collector/runner.py b/collector/topoforge_collector/runner.py
index 2ad7621..09c15b1 100644
--- a/collector/topoforge_collector/runner.py
+++ b/collector/topoforge_collector/runner.py
@@ -30,6 +30,9 @@ def _primary_driver(driver: str, host: str, cred: Credential | None, platform_hi
         return FortiGateDriver(host, cred, timeout)
     if cred.kind == "ssh":
         platform = driver if driver in NETMIKO_TYPES else platform_hint
+        if platform == "fortios" or driver == "fortigate":
+            raise DriverError("This is a FortiGate: TopoForge reads FortiGates through the REST API, not SSH. "
+                              "Give the target an API token credential (driver fortigate)")
         if platform not in NETMIKO_TYPES:
             raise DriverError("Cannot pick an SSH platform: set the target driver (ios/nxos/junos) or add an SNMP credential")
         return SshCliDriver(host, cred, platform, timeout)
diff --git a/frontend/src/components/modals/DiscoveryModal.jsx b/frontend/src/components/modals/DiscoveryModal.jsx
index c969815..4142430 100644
--- a/frontend/src/components/modals/DiscoveryModal.jsx
+++ b/frontend/src/components/modals/DiscoveryModal.jsx
@@ -18,7 +18,11 @@ import {
   GitPullRequestArrow,
   Link2,
   Search,
-  PackagePlus
+  PackagePlus,
+  Check,
+  Wand2,
+  ChevronDown,
+  ChevronRight
 } from 'lucide-react';
 import { apiFetch } from '../../api/client';
 import InventoryTab from './InventoryTab';
@@ -414,6 +418,150 @@ function ProbeResult({ job }) {
   );
 }
 
+/** 8.2.0: credentials and driver by brand, and the preview of what they change on the targets */
+function BrandRules({ credentials, activeSite, onToast, reload }) {
+  const [open, setOpen] = useState(false);
+  const [data, setData] = useState(null);
+  const [draft, setDraft] = useState(null);
+  const [preview, setPreview] = useState(null);
+  const [pick, setPick] = useState({});
+  const [busy, setBusy] = useState(false);
+  const [scope, setScope] = useState('site');
+
+  useEffect(() => {
+    api('/credential-rules').then((d) => { setData(d); setDraft(d); }).catch((e) => onToast?.(e.message, 'error'));
+  }, [onToast]);
+  if (!data || !draft) return null;
+  const dirty = JSON.stringify(data) !== JSON.stringify(draft);
+  const ruleCount = Object.values(data.rules).filter((r) => r.credentialId || r.snmpCredentialId).length;
+  const setRule = (d, k, v) => setDraft({ ...draft, rules: { ...draft.rules, [d]: { ...draft.rules[d], [k]: v || null } } });
+  const save = async () => {
+    setBusy(true);
+    try {
+      const d = await api('/credential-rules', { method: 'PUT', body: { rules: draft.rules, applyOnImport: draft.applyOnImport } });
+      setData(d);
+      setDraft(d);
+      onToast?.('Brand rules saved', 'success');
+    } catch (e) {
+      onToast?.(e.message, 'error');
+    } finally {
+      setBusy(false);
+    }
+  };
+  const loadPreview = async () => {
+    setBusy(true);
+    try {
+      const p = await api('/credential-rules/plan', { method: 'POST', body: { siteId: scope === 'site' && activeSite ? activeSite.id : null } });
+      setPreview(p);
+      setPick(Object.fromEntries(p.rows.filter((x) => x.changes.length && !x.problem).map((x) => [x.targetId, true])));
+    } catch (e) {
+      onToast?.(e.message, 'error');
+    } finally {
+      setBusy(false);
+    }
+  };
+  const applyPicked = async () => {
+    const ids = Object.keys(pick).filter((k) => pick[k]);
+    if (!ids.length) return;
+    setBusy(true);
+    try {
+      const r = await api('/credential-rules/apply', { method: 'POST', body: { targetIds: ids } });
+      onToast?.(`${r.changed} target(s) updated${r.errors.length ? ` · ${r.errors.length} error(s)` : ''}`, r.errors.length ? 'error' : 'success');
+      if (r.errors.length) onToast?.(r.errors.slice(0, 3).join(' | '), 'error');
+      setPreview(null);
+      reload();
+    } catch (e) {
+      onToast?.(e.message, 'error');
+    } finally {
+      setBusy(false);
+    }
+  };
+  const credOptions = (kind) => credentials.filter((c) => (kind === 'snmp' ? c.kind.startsWith('snmp') : c.kind === kind));
+  const show = (o) => `${DRIVER_LABELS[o.driver] || o.driver}${o.credentialName ? ` · ${o.credentialName}` : ''}${o.snmpCredentialName ? ` · ${o.snmpCredentialName}` : ''}`;
+
+  return (
+    <div className="rounded-xl bg-[#1e1e22] border border-neutral-800" data-testid="brand-rules">
+      <button type="button" onClick={() => setOpen(!open)} className="w-full flex items-center gap-2 px-3 py-2.5 text-xs text-neutral-200">
+        {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
+        <KeyRound className="w-3.5 h-3.5 text-neutral-400" /> Credentials by brand
+        <span className="ml-auto text-[10px] text-neutral-400">{ruleCount ? `${ruleCount} brand rule(s)` : <span className="text-amber-300">no rules: every target uses the credential given to it</span>}</span>
+      </button>
+      {open && (
+        <div className="px-3 pb-3 space-y-3 text-xs">
+          <p className="text-[11px] text-neutral-400">
+            The brand of a target comes from its NetBox device (platform, else manufacturer and model), else from what the collector read.
+            FortiGates are read through the REST API (API token); Cisco and Juniper through SSH.
+          </p>
+          <table className="w-full text-[11px]">
+            <thead className="text-neutral-500 text-left"><tr><th className="font-normal py-1">Brand / driver</th><th className="font-normal">Primary credential</th><th className="font-normal">SNMP credential</th></tr></thead>
+            <tbody>
+              {Object.keys(draft.rules).map((d) => (
+                <tr key={d} className="border-t border-neutral-800">
+                  <td className="py-1.5 pr-2 text-neutral-200">{data.labels[d]}</td>
+                  <td className="py-1.5 pr-2">
+                    <select className={inputCls} value={draft.rules[d].credentialId || ''} onChange={(e) => setRule(d, 'credentialId', e.target.value)} data-testid={`rule-${d}-primary`}>
+                      <option value="">— keep the target's —</option>
+                      {credOptions(data.primaryKind[d]).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
+                    </select>
+                    {!credOptions(data.primaryKind[d]).length && <div className="text-[10px] text-amber-300 mt-0.5">No {data.primaryKind[d] === 'ssh' ? 'SSH' : 'API token'} credential yet (Credentials tab)</div>}
+                  </td>
+                  <td className="py-1.5">
+                    <select className={inputCls} value={draft.rules[d].snmpCredentialId || ''} onChange={(e) => setRule(d, 'snmpCredentialId', e.target.value)}>
+                      <option value="">— keep the target's —</option>
+                      {credOptions('snmp').map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
+                    </select>
+                  </td>
+                </tr>
+              ))}
+            </tbody>
+          </table>
+          <div className="flex items-center gap-2">
+            <label className="flex items-center gap-2 text-[11px] text-neutral-300">
+              <input type="checkbox" checked={draft.applyOnImport} onChange={(e) => setDraft({ ...draft, applyOnImport: e.target.checked })} /> Use these rules when importing a site
+            </label>
+            <button type="button" className={`${btnCls} bg-violet-600 hover:bg-violet-500 text-white ml-auto`} disabled={!dirty || busy} onClick={save}><Save className="w-3.5 h-3.5" /> Save rules</button>
+            <select className={`${inputCls} !w-auto`} value={scope} onChange={(e) => setScope(e.target.value)}>
+              {activeSite && <option value="site">Targets of {activeSite.name}</option>}
+              <option value="all">All targets</option>
+            </select>
+            <button type="button" className={`${btnCls} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`} disabled={dirty || busy} title={dirty ? 'Save the rules first' : ''} onClick={loadPreview}>
+              {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Wand2 className="w-3.5 h-3.5" />} Preview on targets
+            </button>
+          </div>
+          {preview && (
+            <div className="rounded-lg border border-neutral-800" data-testid="rules-preview">
+              {preview.netboxError && <div className="px-3 py-2 text-[11px] text-amber-300">NetBox could not be read ({preview.netboxError}); brands come only from what the collector read.</div>}
+              <table className="w-full text-[11px]">
+                <thead className="text-neutral-500 text-left bg-[#1b1b1e]"><tr><th className="w-8" /><th className="font-normal py-1.5">Target</th><th className="font-normal">Brand</th><th className="font-normal">Now</th><th className="font-normal">After</th></tr></thead>
+                <tbody>
+                  {preview.rows.map((x) => (
+                    <tr key={x.targetId} className="border-t border-neutral-800 align-top" data-testid="rules-row">
+                      <td className="py-1.5 pl-2"><input type="checkbox" disabled={!x.changes.length} checked={Boolean(pick[x.targetId])} onChange={(e) => setPick({ ...pick, [x.targetId]: e.target.checked })} /></td>
+                      <td className="py-1.5 pr-2"><div className="text-neutral-100">{x.name}</div><div className="text-neutral-500 font-mono">{x.mgmtIp}</div></td>
+                      <td className="py-1.5 pr-2 text-neutral-300">{x.brand || '–'}<div className="text-neutral-500">{x.detected ? `→ ${DRIVER_LABELS[x.detected]} (${x.by})` : x.by}</div></td>
+                      <td className="py-1.5 pr-2 text-neutral-400">{show(x.from)}</td>
+                      <td className="py-1.5 pr-2">
+                        {x.changes.length ? <span className="text-emerald-300">{show(x.to)}</span> : <span className="text-neutral-500">no change</span>}
+                        {x.problem && <div className="text-amber-300">{x.problem}</div>}
+                      </td>
+                    </tr>
+                  ))}
+                </tbody>
+              </table>
+              <div className="flex justify-end gap-2 px-3 py-2 border-t border-neutral-800">
+                <button type="button" className={`${btnCls} text-neutral-300 hover:bg-neutral-800`} onClick={() => setPreview(null)}>Close</button>
+                <button type="button" className={`${btnCls} bg-violet-600 hover:bg-violet-500 text-white`} disabled={busy || !Object.values(pick).some(Boolean)} onClick={applyPicked}>
+                  <Check className="w-3.5 h-3.5" /> Apply to {Object.values(pick).filter(Boolean).length} target(s)
+                </button>
+              </div>
+            </div>
+          )}
+        </div>
+      )}
+    </div>
+  );
+}
+
 function TargetsTab({ targets, credentials, activeSite, reload, onToast }) {
   const [editing, setEditing] = useState(null);
   const [probing, setProbing] = useState({}); // targetId -> job
@@ -469,7 +617,7 @@ function TargetsTab({ targets, credentials, activeSite, reload, onToast }) {
   const importSite = async () => {
     try {
       const r = await api(`/targets/import-site/${activeSite.id}`, { method: 'POST', body: importCreds });
-      onToast?.(`Imported ${r.created} target(s) from ${r.site}${r.linked ? `, linked ${r.linked} existing target(s) to NetBox` : ''}${r.skipped ? `, ${r.skipped} already existed` : ''}`, 'success');
+      onToast?.(`Imported ${r.created} target(s) from ${r.site}${r.ruled ? `, driver and credentials of ${r.ruled} set by brand` : ''}${r.linked ? `, linked ${r.linked} existing target(s) to NetBox` : ''}${r.skipped ? `, ${r.skipped} already existed` : ''}`, 'success');
       if (r.errors?.length) onToast?.(r.errors.slice(0, 3).join(' | '), 'error');
       setImporting(false);
       reload();
@@ -499,9 +647,11 @@ function TargetsTab({ targets, credentials, activeSite, reload, onToast }) {
         </div>
       </div>
 
+      <BrandRules credentials={credentials} activeSite={activeSite} onToast={onToast} reload={reload} />
+
       {importing && (
         <div className="p-3.5 rounded-xl bg-[#1e1e22] border border-sky-500/30 space-y-2.5">
-          <p className="text-[11px] text-neutral-300">Create a target for every device of <b>{activeSite.name}</b> that has a NetBox primary IP, using:</p>
+          <p className="text-[11px] text-neutral-300">Create a target for every device of <b>{activeSite.name}</b> that has a NetBox primary IP, using these defaults (the brand rules, when set, then choose driver and credentials per device):</p>
           <div className="grid grid-cols-3 gap-2.5">
             <select className={inputCls} value={importCreds.driver} onChange={(e) => setImportCreds({ ...importCreds, driver: e.target.value })}>
               {Object.entries(DRIVER_LABELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
PATCH_EOF

echo "==> Dry run..."
if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git apply --whitespace=nowarn --check "$PATCH_FILE"; MODE=git
else
  command -v patch >/dev/null 2>&1 || { echo "ERROR: install 'patch' (sudo apt install patch)." >&2; exit 1; }
  patch -p1 --dry-run --forward < "$PATCH_FILE" >/dev/null; MODE=patch
fi
echo "    OK"

mkdir -p "$BACKUP_DIR"
for f in "${FILES[@]}" backend/package.json backend/package-lock.json frontend/package.json frontend/package-lock.json CHANGELOG.md; do
  [[ -f "$f" ]] || continue
  mkdir -p "$BACKUP_DIR/$(dirname "$f")"; cp -p "$f" "$BACKUP_DIR/$f"
done
echo "==> Applying patch (backup: $BACKUP_DIR)"
if [[ $MODE == git ]]; then git apply --whitespace=nowarn "$PATCH_FILE"; else patch -p1 --forward --no-backup-if-mismatch < "$PATCH_FILE" >/dev/null; fi

echo "==> Syntax check (backend)"
for f in backend/modules/discovery/*.js; do node --check "$f"; done
echo "    OK"
echo "==> Self-tests"
node backend/modules/discovery/credrules.detect.test.js | tail -1
node backend/modules/discovery/vlan.range.test.js | tail -1
node backend/modules/discovery/newdevices.classify.test.js | tail -1
node backend/modules/discovery/neighbors.compare.test.js | tail -1
node backend/modules/discovery/link.compare.test.js | tail -1
node backend/modules/discovery/interfaces.compare.test.js | tail -1
node backend/modules/discovery/changeset.plan.test.js | tail -1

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
else
  echo "    python3 not found: collector syntax not checked."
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
- Device Discovery: credentials and driver by brand (Cisco IOS, Cisco NX-OS, Juniper, FortiGate), from
  the NetBox platform / manufacturer / model or what the collector read; preview and apply on targets,
  used by Import site.

### Fixed
- FortiGate: interfaces of every VDOM are read (the read crashed on FortiGates with VDOMs); a
  VDOM-limited API admin falls back to its own VDOM; FortiGates are never reached through a proxy;
  clear errors for token, trusted hosts, profile, port and SSH credentials. Collector 0.5.2.
- Targets: a driver chosen by hand must get the kind of credential it can use.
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

 1) Deploy frontend, restart backend and collector (collector goes to 0.5.2)
      sudo cp -r frontend/dist/. /var/www/topoforge/
      sudo systemctl restart topoforge topoforge-collector
    Collector on another (offline) server: run this script there too, or copy collector/ over.

 2) On each FortiGate: System > Administrators > Create New > REST API Admin
      - Administrator profile: read-only (or a profile with read access to System, Network, Router)
      - Trusted Hosts: the IP of the server the collector runs on
      - VDOMs: every VDOM you want read (or a global admin)
      - copy the token it shows once
    The admin HTTPS port: System > Settings > Administration Settings (443 unless changed).

 3) Device Discovery > Credentials > New > API token: the token, Port = that HTTPS port,
    "verify TLS" off unless the FortiGate has a trusted certificate.

 4) Targets > Credentials by brand: SSH credential for Cisco IOS, Cisco NX-OS and Juniper,
    the API token for FortiGate > Save rules > Preview on targets > Apply.
    Then Test a FortiGate target, or Inventory > Re-read devices.

 5) Commit and push
      git add -A
      git status --short | grep -Ei "\.db$|\.db-|\.sqlite|\.env$|patch-backup|dist/|wheels/|\.venv/" || echo clean
      git commit -m "Stage 3: credentials and driver by brand, FortiGate API fixes (8.2.0)"
      git tag -a v8.2.0 -m "TopoForge 8.2.0"
      git pull --rebase origin main && git push origin main --follow-tags

Rollback: copy the 6 files back from the backup folder, delete backend/modules/discovery/credrules.*,
collector/tests/test_fortigate_api.py, rebuild, restart both services. Targets keep the drivers and
credentials the rules gave them.
MSG
