#!/usr/bin/env bash
# TopoForge 8.0.0 - Device Discovery Phase 5: new devices (not in NetBox yet), with approval
#
#  Sources   One inbox ("New devices" tab), one row per real device (serial, else IP, else name):
#              LLDP/CDP neighbours  every neighbour of a linked target that is not a NetBox device,
#                                   read after each inventory run (crawl: approved devices become
#                                   targets, their neighbours show up next run, up to N hops; default 3)
#              Subnet sweep         collector 0.5.0: ping, then TCP 22/443 (optional), then SNMP
#                                   sysName/sysDescr/sysObjectID with the chosen SNMP credentials.
#                                   Only inside the admin's allowed subnets, at most /22 per sweep,
#                                   rate limited (default 50 packets/s). NetBox addresses are skipped.
#              Unknown targets      targets that answer but match no NetBox device
#            All kinds are listed (switch, router, firewall, AP, phone, server, other) with filters.
#  Approve   Create in NetBox: name, site, role, device type (or a new type), platform and serial
#            are suggested and editable. Needs "Allow writing to NetBox". Refused if NetBox already
#            has the name at that site or the serial. Then (optional) a target with the chosen
#            credentials, only if the IP is inside an allowed subnet, and an inventory run, so
#            Phases 1-4 propose its interfaces, IPs and cables as change sets.
#            Ignore = never listed again (Ignored tab, can go back). Probe = SNMP ask one address.
#  Audit     DISCOVERY_DEVICE_CREATE for every device created.
#  Version   backend + frontend 8.0.0 + CHANGELOG.md entry; collector 0.5.0 (new capability "sweep").
#            DB: two new tables (discovery_candidates, discovery_sweeps) + targets.crawl_depth,
#            created automatically on start. No new packages.
#
# Requires: topoforge-discovery-fixes.sh applied (7.3.2: backend/modules/discovery/netboxLookup.js).
# Usage:    cd ~/topoforge-app && bash topoforge-discovery-phase5.sh
set -euo pipefail
cd "${1:-$(pwd)}"
NEW_VERSION="8.0.0"

[[ -f backend/server.js && -d frontend/src && -d collector/topoforge_collector ]] || { echo "ERROR: run from topoforge-app root." >&2; exit 1; }
[[ -f backend/modules/discovery/netboxLookup.js ]] \
  || { echo "ERROR: apply topoforge-discovery-fixes.sh (7.3.2) first (netboxLookup.js missing)." >&2; exit 1; }
if [[ -f backend/modules/discovery/newdevices.service.js ]]; then echo "Already applied (newdevices.service.js exists)."; exit 0; fi

BACKUP_DIR=".patch-backup-phase5-$(date +%Y%m%d-%H%M%S)"
FILES=(backend/modules/discovery/changeset.service.js
       backend/modules/discovery/discovery.db.js
       backend/modules/discovery/discovery.routes.js
       backend/modules/discovery/discovery.service.js
       backend/modules/discovery/inventory.service.js
       backend/modules/discovery/neighbors.compare.js
       collector/topoforge_collector/__init__.py
       collector/topoforge_collector/client.py
       collector/topoforge_collector/main.py
       frontend/src/components/modals/DiscoveryModal.jsx)
PATCH_FILE="$(mktemp)"
trap 'rm -f -- "$PATCH_FILE"' EXIT
cat > "$PATCH_FILE" <<'PATCH_EOF'
diff --git a/backend/modules/discovery/changeset.service.js b/backend/modules/discovery/changeset.service.js
index 659af86..ce914b9 100644
--- a/backend/modules/discovery/changeset.service.js
+++ b/backend/modules/discovery/changeset.service.js
@@ -619,4 +619,4 @@ async function applyChangeset(id, user = {}) {
   return { ...getChangeset(id), stoppedBy, heldBack };
 }
 
-module.exports = { getPolicies, updatePolicies, createChangeset, getChangeset, listChangesets, decide, discard, applyChangeset, applyOne, Stale, Blocked };
+module.exports = { getPolicies, updatePolicies, createChangeset, getChangeset, listChangesets, decide, discard, applyChangeset, applyOne, Stale, Blocked, createDevice, ensureDeviceType };
diff --git a/backend/modules/discovery/discovery.db.js b/backend/modules/discovery/discovery.db.js
index bf48983..dedb454 100644
--- a/backend/modules/discovery/discovery.db.js
+++ b/backend/modules/discovery/discovery.db.js
@@ -123,6 +123,70 @@ db.exec(`
   );
   CREATE INDEX IF NOT EXISTS idx_discovery_changes_set ON discovery_changes(changeset_id, seq);
 `);
+// Phase 5: devices that are not in NetBox yet (from LLDP/CDP neighbours, subnet sweeps and unlinked targets)
+db.exec(`
+  CREATE TABLE IF NOT EXISTS discovery_candidates (
+    id TEXT PRIMARY KEY,
+    key TEXT NOT NULL UNIQUE,            -- sn:SERIAL | ip:A.B.C.D | name:host
+    ip TEXT DEFAULT '',
+    name TEXT DEFAULT '',
+    vendor TEXT DEFAULT '',
+    platform TEXT DEFAULT '',
+    model TEXT DEFAULT '',
+    serial TEXT DEFAULT '',
+    os_version TEXT DEFAULT '',
+    sys_object_id TEXT DEFAULT '',
+    sys_descr TEXT DEFAULT '',
+    caps_json TEXT DEFAULT '[]',
+    category TEXT NOT NULL DEFAULT 'other',
+    source TEXT NOT NULL CHECK (source IN ('neighbor', 'sweep', 'target')),
+    found_via TEXT DEFAULT '',
+    source_target_id TEXT,
+    source_netbox_device_id INTEGER,
+    site_id TEXT,
+    depth INTEGER NOT NULL DEFAULT 1,
+    snmp_credential_id TEXT,
+    status TEXT NOT NULL CHECK (status IN ('pending', 'ignored', 'created', 'failed')),
+    netbox_device_id INTEGER,
+    target_id TEXT,
+    result TEXT DEFAULT '',
+    decided_by TEXT DEFAULT '',
+    decided_at INTEGER,
+    first_seen INTEGER NOT NULL,
+    last_seen INTEGER NOT NULL,
+    seen_count INTEGER NOT NULL DEFAULT 1
+  );
+  CREATE INDEX IF NOT EXISTS idx_discovery_candidates_status ON discovery_candidates(status, last_seen);
+
+  CREATE TABLE IF NOT EXISTS discovery_sweeps (
+    id TEXT PRIMARY KEY,
+    cidr TEXT NOT NULL,
+    site_id TEXT,
+    candidate_id TEXT,                   -- set when the sweep is a one-address probe of a candidate
+    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
+    requested_by TEXT DEFAULT '',
+    attempts INTEGER NOT NULL DEFAULT 0,
+    lease_owner TEXT DEFAULT '',
+    lease_until INTEGER,
+    error TEXT DEFAULT '',
+    scanned INTEGER NOT NULL DEFAULT 0,
+    alive INTEGER NOT NULL DEFAULT 0,
+    snmp INTEGER NOT NULL DEFAULT 0,
+    added INTEGER NOT NULL DEFAULT 0,
+    result_json TEXT,
+    created_at INTEGER NOT NULL,
+    started_at INTEGER,
+    finished_at INTEGER
+  );
+  CREATE INDEX IF NOT EXISTS idx_discovery_sweeps_status ON discovery_sweeps(status, created_at);
+`);
+try {
+  db.exec('ALTER TABLE discovery_targets ADD COLUMN crawl_depth INTEGER NOT NULL DEFAULT 0');
+} catch (err) {
+  if (!/duplicate column/i.test(err.message)) throw err;
+}
+db.prepare("UPDATE discovery_sweeps SET status = 'queued', lease_owner = '', lease_until = NULL WHERE status = 'running'").run();
+
 // a crash or restart during apply leaves 'applying': nothing is running any more
 db.prepare("UPDATE discovery_changesets SET status = 'partial' WHERE status = 'applying'").run();
 
diff --git a/backend/modules/discovery/discovery.routes.js b/backend/modules/discovery/discovery.routes.js
index 3b3437a..2dfda18 100644
--- a/backend/modules/discovery/discovery.routes.js
+++ b/backend/modules/discovery/discovery.routes.js
@@ -5,6 +5,7 @@ const { getOrCreateConfigSecret } = require('../../services/crypto.service');
 const svc = require('./discovery.service');
 const inventory = require('./inventory.service');
 const { searchNetboxDevices } = require('./netboxLookup');
+const newdev = require('./newdevices.service');
 
 // ------------------------------------------------------------------ admin API (/api/discovery)
 const router = express.Router();
@@ -80,6 +81,42 @@ router.post('/changesets/:id/apply', wrapAsync((req) =>
   changesets.applyChangeset(req.params.id, { username: req.user?.username, role: req.user?.role, ip: req.ip })
 ));
 
+// ---- Phase 5: new devices (inbox, allowed subnets, sweeps, approval)
+const who = (req) => ({ username: req.user?.username, role: req.user?.role, ip: req.ip });
+router.get('/newdevices/scope', wrap(() => newdev.getScope()));
+router.put('/newdevices/scope', wrap((req) => newdev.updateScope(req.body || {})));
+router.get('/newdevices/candidates', wrap((req) => newdev.listCandidates(req.query.status || 'pending')));
+router.post('/newdevices/candidates/:id/ignore', wrap((req) => newdev.setStatus(req.params.id, 'ignored', req.user?.username)));
+router.post('/newdevices/candidates/:id/unignore', wrap((req) => newdev.setStatus(req.params.id, 'pending', req.user?.username)));
+router.post('/newdevices/candidates/:id/probe', wrap((req) => newdev.probeCandidate(req.params.id, req.user?.username)));
+router.get('/newdevices/candidates/:id/suggest', wrapAsync(async (req) => {
+  try {
+    return await newdev.suggest(req.params.id);
+  } catch (err) {
+    if (err instanceof svc.DiscoveryError) throw err;
+    throw new svc.DiscoveryError(`NetBox read failed: ${err.message}`, 502);
+  }
+}));
+router.post('/newdevices/candidates/:id/approve', wrapAsync(async (req) => {
+  try {
+    return await newdev.approve(req.params.id, req.body || {}, who(req));
+  } catch (err) {
+    if (err instanceof svc.DiscoveryError) throw err;
+    throw new svc.DiscoveryError(`NetBox error: ${err.message}`, 502);
+  }
+}));
+router.get('/newdevices/netbox-options', wrapAsync(async (req) => {
+  try {
+    return await newdev.netboxOptions({ refresh: req.query.refresh === '1' });
+  } catch (err) {
+    throw new svc.DiscoveryError(`NetBox read failed: ${err.message}`, 502);
+  }
+}));
+router.get('/newdevices/sweeps', wrap((req) => newdev.listSweeps(req.query.limit)));
+router.get('/newdevices/sweeps/:id', wrap((req) => newdev.getSweep(req.params.id)));
+router.post('/newdevices/sweeps', wrap((req) => newdev.startSweep({ cidr: req.body?.cidr, siteId: req.body?.siteId }, req.user?.username)));
+router.post('/newdevices/sweeps/:id/cancel', wrap((req) => newdev.cancelSweep(req.params.id)));
+
 router.get('/jobs', wrap((req) => svc.listJobs({ targetId: req.query.targetId, limit: req.query.limit })));
 router.get('/jobs/:id', wrap((req) => {
   const job = svc.getJob(req.params.id, { withResult: true });
@@ -125,7 +162,10 @@ collectorRouter.post('/lease', (req, res) => {
   if (!collectorId) return res.status(400).json({ error: 'collector_id required' });
   const caps = Array.isArray(req.body?.capabilities) ? req.body.capabilities.map(String) : [];
   svc.touchCollector(collectorId, req.body?.version, caps);
-  return res.json({ job_payload: svc.leaseJob(collectorId, caps) });
+  let payload = svc.leaseJob(collectorId, caps);
+  // Phase 5: device jobs first, then a subnet sweep (collector >= 0.5.0 advertises "sweep")
+  if (!payload && caps.includes('sweep')) payload = newdev.leaseSweep(collectorId);
+  return res.json({ job_payload: payload });
 });
 
 collectorRouter.post('/jobs/:id/result', (req, res) => {
@@ -145,4 +185,21 @@ collectorRouter.post('/jobs/:id/result', (req, res) => {
   }
 });
 
+collectorRouter.post('/sweeps/:id/result', async (req, res) => {
+  try {
+    const collectorId = String(req.body?.collector_id || '');
+    svc.touchCollector(collectorId);
+    const sweep = await newdev.completeSweep(req.params.id, collectorId, {
+      status: req.body?.status === 'done' ? 'done' : 'failed',
+      data: req.body?.data,
+      error: req.body?.error
+    });
+    res.json({ success: true, status: sweep.status });
+  } catch (err) {
+    const status = err instanceof svc.DiscoveryError ? err.status : 500;
+    if (status === 500) console.error('[Discovery] sweep result', err);
+    res.status(status).json({ error: err.message });
+  }
+});
+
 module.exports = { router, collectorRouter };
diff --git a/backend/modules/discovery/discovery.service.js b/backend/modules/discovery/discovery.service.js
index 379b9a0..8797eae 100644
--- a/backend/modules/discovery/discovery.service.js
+++ b/backend/modules/discovery/discovery.service.js
@@ -493,7 +493,9 @@ function getStatus() {
     drivers: DRIVERS,
     credentialKinds: CREDENTIAL_KINDS,
     // Phase 1 needs a collector that advertises "facts" (collector >= 0.2.0)
-    inventorySupported: online.some((c) => (c.capabilities || []).includes('facts'))
+    inventorySupported: online.some((c) => (c.capabilities || []).includes('facts')),
+    // Phase 5 subnet sweeps need collector >= 0.5.0
+    sweepSupported: online.some((c) => (c.capabilities || []).includes('sweep'))
   };
 }
 
@@ -513,5 +515,7 @@ module.exports = {
   completeJob,
   touchCollector,
   getStatus,
-  onJobsFinished
+  onJobsFinished,
+  credentialForCollector,
+  collectorsOnline: () => [...collectorSeen.values()].filter((c) => Date.now() - c.lastSeenAt < 60000)
 };
diff --git a/backend/modules/discovery/inventory.service.js b/backend/modules/discovery/inventory.service.js
index 9a8ae2c..3df6108 100644
--- a/backend/modules/discovery/inventory.service.js
+++ b/backend/modules/discovery/inventory.service.js
@@ -59,7 +59,11 @@ function finishRunIfComplete(runId) {
        WHERE rj.run_id = ? AND j.status IN ('queued', 'running')`
     )
     .get(runId).c;
-  if (open === 0) db.prepare("UPDATE discovery_runs SET status = 'done', finished_at = ? WHERE id = ?").run(now(), runId);
+  if (open === 0) {
+    db.prepare("UPDATE discovery_runs SET status = 'done', finished_at = ? WHERE id = ?").run(now(), runId);
+    // Phase 5: build (and cache) the report now, so neighbours and unknown targets reach the new-devices inbox
+    setImmediate(() => buildReport(runId).catch((err) => console.error('[Discovery] report after run:', err.message)));
+  }
 }
 
 /** Called after every job result: closes runs whose last job just finished. */
@@ -422,6 +426,11 @@ async function buildReport(runId, { refresh = false } = {}) {
   };
   // cache only complete reports of finished runs; partial or NetBox-failed reports are rebuilt on demand
   if (runRow.status !== 'running' && !netboxError) {
+    try {
+      report.newDevices = require('./newdevices.service').ingestReport(items, rows);
+    } catch (err) {
+      console.error('[Discovery] new-devices inbox:', err.message);
+    }
     db.prepare('UPDATE discovery_runs SET report_json = ?, report_at = ? WHERE id = ?').run(JSON.stringify(report), report.generatedAt, runId);
   }
   return report;
diff --git a/backend/modules/discovery/neighbors.compare.js b/backend/modules/discovery/neighbors.compare.js
index d9feb4c..5622f06 100644
--- a/backend/modules/discovery/neighbors.compare.js
+++ b/backend/modules/discovery/neighbors.compare.js
@@ -91,9 +91,12 @@ function compareNeighbors({ facts, owners, ifacesByDevice, remote }) {
   let matched = 0;
   const seenKeys = new Set();
   const reportedShared = new Set();
+  const notInNetbox = [];
   for (const nb of facts.neighbors || []) {
     const who = nb.remote_name || nb.remote_mgmt_ip || nb.remote_chassis_id || '?';
     const base = { local: nb.local_if, remote: who, remoteIf: nb.remote_if || null, protocol: nb.protocol };
+    // Phase 5: every neighbour that is not a NetBox device, whatever the state of the ports
+    if (!remoteDevice(nb) && !notInNetbox.some((x) => x.remote === who)) notInNetbox.push({ ...base, mgmtIp: nb.remote_mgmt_ip || null, platform: nb.remote_platform || null });
     const others = perPort.get(lc(nb.local_if));
     if (others.size > 1) {
       if (!reportedShared.has(lc(nb.local_if))) {
@@ -165,7 +168,8 @@ function compareNeighbors({ facts, owners, ifacesByDevice, remote }) {
     conflict: count('conflict'),
     unknown: unresolved.filter((u) => u.code === 'remote_unknown').length,
     items,
-    unresolved
+    unresolved,
+    notInNetbox
   };
 }
 
diff --git a/backend/modules/discovery/newdevices.classify.js b/backend/modules/discovery/newdevices.classify.js
new file mode 100644
index 0000000..f12a74a
--- /dev/null
+++ b/backend/modules/discovery/newdevices.classify.js
@@ -0,0 +1,206 @@
+/**
+ * Phase 5 helpers (pure, no I/O): subnets, candidate identity, device category and
+ * suggestions for a new NetBox device (site, role, device type, platform).
+ */
+
+// ------------------------------------------------------------------ IPv4 / CIDR
+const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
+const ipToInt = (ip) => ip.split('.').reduce((a, o) => a * 256 + Number(o), 0);
+const intToIp = (n) => [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join('.');
+
+/** "10.1.2.0/24" -> { cidr, network, prefix, first, last, size }  (host bits are cleared) */
+function parseCidr(text) {
+  const m = String(text || '').trim().match(/^(\d+\.\d+\.\d+\.\d+)(?:\/(\d{1,2}))?$/);
+  if (!m || !IPV4.test(m[1])) return null;
+  const prefix = m[2] === undefined ? 32 : Number(m[2]);
+  if (prefix < 8 || prefix > 32) return null;
+  const size = 2 ** (32 - prefix);
+  const network = Math.floor(ipToInt(m[1]) / size) * size;
+  return { cidr: `${intToIp(network)}/${prefix}`, network, prefix, first: network, last: network + size - 1, size };
+}
+
+function ipInCidr(ip, cidr) {
+  const c = typeof cidr === 'string' ? parseCidr(cidr) : cidr;
+  if (!c || !IPV4.test(String(ip || ''))) return false;
+  const n = ipToInt(ip);
+  return n >= c.first && n <= c.last;
+}
+
+/** inner is fully inside outer */
+function cidrWithin(inner, outer) {
+  const a = typeof inner === 'string' ? parseCidr(inner) : inner;
+  const b = typeof outer === 'string' ? parseCidr(outer) : outer;
+  return Boolean(a && b && a.first >= b.first && a.last <= b.last);
+}
+
+/** host addresses a sweep touches (network/broadcast skipped for /30 and larger) */
+function sweepHostCount(c) {
+  return c.prefix >= 31 ? c.size : c.size - 2;
+}
+
+const inScope = (ip, subnets) => (subnets || []).some((s) => ipInCidr(ip, s.cidr));
+const scopeOf = (ip, subnets) => (subnets || []).find((s) => ipInCidr(ip, s.cidr)) || null;
+
+// ------------------------------------------------------------------ identity
+const norm = (s) => String(s || '').trim();
+const shortName = (s) => norm(s).split('.')[0];
+
+/** one candidate per real device: serial, else management IP, else name */
+function candidateKey({ serial, ip, name }) {
+  if (norm(serial)) return `sn:${norm(serial).toUpperCase()}`;
+  if (IPV4.test(norm(ip))) return `ip:${norm(ip)}`;
+  if (norm(name)) return `name:${shortName(name).toLowerCase()}`;
+  return null;
+}
+
+// ------------------------------------------------------------------ vendor / platform from SNMP
+const ENTERPRISES = [
+  ['1.3.6.1.4.1.9.', 'Cisco'],
+  ['1.3.6.1.4.1.2636.', 'Juniper'],
+  ['1.3.6.1.4.1.12356.', 'Fortinet'],
+  ['1.3.6.1.4.1.11.', 'HPE'],
+  ['1.3.6.1.4.1.47196.', 'HPE Aruba'],
+  ['1.3.6.1.4.1.14823.', 'Aruba'],
+  ['1.3.6.1.4.1.25506.', 'H3C'],
+  ['1.3.6.1.4.1.2011.', 'Huawei'],
+  ['1.3.6.1.4.1.14988.', 'MikroTik'],
+  ['1.3.6.1.4.1.30065.', 'Arista'],
+  ['1.3.6.1.4.1.6876.', 'VMware'],
+  ['1.3.6.1.4.1.311.', 'Microsoft'],
+  ['1.3.6.1.4.1.8072.', 'Net-SNMP'],
+  ['1.3.6.1.4.1.674.', 'Dell'],
+  ['1.3.6.1.4.1.1916.', 'Extreme'],
+  ['1.3.6.1.4.1.41112.', 'Ubiquiti'],
+  ['1.3.6.1.4.1.3375.', 'F5'],
+  ['1.3.6.1.4.1.25461.', 'Palo Alto Networks'],
+  ['1.3.6.1.4.1.2620.', 'Check Point'],
+  ['1.3.6.1.4.1.5951.', 'Citrix']
+];
+
+function identifySnmp(sysObjectId, sysDescr) {
+  const oid = norm(sysObjectId).replace(/^\./, '');
+  const d = norm(sysDescr);
+  let vendor = null;
+  for (const [prefix, v] of ENTERPRISES) if (oid.startsWith(prefix)) vendor = v;
+  let platform = null;
+  if (/NX-OS/i.test(d) || oid.startsWith('1.3.6.1.4.1.9.12.3.')) platform = 'nxos';
+  else if (/Cisco IOS|IOS-XE|IOSXE/i.test(d)) platform = 'ios';
+  else if (/junos/i.test(d) || vendor === 'Juniper') platform = 'junos';
+  else if (/forti(gate|os)/i.test(d) || vendor === 'Fortinet') platform = 'fortios';
+  if (!vendor && platform) vendor = { nxos: 'Cisco', ios: 'Cisco', junos: 'Juniper', fortios: 'Fortinet' }[platform];
+  return { vendor, platform };
+}
+
+/** TopoForge collector driver that fits a platform guess */
+const driverFor = (platform) => ({ ios: 'ios', nxos: 'nxos', junos: 'junos', fortios: 'fortigate' }[platform] || 'auto');
+
+// ------------------------------------------------------------------ category
+const CATEGORIES = ['switch', 'router', 'firewall', 'ap', 'phone', 'server', 'other'];
+
+/**
+ * caps: LLDP/CDP capability words (any case), platformText: CDP platform / LLDP system description,
+ * sysObjectId / sysDescr: from SNMP.
+ */
+function categorize({ caps = [], platformText = '', sysObjectId = '', sysDescr = '', name = '' } = {}) {
+  const c = caps.map((x) => String(x).toLowerCase().replace(/[^a-z]/g, ''));
+  const text = `${platformText} ${sysDescr} ${name}`.toLowerCase();
+  const has = (...words) => words.some((w) => c.includes(w));
+  if (has('phone', 'telephone') || /\b(ip phone|sep[0-9a-f]{12}|polycom|yealink|cisco ip phone|avaya)\b/.test(text)) return 'phone';
+  if (has('wlanaccesspoint', 'wlan') || /\b(air-ap|air-cap|access point|aironet|catalyst 91\d\d|\bap\b|unifi|aruba ap|instant ap)/.test(text)) return 'ap';
+  if (/forti(gate|os)|palo alto|pan-os|asa\b|adaptive security|srx|check ?point|firepower/.test(text) || /^1\.3\.6\.1\.4\.1\.(12356|25461|2620)\./.test(sysObjectId)) return 'firewall';
+  if (has('bridge', 'switch', 'transbridge', 'sourceroutebridge', 'igmp') && !has('router')) return 'switch';
+  if (has('bridge', 'switch') && has('router')) return 'switch'; // L3 switch
+  if (has('router')) return 'router';
+  if (has('station', 'host') || /linux|windows|vmware|esxi|ubuntu|centos|red hat|server/.test(text)) return 'server';
+  if (/catalyst|nexus|switch|ex\d{4}|qfx|procurve|aruba \d{4}|cbs\d|sg\d{3}|c29\d\d|c3[5-8]\d\d|c9[2-5]00|n[3579]k/.test(text)) return 'switch';
+  if (/isr|asr|router|mx\d{2,3}|cisco\s?\d{4}\b/.test(text)) return 'router';
+  return 'other';
+}
+
+// ------------------------------------------------------------------ suggestions for the NetBox device
+// strong: the role is named after the category; weak: a role that usually holds such devices
+const ROLE_STRONG = {
+  switch: /switch/i,
+  router: /router/i,
+  firewall: /firewall/i,
+  ap: /access.?point|wireless|wifi|wlan|(^|[^a-z])ap([^a-z]|$)/i,
+  phone: /phone|voip|telephon/i,
+  server: /server/i,
+  other: /other|misc|generic|unknown/i
+};
+const ROLE_WEAK = {
+  switch: /distribution|core|aggregat|leaf|spine|(^|[^a-z])sw([^a-z]|$)|(^|[^a-z])l[23]([^a-z]|$)/i,
+  router: /wan|edge|border|(^|[^a-z])rtr([^a-z]|$)|gateway/i,
+  firewall: /(^|[^a-z])fw([^a-z]|$)|security|utm/i,
+  ap: /radio/i,
+  phone: /voice/i,
+  server: /host|hypervisor|compute|esx/i,
+  other: /^$/
+};
+
+/** roles: [{id, name, slug}] -> best role for the category, else the role of the device it was seen from */
+function guessRole(category, roles, fallbackRoleId = null) {
+  const list = roles || [];
+  for (const table of [ROLE_STRONG, ROLE_WEAK]) {
+    const re = table[category] || table.other;
+    const hit = list.find((r) => re.test(r.name) || re.test(r.slug || ''));
+    if (hit) return hit.id;
+  }
+  if (fallbackRoleId && list.some((r) => r.id === fallbackRoleId)) return fallbackRoleId;
+  return null;
+}
+
+const loose = (s) => norm(s).toLowerCase().replace(/[^a-z0-9]/g, '');
+
+/** types: [{id, model, part_number, slug}] -> id of the type matching the model, or null */
+function guessDeviceType(model, types) {
+  const m = loose(model);
+  if (!m) return null;
+  for (const key of ['part_number', 'model', 'slug']) {
+    const hits = (types || []).filter((t) => loose(t[key]) === m);
+    if (hits.length === 1) return hits[0].id;
+  }
+  // "cisco WS-C2960X-48TS-L" from CDP: the model may carry the vendor in front
+  const tail = (types || []).filter((t) => [t.part_number, t.model].some((v) => loose(v).length >= 4 && m.endsWith(loose(v))));
+  return tail.length === 1 ? tail[0].id : null;
+}
+
+/** platforms: [{id, name, slug}] */
+function guessPlatform(platform, platforms) {
+  if (!platform) return null;
+  const want = {
+    ios: /ios(?!.*(xr|nx))/i,
+    nxos: /nx-?os|nexus/i,
+    junos: /junos|juniper/i,
+    fortios: /forti/i
+  }[platform];
+  if (!want) return null;
+  const hits = (platforms || []).filter((p) => want.test(p.slug || '') || want.test(p.name || ''));
+  return hits.length ? hits[0].id : null;
+}
+
+/** NetBox device names are free text; keep them short and without the domain */
+function suggestName({ name, sysName, ip }) {
+  const n = shortName(name || sysName);
+  return n || (ip ? `new-${String(ip).replace(/\./g, '-')}` : '');
+}
+
+module.exports = {
+  IPV4,
+  parseCidr,
+  ipInCidr,
+  cidrWithin,
+  sweepHostCount,
+  inScope,
+  scopeOf,
+  candidateKey,
+  shortName,
+  identifySnmp,
+  driverFor,
+  CATEGORIES,
+  categorize,
+  guessRole,
+  guessDeviceType,
+  guessPlatform,
+  suggestName
+};
diff --git a/backend/modules/discovery/newdevices.classify.test.js b/backend/modules/discovery/newdevices.classify.test.js
new file mode 100644
index 0000000..3a6fe77
--- /dev/null
+++ b/backend/modules/discovery/newdevices.classify.test.js
@@ -0,0 +1,47 @@
+// Phase 5 pure helpers (node newdevices.classify.test.js)
+const C = require('./newdevices.classify');
+let pass = 0, fail = 0;
+const ok = (n, c, x) => { if (c) pass++; else { fail++; console.log('FAIL', n, JSON.stringify(x ?? '').slice(0, 300)); } };
+
+ok('parse cidr clears host bits', C.parseCidr('10.1.2.77/24')?.cidr === '10.1.2.0/24');
+ok('bare IP = /32', C.parseCidr('10.1.2.3')?.cidr === '10.1.2.3/32');
+ok('reject /4 and junk', !C.parseCidr('10.0.0.0/4') && !C.parseCidr('10.0.0/24') && !C.parseCidr('999.1.1.1/24'));
+ok('ip in cidr', C.ipInCidr('10.1.2.254', '10.1.2.0/24') && !C.ipInCidr('10.1.3.1', '10.1.2.0/24'));
+ok('cidr within', C.cidrWithin('10.1.2.0/26', '10.1.0.0/16') && !C.cidrWithin('10.0.0.0/8', '10.1.0.0/16'));
+ok('host count', C.sweepHostCount(C.parseCidr('10.0.0.0/22')) === 1022 && C.sweepHostCount(C.parseCidr('10.0.0.5/32')) === 1);
+const subnets = [{ cidr: '10.1.0.0/16', siteId: 's1' }];
+ok('scopeOf', C.scopeOf('10.1.9.9', subnets)?.siteId === 's1' && !C.inScope('172.16.0.1', subnets));
+
+ok('key prefers serial', C.candidateKey({ serial: 'foc1', ip: '10.0.0.1', name: 'x' }) === 'sn:FOC1');
+ok('key falls back to ip then short name', C.candidateKey({ ip: '10.0.0.1' }) === 'ip:10.0.0.1' && C.candidateKey({ name: 'SW-1.corp.local' }) === 'name:sw-1');
+ok('no key without data', C.candidateKey({}) === null);
+
+ok('identify nxos', C.identifySnmp('1.3.6.1.4.1.9.12.3.1.3.1812', 'Cisco NX-OS(tm) n9000').platform === 'nxos');
+ok('identify ios', C.identifySnmp('.1.3.6.1.4.1.9.1.1208', 'Cisco IOS Software, C2960X').platform === 'ios');
+ok('identify forti', JSON.stringify(C.identifySnmp('1.3.6.1.4.1.12356.101.1.1', 'FortiGate-100F')) === JSON.stringify({ vendor: 'Fortinet', platform: 'fortios' }));
+ok('identify unknown vendor', C.identifySnmp('1.3.6.1.4.1.14988.1', 'RouterOS').vendor === 'MikroTik');
+ok('driver for platform', C.driverFor('fortios') === 'fortigate' && C.driverFor(null) === 'auto');
+
+ok('cdp switch', C.categorize({ caps: ['Switch', 'IGMP'] }) === 'switch');
+ok('L3 switch stays switch', C.categorize({ caps: ['Router', 'Switch', 'IGMP'] }) === 'switch');
+ok('lldp router', C.categorize({ caps: ['Router'] }) === 'router');
+ok('phone', C.categorize({ caps: ['Host', 'Phone'], platformText: 'Cisco IP Phone 8841' }) === 'phone');
+ok('ap', C.categorize({ caps: ['WLAN Access Point'], platformText: 'cisco AIR-AP2802I-E-K9' }) === 'ap');
+ok('firewall by platform', C.categorize({ caps: ['Router'], platformText: 'FortiGate-60F' }) === 'firewall');
+ok('server', C.categorize({ caps: ['Station'], platformText: 'VMware ESXi 7.0' }) === 'server');
+ok('sweep only sysDescr', C.categorize({ sysDescr: 'Cisco IOS Software, C2960X Software', sysObjectId: '1.3.6.1.4.1.9.1.1208' }) === 'switch');
+ok('nothing -> other', C.categorize({}) === 'other');
+
+const roles = [{ id: 1, name: 'Core Switch', slug: 'core-switch' }, { id: 2, name: 'Firewall', slug: 'firewall' }, { id: 3, name: 'Wireless AP', slug: 'ap' }];
+ok('role by category', C.guessRole('switch', roles) === 1 && C.guessRole('firewall', roles) === 2 && C.guessRole('ap', roles) === 3);
+ok('role fallback to neighbour role', C.guessRole('phone', roles, 2) === 2 && C.guessRole('phone', roles, 99) === null);
+const types = [{ id: 10, model: 'Catalyst 2960X-48TS-L', part_number: 'WS-C2960X-48TS-L', slug: 'ws-c2960x-48ts-l' }, { id: 11, model: 'FortiGate 100F', part_number: 'FG-100F', slug: 'fg-100f' }];
+ok('type by part number', C.guessDeviceType('WS-C2960X-48TS-L', types) === 10);
+ok('type with vendor prefix', C.guessDeviceType('cisco WS-C2960X-48TS-L', types) === 10);
+ok('type unknown', C.guessDeviceType('C9300-48P', types) === null && C.guessDeviceType('', types) === null);
+const plats = [{ id: 5, name: 'Cisco IOS', slug: 'cisco-ios' }, { id: 6, name: 'Cisco NX-OS', slug: 'cisco-nx-os' }];
+ok('platform', C.guessPlatform('nxos', plats) === 6 && C.guessPlatform('ios', plats) === 5 && C.guessPlatform('junos', plats) === null);
+ok('name drops domain / falls back to IP', C.suggestName({ name: 'sw9.corp.local' }) === 'sw9' && C.suggestName({ ip: '10.0.0.9' }) === 'new-10-0-0-9');
+
+console.log(`${pass} passed, ${fail} failed`);
+process.exit(fail ? 1 : 0);
diff --git a/backend/modules/discovery/newdevices.service.js b/backend/modules/discovery/newdevices.service.js
new file mode 100644
index 0000000..575e777
--- /dev/null
+++ b/backend/modules/discovery/newdevices.service.js
@@ -0,0 +1,696 @@
+/**
+ * Phase 5: discovering devices that are not in NetBox yet.
+ *
+ * Sources (all end in one inbox, one row per real device):
+ *  - neighbor  LLDP/CDP neighbours that are not NetBox devices, read from inventory reports (crawl:
+ *              a device created from the inbox becomes a target, its next run shows its neighbours,
+ *              up to "maxDepth" hops from the first targets)
+ *  - sweep     subnet sweep run by the collector (ping / TCP 22,443, then SNMP sysName/sysDescr/
+ *              sysObjectID), only inside the allowed subnets, rate limited
+ *  - target    targets that answered but match no NetBox device (no serial, name or IP match)
+ *
+ * Nothing is created in NetBox without an admin approving the row. Approval creates the NetBox device
+ * (needs "Allow writing to NetBox"), optionally a target for it (only inside the allowed subnets) and
+ * starts an inventory run, so Phases 1-4 fill in the rest through change sets.
+ */
+const crypto = require('crypto');
+const { db } = require('./discovery.db');
+const svc = require('./discovery.service');
+const { getSetting, setSetting } = require('../../services/settings.service');
+const { netboxRequest, netboxFetchAll, clearNetboxMetadataCache } = require('../../services/netbox.service');
+const { recordAuditLog } = require('../../services/auditLog.service');
+const C = require('./newdevices.classify');
+
+const { DiscoveryError } = svc;
+const now = () => Date.now();
+const uuid = () => crypto.randomUUID();
+const P = (s, fallback) => {
+  try {
+    return JSON.parse(s);
+  } catch (_) {
+    return fallback;
+  }
+};
+
+const SWEEP_MAX_HOSTS = 1024; // /22
+const SWEEP_LEASE_MS = 15 * 60 * 1000;
+const SWEEP_MAX_ATTEMPTS = 2;
+const SWEEPS_KEEP = 50;
+const CANDIDATES_LIMIT = 2000;
+
+// ------------------------------------------------------------------ scope (allowed subnets, depth, rate)
+const SCOPE_KEY = 'discovery_newdevices';
+const DEFAULT_SCOPE = { subnets: [], maxDepth: 3, ratePps: 50, tcpCheck: true, snmpCredentialIds: [] };
+
+function getScope() {
+  const s = { ...DEFAULT_SCOPE, ...(P(getSetting(SCOPE_KEY, '{}'), {}) || {}) };
+  s.subnets = Array.isArray(s.subnets) ? s.subnets : [];
+  s.snmpCredentialIds = Array.isArray(s.snmpCredentialIds) ? s.snmpCredentialIds : [];
+  return s;
+}
+
+function updateScope(body = {}) {
+  const cur = getScope();
+  const next = { ...cur };
+  if (body.subnets !== undefined) {
+    if (!Array.isArray(body.subnets) || body.subnets.length > 200) throw new DiscoveryError('subnets must be a list (at most 200)');
+    const seen = new Set();
+    next.subnets = body.subnets.map((s) => {
+      const c = C.parseCidr(s?.cidr);
+      if (!c) throw new DiscoveryError(`Invalid subnet: ${s?.cidr} (use a.b.c.d/nn, /8 to /32)`);
+      if (seen.has(c.cidr)) throw new DiscoveryError(`Subnet ${c.cidr} is listed twice`);
+      seen.add(c.cidr);
+      const siteId = s.siteId ? String(s.siteId) : null;
+      if (siteId && !db.prepare('SELECT 1 FROM sites WHERE id = ?').get(siteId)) throw new DiscoveryError(`Site of ${c.cidr} not found`);
+      return { cidr: c.cidr, siteId, label: String(s.label || '').slice(0, 80) };
+    });
+  }
+  if (body.maxDepth !== undefined) {
+    const d = Number(body.maxDepth);
+    if (!Number.isInteger(d) || d < 1 || d > 6) throw new DiscoveryError('maxDepth must be 1 to 6');
+    next.maxDepth = d;
+  }
+  if (body.ratePps !== undefined) {
+    const r = Number(body.ratePps);
+    if (!Number.isInteger(r) || r < 1 || r > 500) throw new DiscoveryError('ratePps must be 1 to 500 packets per second');
+    next.ratePps = r;
+  }
+  if (body.tcpCheck !== undefined) next.tcpCheck = Boolean(body.tcpCheck);
+  if (body.snmpCredentialIds !== undefined) {
+    if (!Array.isArray(body.snmpCredentialIds)) throw new DiscoveryError('snmpCredentialIds must be a list');
+    next.snmpCredentialIds = [...new Set(body.snmpCredentialIds.map(String))].slice(0, 10);
+    for (const id of next.snmpCredentialIds) {
+      const row = db.prepare('SELECT kind FROM discovery_credentials WHERE id = ?').get(id);
+      if (!row || !row.kind.startsWith('snmp')) throw new DiscoveryError('Sweep credentials must be SNMP credentials');
+    }
+  }
+  setSetting(SCOPE_KEY, JSON.stringify(next));
+  return getScope();
+}
+
+// ------------------------------------------------------------------ candidates
+/** CDP "platform" is usually the model ("cisco WS-C2960X-48TS-L"); LLDP sends a long description instead */
+function modelFrom(text) {
+  const t = String(text || '').replace(/^cisco\s+/i, '').trim();
+  return t && !/\s/.test(t) && t.length <= 40 ? t : '';
+}
+
+function candidateToPublic(row, scope = getScope()) {
+  const sub = row.ip ? C.scopeOf(row.ip, scope.subnets) : null;
+  return {
+    id: row.id,
+    ip: row.ip,
+    name: row.name,
+    vendor: row.vendor,
+    platform: row.platform,
+    model: row.model,
+    serial: row.serial,
+    osVersion: row.os_version,
+    sysObjectId: row.sys_object_id,
+    sysDescr: row.sys_descr,
+    caps: P(row.caps_json, []),
+    category: row.category,
+    source: row.source,
+    foundVia: row.found_via,
+    sourceTargetId: row.source_target_id,
+    sourceNetboxDeviceId: row.source_netbox_device_id,
+    siteId: row.site_id || sub?.siteId || null,
+    depth: row.depth,
+    inScope: Boolean(sub),
+    subnet: sub?.cidr || null,
+    status: row.status,
+    netboxDeviceId: row.netbox_device_id,
+    targetId: row.target_id,
+    result: row.result,
+    decidedBy: row.decided_by,
+    decidedAt: row.decided_at,
+    firstSeen: row.first_seen,
+    lastSeen: row.last_seen,
+    seenCount: row.seen_count
+  };
+}
+
+function listCandidates(status = 'pending') {
+  const scope = getScope();
+  const rows =
+    status === 'all'
+      ? db.prepare('SELECT * FROM discovery_candidates ORDER BY last_seen DESC LIMIT ?').all(CANDIDATES_LIMIT)
+      : db.prepare('SELECT * FROM discovery_candidates WHERE status = ? ORDER BY last_seen DESC LIMIT ?').all(String(status), CANDIDATES_LIMIT);
+  const counts = Object.fromEntries(db.prepare('SELECT status, COUNT(*) AS c FROM discovery_candidates GROUP BY status').all().map((r) => [r.status, r.c]));
+  return { candidates: rows.map((r) => candidateToPublic(r, scope)), counts };
+}
+
+function getCandidateRow(id) {
+  const row = db.prepare('SELECT * FROM discovery_candidates WHERE id = ?').get(String(id));
+  if (!row) throw new DiscoveryError('Candidate not found', 404);
+  return row;
+}
+
+const FILL = ['ip', 'name', 'vendor', 'platform', 'model', 'serial', 'os_version', 'sys_object_id', 'sys_descr'];
+
+/**
+ * Insert or refresh one candidate. Matching: same key, else same IP, else (no IP) same name.
+ * Existing values are kept; empty ones are filled. Status is never changed here (ignored stays ignored).
+ */
+function upsertCandidate(c) {
+  const key = C.candidateKey(c);
+  if (!key) return null;
+  const t = now();
+  let row = db.prepare('SELECT * FROM discovery_candidates WHERE key = ?').get(key);
+  if (!row && c.ip) row = db.prepare('SELECT * FROM discovery_candidates WHERE ip = ? ORDER BY first_seen LIMIT 1').get(c.ip);
+  if (!row && !c.ip && c.name) {
+    row = db.prepare("SELECT * FROM discovery_candidates WHERE lower(name) = lower(?) AND ip = '' ORDER BY first_seen LIMIT 1").get(C.shortName(c.name));
+  }
+  const caps = JSON.stringify([...new Set((c.caps || []).map(String))].slice(0, 20));
+  if (row) {
+    const set = {};
+    for (const f of FILL) if (!row[f] && c[f]) set[f] = String(c[f]).slice(0, 1000);
+    if ((!row.category || row.category === 'other') && c.category && c.category !== 'other') set.category = c.category;
+    if (row.caps_json === '[]' && caps !== '[]') set.caps_json = caps;
+    if (!row.site_id && c.siteId) set.site_id = c.siteId;
+    if (!row.snmp_credential_id && c.snmpCredentialId) set.snmp_credential_id = c.snmpCredentialId;
+    if (c.depth && c.depth < row.depth) {
+      set.depth = c.depth;
+      set.found_via = c.foundVia || row.found_via;
+    }
+    // a serial learned later makes the key stronger (and merges sweep + neighbour rows of one device)
+    if (row.key !== key && key.startsWith('sn:') && !db.prepare('SELECT 1 FROM discovery_candidates WHERE key = ?').get(key)) set.key = key;
+    const cols = Object.keys(set);
+    db.prepare(
+      `UPDATE discovery_candidates SET ${cols.map((k) => `${k} = ?, `).join('')}last_seen = ?, seen_count = seen_count + 1 WHERE id = ?`
+    ).run(...cols.map((k) => set[k]), t, row.id);
+    return { id: row.id, created: false };
+  }
+  const id = uuid();
+  db.prepare(
+    `INSERT INTO discovery_candidates (id, key, ip, name, vendor, platform, model, serial, os_version, sys_object_id, sys_descr,
+       caps_json, category, source, found_via, source_target_id, source_netbox_device_id, site_id, depth, snmp_credential_id,
+       status, target_id, first_seen, last_seen)
+     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
+  ).run(
+    id, key, c.ip || '', C.shortName(c.name).slice(0, 200), c.vendor || '', c.platform || '', String(c.model || '').slice(0, 200),
+    String(c.serial || '').slice(0, 100), c.os_version || '', c.sys_object_id || '', String(c.sys_descr || '').slice(0, 1000),
+    caps, c.category || 'other', c.source, String(c.foundVia || '').slice(0, 300), c.sourceTargetId || null,
+    c.sourceNetboxDeviceId || null, c.siteId || null, c.depth || 1, c.snmpCredentialId || null, c.targetId || null, t, t
+  );
+  return { id, created: true };
+}
+
+function setStatus(id, status, user) {
+  const row = getCandidateRow(id);
+  if (status === 'ignored' && !['pending', 'failed'].includes(row.status)) throw new DiscoveryError(`A ${row.status} device cannot be ignored`, 409);
+  if (status === 'pending' && row.status !== 'ignored') throw new DiscoveryError('Only ignored devices can go back to the inbox', 409);
+  db.prepare('UPDATE discovery_candidates SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?').run(status, user || '', now(), row.id);
+  return candidateToPublic(getCandidateRow(row.id));
+}
+
+/**
+ * Called with every complete inventory report (Phase 1 buildReport).
+ * items: [{ target, facts }], rows: report rows (neighbors.unresolved from Phase 4).
+ */
+function ingestReport(items, rows) {
+  const scope = getScope();
+  const targetIps = new Map(db.prepare('SELECT id, mgmt_ip, crawl_depth, netbox_device_id FROM discovery_targets').all().map((t) => [t.mgmt_ip, t]));
+  const depthOf = new Map([...targetIps.values()].map((t) => [t.id, t.crawl_depth || 0]));
+  const factsOf = new Map(items.filter((i) => i.facts).map((i) => [i.target.id, i.facts]));
+  // a neighbour that is one of our targets (seen by its name or serial) is not a new device
+  const targetNames = new Set(db.prepare('SELECT name FROM discovery_targets').all().map((t) => C.shortName(t.name).toLowerCase()));
+  const targetSerials = new Set();
+  for (const i of items) {
+    const d = i.facts?.device;
+    if (!d) continue;
+    if (d.hostname) targetNames.add(C.shortName(d.hostname).toLowerCase());
+    for (const sn of [d.serial, ...(d.members || []).map((m) => m.serial)]) if (sn) targetSerials.add(String(sn).toUpperCase());
+  }
+  let added = 0;
+  db.transaction(() => {
+    for (const row of rows) {
+      const facts = factsOf.get(row.targetId);
+      if (!facts) continue;
+      const dev = facts.device || {};
+      const targetDepth = depthOf.get(row.targetId) || 0;
+
+      // a target that answers but matches no NetBox device at all
+      if (row.status === 'unlinked' && !row.suggestedLink && !row.netboxDeviceId) {
+        const r = upsertCandidate({
+          source: 'target',
+          ip: row.mgmtIp,
+          name: dev.hostname || row.name,
+          vendor: dev.vendor,
+          platform: dev.platform,
+          model: dev.model,
+          serial: dev.serial,
+          os_version: dev.os_version,
+          sys_object_id: dev.sys_object_id,
+          category: C.categorize({ platformText: `${dev.vendor || ''} ${dev.platform || ''} ${dev.model || ''}`, name: dev.hostname }),
+          foundVia: `target "${row.name}" (no NetBox device matches)`,
+          sourceTargetId: row.targetId,
+          targetId: row.targetId,
+          siteId: items.find((i) => i.target.id === row.targetId)?.target.siteId || null,
+          depth: Math.max(1, targetDepth)
+        });
+        if (r?.created) added++;
+      }
+      // a target linked meanwhile (by hand or Phase 2): its inbox row is done
+      if (row.netboxDeviceId && row.status !== 'unlinked') {
+        db.prepare(
+          "UPDATE discovery_candidates SET status = 'created', netbox_device_id = ?, result = 'Target linked to a NetBox device', decided_at = ? WHERE target_id = ? AND status = 'pending' AND source = 'target'"
+        ).run(row.netboxDeviceId, now(), row.targetId);
+      }
+
+      // neighbours that are not NetBox devices
+      const depth = targetDepth + 1;
+      if (depth > scope.maxDepth) continue;
+      for (const u of row.neighbors?.notInNetbox || []) {
+        const nb = (facts.neighbors || []).find((n) => n.local_if === u.local && (n.remote_name || n.remote_mgmt_ip || n.remote_chassis_id || '?') === u.remote) || {};
+        const ip = nb.remote_mgmt_ip || u.mgmtIp || '';
+        const known = (ip && targetIps.get(ip)) || targetNames.has(C.shortName(nb.remote_name || u.remote).toLowerCase()) ||
+          (nb.remote_serial && targetSerials.has(String(nb.remote_serial).toUpperCase()));
+        if (known) continue; // already a target: Phase 1 compares it (or the 'target' source above lists it)
+        const platform = C.identifySnmp('', nb.remote_platform || u.platform || '').platform;
+        const r = upsertCandidate({
+          source: 'neighbor',
+          ip: C.IPV4.test(ip) ? ip : '',
+          name: nb.remote_name || u.remote,
+          vendor: C.identifySnmp('', nb.remote_platform || '').vendor || '',
+          platform: platform || '',
+          model: modelFrom(nb.remote_platform),
+          serial: nb.remote_serial,
+          sys_descr: nb.remote_platform || u.platform || '',
+          caps: nb.remote_caps || [],
+          category: C.categorize({ caps: nb.remote_caps || [], platformText: nb.remote_platform || u.platform || '', name: nb.remote_name || u.remote }),
+          foundVia: `${row.netbox?.name || row.name} ${u.local} (${(nb.protocol || u.protocol || 'lldp').toUpperCase()})`,
+          sourceTargetId: row.targetId,
+          sourceNetboxDeviceId: row.netbox?.id || null,
+          siteId: items.find((i) => i.target.id === row.targetId)?.target.siteId || null,
+          depth
+        });
+        if (r?.created) added++;
+      }
+    }
+  })();
+  return { added };
+}
+
+// ------------------------------------------------------------------ sweeps
+function sweepToPublic(r) {
+  return {
+    id: r.id,
+    cidr: r.cidr,
+    siteId: r.site_id,
+    candidateId: r.candidate_id,
+    status: r.status,
+    requestedBy: r.requested_by,
+    error: r.error,
+    scanned: r.scanned,
+    alive: r.alive,
+    snmp: r.snmp,
+    added: r.added,
+    createdAt: r.created_at,
+    startedAt: r.started_at,
+    finishedAt: r.finished_at
+  };
+}
+
+function listSweeps(limit = 20) {
+  const lim = Math.min(100, Math.max(1, Number(limit) || 20));
+  return db.prepare('SELECT * FROM discovery_sweeps ORDER BY created_at DESC LIMIT ?').all(lim).map(sweepToPublic);
+}
+
+function getSweep(id) {
+  const r = db.prepare('SELECT * FROM discovery_sweeps WHERE id = ?').get(String(id));
+  if (!r) throw new DiscoveryError('Sweep not found', 404);
+  const out = sweepToPublic(r);
+  out.result = r.result_json ? P(r.result_json, null) : null;
+  return out;
+}
+
+function startSweep({ cidr, siteId = null, candidateId = null }, user) {
+  const c = C.parseCidr(cidr);
+  if (!c) throw new DiscoveryError('Give a subnet as a.b.c.d/nn');
+  const scope = getScope();
+  if (!scope.subnets.length) throw new DiscoveryError('No allowed subnets yet: add the management subnets under "Scope" first');
+  const allowed = scope.subnets.find((s) => C.cidrWithin(c, s.cidr));
+  if (!allowed) throw new DiscoveryError(`${c.cidr} is not inside an allowed subnet; sweeps never leave the allowed subnets`);
+  if (C.sweepHostCount(c) > SWEEP_MAX_HOSTS) throw new DiscoveryError(`${c.cidr} has ${C.sweepHostCount(c)} addresses; sweep at most ${SWEEP_MAX_HOSTS} at a time (a /22)`);
+  if (db.prepare("SELECT 1 FROM discovery_sweeps WHERE cidr = ? AND status IN ('queued', 'running')").get(c.cidr)) {
+    throw new DiscoveryError(`A sweep of ${c.cidr} is already queued or running`, 409);
+  }
+  if (siteId && !db.prepare('SELECT 1 FROM sites WHERE id = ?').get(String(siteId))) throw new DiscoveryError('Site not found', 404);
+  const id = uuid();
+  db.prepare(
+    "INSERT INTO discovery_sweeps (id, cidr, site_id, candidate_id, status, requested_by, created_at) VALUES (?, ?, ?, ?, 'queued', ?, ?)"
+  ).run(id, c.cidr, siteId || allowed.siteId || null, candidateId, user || '', now());
+  const old = db.prepare('SELECT id FROM discovery_sweeps ORDER BY created_at DESC LIMIT -1 OFFSET ?').all(SWEEPS_KEEP);
+  for (const o of old) db.prepare("DELETE FROM discovery_sweeps WHERE id = ? AND status NOT IN ('queued', 'running')").run(o.id);
+  const online = svc.collectorsOnline();
+  const out = getSweep(id);
+  out.warning = !online.some((x) => (x.capabilities || []).includes('sweep'))
+    ? 'No online collector can sweep yet (collector 0.5.0 or later). The sweep waits in the queue.'
+    : !scope.snmpCredentialIds.length
+      ? 'No SNMP credential is set for sweeps: devices are found by address only, without name or model.'
+      : null;
+  return out;
+}
+
+function probeCandidate(id, user) {
+  const row = getCandidateRow(id);
+  if (!row.ip) throw new DiscoveryError('This device has no management IP to probe');
+  return startSweep({ cidr: `${row.ip}/32`, siteId: row.site_id, candidateId: row.id }, user);
+}
+
+function cancelSweep(id) {
+  const r = db.prepare('SELECT * FROM discovery_sweeps WHERE id = ?').get(String(id));
+  if (!r) throw new DiscoveryError('Sweep not found', 404);
+  if (!['queued', 'running'].includes(r.status)) throw new DiscoveryError(`Sweep is ${r.status}`, 409);
+  db.prepare("UPDATE discovery_sweeps SET status = 'cancelled', finished_at = ?, lease_until = NULL WHERE id = ?").run(now(), r.id);
+  return getSweep(r.id);
+}
+
+const leaseSweepTx = db.transaction((collectorId) => {
+  const t = now();
+  db.prepare(
+    "UPDATE discovery_sweeps SET status = 'failed', finished_at = ?, error = 'Collector lease expired' WHERE status = 'running' AND lease_until < ? AND attempts >= ?"
+  ).run(t, t, SWEEP_MAX_ATTEMPTS);
+  const r = db
+    .prepare("SELECT * FROM discovery_sweeps WHERE status = 'queued' OR (status = 'running' AND lease_until < ?) ORDER BY created_at LIMIT 1")
+    .get(t);
+  if (!r) return null;
+  db.prepare(
+    "UPDATE discovery_sweeps SET status = 'running', lease_owner = ?, lease_until = ?, attempts = attempts + 1, started_at = COALESCE(started_at, ?) WHERE id = ?"
+  ).run(collectorId, t + SWEEP_LEASE_MS, t, r.id);
+  return r;
+});
+
+/** collector lease: one sweep with the SNMP credentials to try (secrets only go to the local collector) */
+function leaseSweep(collectorId) {
+  const r = leaseSweepTx(collectorId);
+  if (!r) return null;
+  const scope = getScope();
+  const candidate = r.candidate_id ? db.prepare('SELECT snmp_credential_id FROM discovery_candidates WHERE id = ?').get(r.candidate_id) : null;
+  const ids = [...new Set([candidate?.snmp_credential_id, ...scope.snmpCredentialIds].filter(Boolean))];
+  const snmp = ids.map((id) => ({ id, ...svc.credentialForCollector(id) })).filter((x) => x.kind);
+  return {
+    job: { id: r.id, kind: 'sweep', attempt: r.attempts + 1 },
+    sweep: { id: r.id, cidr: r.cidr, rate_pps: scope.ratePps, tcp_check: scope.tcpCheck, max_hosts: SWEEP_MAX_HOSTS },
+    credentials: { snmp },
+    timeout_sec: 2
+  };
+}
+
+/** NetBox devices owning these IPs (ipam), so known devices are not listed as new */
+async function netboxIpOwners(ips) {
+  const owners = new Map();
+  const list = [...new Set(ips)];
+  for (let i = 0; i < list.length; i += 40) {
+    const part = list.slice(i, i + 40);
+    const found = await netboxFetchAll(`/ipam/ip-addresses/?${part.map((ip) => `address=${encodeURIComponent(ip)}`).join('&')}`);
+    for (const a of found) {
+      const dev = a.assigned_object?.device;
+      if (dev?.id) owners.set(String(a.address).split('/')[0], { id: dev.id, name: dev.name || dev.display });
+    }
+  }
+  return owners;
+}
+
+function validSweepData(d) {
+  return d && typeof d === 'object' && Array.isArray(d.hosts) && Number.isFinite(Number(d.scanned)) &&
+    d.hosts.every((h) => h && C.IPV4.test(String(h.ip || '')));
+}
+
+async function completeSweep(id, collectorId, { status, data, error }) {
+  const r = db.prepare('SELECT * FROM discovery_sweeps WHERE id = ?').get(String(id));
+  if (!r) throw new DiscoveryError('Sweep not found', 404);
+  if (r.status !== 'running' || r.lease_owner !== collectorId) throw new DiscoveryError('Sweep is not leased by this collector', 409);
+  const t = now();
+  if (status !== 'done' || !validSweepData(data)) {
+    const msg = status === 'done' ? 'Result does not match sweep/v1' : String(error || 'failed');
+    db.prepare("UPDATE discovery_sweeps SET status = 'failed', error = ?, finished_at = ?, lease_until = NULL WHERE id = ?").run(msg.slice(0, 2000), t, r.id);
+    return getSweep(r.id);
+  }
+  const scope = getScope();
+  const hosts = data.hosts.filter((h) => C.inScope(h.ip, scope.subnets) && C.ipInCidr(h.ip, r.cidr)); // never trust more than was asked
+  let owners = new Map();
+  let nbError = '';
+  try {
+    owners = await netboxIpOwners(hosts.map((h) => h.ip));
+  } catch (err) {
+    nbError = `NetBox check failed (${err.message}); every answering address is listed`;
+  }
+  const targetIps = new Set(db.prepare('SELECT mgmt_ip FROM discovery_targets').all().map((x) => x.mgmt_ip));
+  let added = 0;
+  const known = [];
+  db.transaction(() => {
+    for (const h of hosts) {
+      const s = h.snmp || null;
+      if (r.candidate_id) {
+        // one-address probe: enrich that row only
+        if (!s) continue;
+        const ident = C.identifySnmp(s.sys_object_id, s.sys_descr);
+        upsertCandidate({
+          source: 'sweep',
+          ip: h.ip,
+          name: s.sys_name,
+          vendor: ident.vendor,
+          platform: ident.platform,
+          sys_object_id: s.sys_object_id,
+          sys_descr: s.sys_descr,
+          os_version: s.os_version,
+          snmpCredentialId: s.credential_id
+        });
+        db.prepare('UPDATE discovery_candidates SET snmp_credential_id = COALESCE(snmp_credential_id, ?) WHERE id = ?').run(s.credential_id || null, r.candidate_id);
+        continue;
+      }
+      if (targetIps.has(h.ip)) {
+        known.push({ ip: h.ip, as: 'target' });
+        continue;
+      }
+      const owner = owners.get(h.ip);
+      if (owner) {
+        known.push({ ip: h.ip, as: `NetBox ${owner.name} (#${owner.id})` });
+        continue;
+      }
+      const ident = s ? C.identifySnmp(s.sys_object_id, s.sys_descr) : { vendor: '', platform: '' };
+      const res = upsertCandidate({
+        source: 'sweep',
+        ip: h.ip,
+        name: s?.sys_name || '',
+        vendor: ident.vendor,
+        platform: ident.platform,
+        sys_object_id: s?.sys_object_id,
+        sys_descr: s?.sys_descr,
+        os_version: s?.os_version,
+        category: C.categorize({ sysObjectId: s?.sys_object_id || '', sysDescr: s?.sys_descr || '', name: s?.sys_name || '' }),
+        foundVia: `sweep ${r.cidr} (${h.via || 'reply'})`,
+        siteId: r.site_id || C.scopeOf(h.ip, scope.subnets)?.siteId || null,
+        depth: 1,
+        snmpCredentialId: s?.credential_id || null
+      });
+      if (res?.created) added++;
+    }
+    const result = { ...data, hosts: undefined, known, warnings: [...(data.warnings || []), ...(nbError ? [nbError] : [])] };
+    db.prepare(
+      "UPDATE discovery_sweeps SET status = 'done', scanned = ?, alive = ?, snmp = ?, added = ?, result_json = ?, finished_at = ?, lease_until = NULL, error = '' WHERE id = ?"
+    ).run(Number(data.scanned) || 0, hosts.length, hosts.filter((h) => h.snmp).length, added, JSON.stringify(result), t, r.id);
+  })();
+  return getSweep(r.id);
+}
+
+// ------------------------------------------------------------------ NetBox choices + suggestions
+let optionsCache = null;
+async function netboxOptions({ refresh = false } = {}) {
+  if (!refresh && optionsCache && now() - optionsCache.at < 60000) return optionsCache.data;
+  const pick = (list, f) => list.map(f).sort((a, b) => String(a.name).localeCompare(String(b.name)));
+  const [sites, roles, types, platforms, manufacturers] = await Promise.all([
+    netboxFetchAll('/dcim/sites/'),
+    netboxFetchAll('/dcim/device-roles/'),
+    netboxFetchAll('/dcim/device-types/'),
+    netboxFetchAll('/dcim/platforms/'),
+    netboxFetchAll('/dcim/manufacturers/')
+  ]);
+  const data = {
+    sites: pick(sites, (s) => ({ id: s.id, name: s.name, slug: s.slug })),
+    roles: pick(roles, (r) => ({ id: r.id, name: r.name, slug: r.slug })),
+    types: types
+      .map((t) => ({ id: t.id, model: t.model, slug: t.slug, part_number: t.part_number || '', manufacturer: t.manufacturer?.name || '', name: t.model }))
+      .sort((a, b) => `${a.manufacturer} ${a.model}`.localeCompare(`${b.manufacturer} ${b.model}`)),
+    platforms: pick(platforms, (p) => ({ id: p.id, name: p.name, slug: p.slug })),
+    manufacturers: pick(manufacturers, (m) => ({ id: m.id, name: m.name, slug: m.slug }))
+  };
+  optionsCache = { at: now(), data };
+  return data;
+}
+
+async function suggest(id) {
+  const row = getCandidateRow(id);
+  const cand = candidateToPublic(row);
+  const opts = await netboxOptions();
+  let sourceDev = null;
+  if (row.source_netbox_device_id) {
+    try {
+      sourceDev = await netboxRequest(`/dcim/devices/${row.source_netbox_device_id}/`);
+    } catch (_) {
+      sourceDev = null;
+    }
+  }
+  const topoSite = cand.siteId ? db.prepare('SELECT id, name, netboxSiteSlug FROM sites WHERE id = ?').get(cand.siteId) : null;
+  const siteBySlug = topoSite?.netboxSiteSlug ? opts.sites.find((s) => s.slug === topoSite.netboxSiteSlug) : null;
+  const siteByName = topoSite ? opts.sites.find((s) => s.name.toLowerCase() === String(topoSite.name).toLowerCase()) : null;
+  const sourceTarget = row.source_target_id ? db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(row.source_target_id) : null;
+  return {
+    candidate: cand,
+    options: opts,
+    suggestion: {
+      name: C.suggestName({ name: row.name, ip: row.ip }),
+      siteId: siteBySlug?.id || siteByName?.id || sourceDev?.site?.id || null,
+      roleId: C.guessRole(row.category, opts.roles, (sourceDev?.role || sourceDev?.device_role)?.id || null),
+      deviceTypeId: C.guessDeviceType(row.model, opts.types),
+      newType: row.model ? { model: row.model, manufacturer: row.vendor || '' } : null,
+      platformId: C.guessPlatform(row.platform, opts.platforms),
+      serial: row.serial || '',
+      topoSiteId: cand.siteId || sourceTarget?.site_id || null,
+      createTarget: Boolean(row.ip) && cand.inScope && !row.target_id,
+      targetExists: Boolean(row.target_id),
+      driver: C.driverFor(row.platform),
+      credentialId: sourceTarget?.credential_id || null,
+      snmpCredentialId: row.snmp_credential_id || sourceTarget?.snmp_credential_id || null,
+      runInventory: true
+    }
+  };
+}
+
+// ------------------------------------------------------------------ approve -> NetBox device (+ target + run)
+async function approve(id, body = {}, user = {}) {
+  const { getPolicies, createDevice, ensureDeviceType } = require('./changeset.service'); // lazy: avoids a require cycle
+  if (!getPolicies().writeEnabled) {
+    throw new DiscoveryError('Writing to NetBox is turned off. Turn on "Allow writing to NetBox" in the Changes tab first.', 409);
+  }
+  const row = getCandidateRow(id);
+  if (!['pending', 'failed'].includes(row.status)) throw new DiscoveryError(`This device is ${row.status}`, 409);
+  const name = String(body.name || '').trim();
+  if (!name) throw new DiscoveryError('Name is required');
+  const siteId = Number(body.siteId);
+  const roleId = Number(body.roleId);
+  if (!Number.isInteger(siteId) || siteId <= 0) throw new DiscoveryError('Choose a NetBox site');
+  if (!Number.isInteger(roleId) || roleId <= 0) throw new DiscoveryError('Choose a NetBox role');
+  const serial = String(body.serial ?? row.serial ?? '').trim();
+  const notes = [];
+
+  // never create a second copy of something NetBox already has
+  const sameName = await netboxFetchAll(`/dcim/devices/?name__ie=${encodeURIComponent(name)}&site_id=${siteId}`);
+  if (sameName.length) throw new DiscoveryError(`NetBox already has "${sameName[0].name}" (#${sameName[0].id}) at this site. Ignore this row, or link its target to that device.`, 409);
+  if (serial) {
+    const sameSerial = await netboxFetchAll(`/dcim/devices/?serial=${encodeURIComponent(serial)}`);
+    if (sameSerial.length) throw new DiscoveryError(`NetBox device "${sameSerial[0].name}" (#${sameSerial[0].id}) already has serial ${serial}`, 409);
+  }
+
+  let typeId = Number(body.deviceTypeId) || null;
+  if (!typeId) {
+    const model = String(body.newType?.model || '').trim();
+    const manufacturer = String(body.newType?.manufacturer || '').trim();
+    if (!model || !manufacturer) throw new DiscoveryError('Choose a device type, or give model and manufacturer for a new one');
+    try {
+      typeId = (await ensureDeviceType(model, manufacturer, notes)).type.id;
+    } catch (err) {
+      throw new DiscoveryError(err.message, 409);
+    }
+  }
+
+  const payload = {
+    name,
+    device_type: typeId,
+    role: roleId,
+    site: siteId,
+    status: 'active',
+    comments: `Created by TopoForge Discovery (Phase 5), found via ${row.found_via || row.source}${row.ip ? `, management IP ${row.ip}` : ''}.`
+  };
+  if (serial) payload.serial = serial;
+  if (Number(body.platformId)) payload.platform = Number(body.platformId);
+
+  let device;
+  try {
+    device = await createDevice(payload);
+  } catch (err) {
+    db.prepare("UPDATE discovery_candidates SET status = 'failed', result = ?, decided_by = ?, decided_at = ? WHERE id = ?").run(
+      `NetBox refused the device: ${err.message}`.slice(0, 1000), user.username || '', now(), row.id
+    );
+    throw new DiscoveryError(`NetBox refused the device: ${err.message}`, 502);
+  } finally {
+    clearNetboxMetadataCache();
+    optionsCache = null;
+  }
+  notes.unshift(`device "${device.name}" (#${device.id}) created`);
+
+  // target: the existing one (source "target") is linked; a new one only inside the allowed subnets
+  let targetId = row.target_id || null;
+  const scope = getScope();
+  if (targetId) {
+    db.prepare('UPDATE discovery_targets SET netbox_device_id = ?, updated_at = ? WHERE id = ?').run(device.id, now(), targetId);
+    notes.push('target linked');
+  } else if (body.createTarget) {
+    if (!row.ip) notes.push('no target: no management IP');
+    else if (!C.inScope(row.ip, scope.subnets)) notes.push(`no target: ${row.ip} is outside the allowed subnets`);
+    else {
+      try {
+        const t = svc.saveTarget({
+          name,
+          mgmtIp: row.ip,
+          driver: body.driver || C.driverFor(row.platform),
+          credentialId: body.credentialId || null,
+          snmpCredentialId: body.snmpCredentialId || null,
+          siteId: body.topoSiteId || row.site_id || null,
+          netboxDeviceId: device.id
+        });
+        targetId = t.id;
+        db.prepare('UPDATE discovery_targets SET crawl_depth = ? WHERE id = ?').run(row.depth || 1, t.id);
+        notes.push(`target "${t.name}" created`);
+      } catch (err) {
+        notes.push(`target not created: ${err.message}`);
+      }
+    }
+  }
+
+  let runId = null;
+  if (targetId && body.runInventory !== false) {
+    try {
+      runId = require('./inventory.service').startRun({ scope: 'target', targetId }, user.username).id;
+      notes.push('inventory run started');
+    } catch (err) {
+      notes.push(`inventory not started: ${err.message}`);
+    }
+  }
+
+  db.prepare(
+    "UPDATE discovery_candidates SET status = 'created', netbox_device_id = ?, target_id = ?, result = ?, decided_by = ?, decided_at = ? WHERE id = ?"
+  ).run(device.id, targetId, notes.join('; '), user.username || '', now(), row.id);
+  recordAuditLog({
+    username: user.username,
+    userRole: user.role,
+    ipAddress: user.ip,
+    category: 'discovery',
+    action: 'DISCOVERY_DEVICE_CREATE',
+    targetName: device.name,
+    details: `${notes.join('; ')} (found via ${row.found_via || row.source})`
+  });
+  return { candidate: candidateToPublic(getCandidateRow(row.id)), notes, runId, targetId, netboxDeviceId: device.id };
+}
+
+module.exports = {
+  getScope,
+  updateScope,
+  listCandidates,
+  setStatus,
+  ingestReport,
+  upsertCandidate,
+  modelFrom,
+  listSweeps,
+  getSweep,
+  startSweep,
+  probeCandidate,
+  cancelSweep,
+  leaseSweep,
+  completeSweep,
+  netboxOptions,
+  suggest,
+  approve
+};
diff --git a/collector/tests/test_sweep.py b/collector/tests/test_sweep.py
new file mode 100644
index 0000000..3a125e4
--- /dev/null
+++ b/collector/tests/test_sweep.py
@@ -0,0 +1,112 @@
+"""Phase 5 subnet sweep (no network needed except the optional live SNMP test)."""
+import os
+import sys
+import threading
+from pathlib import Path
+
+import pytest
+
+sys.path.insert(0, str(Path(__file__).parent.parent))
+from topoforge_collector.drivers.base import DriverError  # noqa: E402
+from topoforge_collector.sweep import PingUnavailable, RateLimiter, hosts_of, run_sweep, snmp_identify, tcp_alive  # noqa: E402
+
+
+class NoWait:
+    def acquire(self):
+        pass
+
+
+def payload(cidr, creds=None, tcp=True, max_hosts=1024):
+    return {"job": {"id": "s1", "kind": "sweep"}, "sweep": {"id": "s1", "cidr": cidr, "rate_pps": 50, "tcp_check": tcp, "max_hosts": max_hosts},
+            "credentials": {"snmp": creds or []}, "timeout_sec": 1}
+
+
+def test_hosts_of_skips_network_and_broadcast():
+    h = hosts_of("10.0.0.0/29", 1024)
+    assert h[0] == "10.0.0.1" and h[-1] == "10.0.0.6" and len(h) == 6
+    assert hosts_of("10.0.0.5/32", 1024) == ["10.0.0.5"]
+    assert hosts_of("10.0.0.4/31", 1024) == ["10.0.0.4", "10.0.0.5"]
+
+
+def test_hosts_of_limits():
+    with pytest.raises(DriverError):
+        hosts_of("10.0.0.0/21", 1024)
+    with pytest.raises(DriverError):
+        hosts_of("2001:db8::/120", 1024)
+    with pytest.raises(DriverError):
+        hosts_of("nonsense", 1024)
+
+
+def test_rate_limiter_paces_calls():
+    t = [0.0]
+    slept = []
+    lim = RateLimiter(10, clock=lambda: t[0], sleep=lambda s: slept.append(s))
+    for _ in range(5):
+        lim.acquire()
+    assert [round(s, 2) for s in slept] == [0.1, 0.2, 0.3, 0.4]
+
+
+def test_sweep_order_icmp_tcp_snmp():
+    alive_icmp = {"10.0.0.1"}
+    alive_tcp = {("10.0.0.2", 443)}
+    calls = {"snmp": []}
+
+    def snmp(ip, creds, timeout):
+        calls["snmp"].append(ip)
+        return {"credential_id": "c1", "sys_name": "sw1", "sys_descr": "Cisco IOS Software", "sys_object_id": "1.3.6.1.4.1.9.1.1"} if ip == "10.0.0.1" else None
+
+    out = run_sweep(payload("10.0.0.0/29", creds=[{"id": "c1", "kind": "snmp_v2c", "secret": {"community": "x"}}]),
+                    ping_fn=lambda ip, t: ip in alive_icmp, tcp_fn=lambda ip, port, t: (ip, port) in alive_tcp,
+                    snmp_fn=snmp, limiter=NoWait())
+    assert out["schema"] == "sweep/v1" and out["scanned"] == 6
+    by = {h["ip"]: h for h in out["hosts"]}
+    assert set(by) == {"10.0.0.1", "10.0.0.2"}
+    assert by["10.0.0.1"]["via"] == "icmp" and by["10.0.0.1"]["snmp"]["sys_name"] == "sw1"
+    assert by["10.0.0.2"]["via"] == "tcp443" and by["10.0.0.2"]["snmp"] is None
+    assert sorted(calls["snmp"]) == ["10.0.0.1", "10.0.0.2"]  # only addresses that answered
+
+
+def test_ping_unavailable_falls_back_to_tcp_and_warns():
+    def no_ping(ip, t):
+        raise PingUnavailable("ping is not installed")
+
+    out = run_sweep(payload("10.0.0.0/30"), ping_fn=no_ping, tcp_fn=lambda ip, port, t: ip == "10.0.0.2" and port == 22,
+                    snmp_fn=lambda *a: None, limiter=NoWait())
+    assert [h["ip"] for h in out["hosts"]] == ["10.0.0.2"] and out["hosts"][0]["via"] == "tcp22"
+    assert out["methods"]["icmp"] is False and any("ICMP not used" in w for w in out["warnings"])
+    assert any("No SNMP credential" in w for w in out["warnings"])
+
+
+def test_tcp_check_off_and_single_address_probe_uses_snmp():
+    out = run_sweep(payload("10.0.0.9/32", creds=[{"id": "c1", "kind": "snmp_v2c"}], tcp=False),
+                    ping_fn=lambda ip, t: False, tcp_fn=lambda *a: pytest.fail("tcp must not run"),
+                    snmp_fn=lambda ip, c, t: {"credential_id": "c1", "sys_name": "fw"}, limiter=NoWait())
+    assert out["hosts"] == [{"ip": "10.0.0.9", "via": "snmp", "snmp": {"credential_id": "c1", "sys_name": "fw"}}]
+
+
+def test_tcp_alive_refused_counts_as_up():
+    import socket
+    s = socket.socket()
+    s.bind(("127.0.0.1", 0))
+    port = s.getsockname()[1]
+    s.close()  # nothing listens now: connection refused -> host is up
+    assert tcp_alive("127.0.0.1", port, 1) is True
+    srv = socket.socket()
+    srv.bind(("127.0.0.1", 0))
+    srv.listen(1)
+    try:
+        assert tcp_alive("127.0.0.1", srv.getsockname()[1], 1) is True
+    finally:
+        srv.close()
+
+
+SNMP = os.environ.get("TOPOFORGE_TEST_SNMP")  # host:port:community
+
+
+@pytest.mark.skipif(not SNMP, reason="set TOPOFORGE_TEST_SNMP=host:port:community to test against snmpd")
+def test_snmp_identify_live():
+    host, port, community = SNMP.split(":")
+    creds = [{"id": "bad", "kind": "snmp_v2c", "params": {"port": int(port)}, "secret": {"community": "wrong-community"}},
+             {"id": "good", "kind": "snmp_v2c", "params": {"port": int(port)}, "secret": {"community": community}}]
+    r = snmp_identify(host, creds, 1)
+    assert r and r["credential_id"] == "good" and r["sys_descr"]
diff --git a/collector/topoforge_collector/__init__.py b/collector/topoforge_collector/__init__.py
index 9802d7b..8f78937 100644
--- a/collector/topoforge_collector/__init__.py
+++ b/collector/topoforge_collector/__init__.py
@@ -1,2 +1,2 @@
 """TopoForge device collector."""
-__version__ = "0.4.0"
+__version__ = "0.5.0"
diff --git a/collector/topoforge_collector/client.py b/collector/topoforge_collector/client.py
index 0cd0f4c..da723e2 100644
--- a/collector/topoforge_collector/client.py
+++ b/collector/topoforge_collector/client.py
@@ -55,3 +55,12 @@ class BackendClient:
         )
         if r.status_code >= 400:
             raise RuntimeError(f"Backend rejected result for job {job_id}: HTTP {r.status_code} {r.text[:300]}")
+
+    def report_sweep(self, sweep_id: str, ok: bool, data: dict | None = None, error: str = "") -> None:
+        r = self.session.post(
+            f"{self.base}/sweeps/{sweep_id}/result",
+            json={"collector_id": self.collector_id, "status": "done" if ok else "failed", "data": data, "error": error[:2000]},
+            timeout=max(self.timeout, 60),  # the backend checks the addresses against NetBox
+        )
+        if r.status_code >= 400:
+            raise RuntimeError(f"Backend rejected result for sweep {sweep_id}: HTTP {r.status_code} {r.text[:300]}")
diff --git a/collector/topoforge_collector/main.py b/collector/topoforge_collector/main.py
index 81c2eb4..8741185 100644
--- a/collector/topoforge_collector/main.py
+++ b/collector/topoforge_collector/main.py
@@ -18,9 +18,10 @@ from . import __version__
 from .client import BackendClient, load_token
 from .drivers.base import DriverError
 from .runner import run_job
+from .sweep import run_sweep
 
 log = logging.getLogger("topoforge.collector")
-CAPABILITIES = ["probe", "facts"]
+CAPABILITIES = ["probe", "facts", "sweep"]
 
 
 class Collector:
@@ -33,6 +34,29 @@ class Collector:
         self.poll_sec = poll_sec
         self.stop = threading.Event()
 
+    def _execute_sweep(self, payload: dict) -> None:
+        sweep_id = payload["job"]["id"]
+        cidr = payload["sweep"]["cidr"]
+        started = time.monotonic()
+        try:
+            data = run_sweep(payload)
+            self.client.report_sweep(sweep_id, True, data=data)
+            log.info("sweep %s %s: %d of %d answered in %.1fs", sweep_id[:8], cidr, len(data["hosts"]), data["scanned"], time.monotonic() - started)
+        except DriverError as e:
+            log.warning("sweep %s %s failed: %s", sweep_id[:8], cidr, e)
+            self._safe_report_sweep(sweep_id, str(e))
+        except Exception as e:  # noqa: BLE001
+            log.exception("sweep %s %s crashed", sweep_id[:8], cidr)
+            self._safe_report_sweep(sweep_id, f"collector error: {type(e).__name__}: {e}")
+        finally:
+            self.slots.release()
+
+    def _safe_report_sweep(self, sweep_id: str, error: str) -> None:
+        try:
+            self.client.report_sweep(sweep_id, False, error=error)
+        except Exception as e:  # noqa: BLE001
+            log.error("could not report sweep failure %s: %s", sweep_id[:8], e)
+
     def _execute(self, payload: dict) -> None:
         job_id = payload["job"]["id"]
         host = payload["target"]["mgmt_ip"]
@@ -77,6 +101,9 @@ class Collector:
                 self.slots.release()
                 self.stop.wait(self.poll_sec)
                 continue
+            if payload["job"].get("kind") == "sweep":
+                self.pool.submit(self._execute_sweep, payload)
+                continue
             host = payload["target"]["mgmt_ip"]
             with self.busy_lock:
                 if host in self.busy_hosts:
diff --git a/collector/topoforge_collector/sweep.py b/collector/topoforge_collector/sweep.py
new file mode 100644
index 0000000..925ec27
--- /dev/null
+++ b/collector/topoforge_collector/sweep.py
@@ -0,0 +1,174 @@
+"""Subnet sweep (Phase 5): which addresses of a subnet answer, and what SNMP says about them.
+
+Liveness per address, in this order, every packet paced by one rate limiter (default 50/s):
+  1. ICMP echo with the system `ping` (no raw sockets needed in the collector process)
+  2. TCP connect to 22 and 443 (a refused connection also means the host is up), if enabled
+SNMP (sysName, sysDescr, sysObjectID) is asked of every address that answered, trying each
+SNMP credential in turn, and of a single-address probe even when nothing else answered.
+The backend only hands out subnets inside the admin's allowed list; this module refuses more than
+`max_hosts` addresses and anything that is not IPv4.
+"""
+from __future__ import annotations
+
+import ipaddress
+import shutil
+import socket
+import subprocess
+import threading
+import time
+from concurrent.futures import ThreadPoolExecutor
+from typing import Callable, Optional
+
+from .drivers.base import Credential, DriverError
+from .drivers.snmp import OID_SYS_DESCR, OID_SYS_NAME, OID_SYS_OBJECT_ID, SnmpDriver, identify
+
+SCHEMA = "sweep/v1"
+TCP_PORTS = (22, 443)
+MAX_WORKERS = 32
+
+
+class RateLimiter:
+    """At most `rate` acquisitions per second, shared by all threads."""
+
+    def __init__(self, rate: float, clock: Callable[[], float] = time.monotonic, sleep: Callable[[float], None] = time.sleep):
+        self.interval = 1.0 / max(0.1, float(rate))
+        self.clock = clock
+        self.sleep = sleep
+        self.next_at = clock()
+        self.lock = threading.Lock()
+
+    def acquire(self) -> None:
+        with self.lock:
+            t = self.clock()
+            wait = self.next_at - t
+            self.next_at = max(t, self.next_at) + self.interval
+        if wait > 0:
+            self.sleep(wait)
+
+
+def hosts_of(cidr: str, max_hosts: int) -> list[str]:
+    try:
+        net = ipaddress.ip_network(str(cidr), strict=False)
+    except ValueError as e:
+        raise DriverError(f"Invalid subnet {cidr!r}: {e}") from e
+    if net.version != 4:
+        raise DriverError("Only IPv4 subnets can be swept")
+    hosts = list(net.hosts()) if net.prefixlen < 31 else list(net)
+    if len(hosts) > max_hosts:
+        raise DriverError(f"{net} has {len(hosts)} addresses; at most {max_hosts} per sweep")
+    return [str(h) for h in hosts]
+
+
+class PingUnavailable(Exception):
+    pass
+
+
+def ping(ip: str, timeout: float) -> bool:
+    exe = shutil.which("ping")
+    if not exe:
+        raise PingUnavailable("ping is not installed")
+    try:
+        r = subprocess.run([exe, "-c", "1", "-W", str(max(1, int(round(timeout)))), "-n", ip],
+                           stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=timeout + 3)
+    except subprocess.TimeoutExpired:
+        return False
+    if r.returncode == 0:
+        return True
+    err = (r.stderr or b"").decode(errors="replace").lower()
+    if "permitted" in err or "permission" in err or "socket:" in err:
+        raise PingUnavailable(f"ping cannot run here: {err.strip()[:120]}")
+    return False
+
+
+def tcp_alive(ip: str, port: int, timeout: float) -> bool:
+    try:
+        with socket.create_connection((ip, port), timeout=timeout):
+            return True
+    except ConnectionRefusedError:
+        return True  # RST: something is there
+    except OSError:
+        return False
+
+
+def snmp_identify(ip: str, creds: list[dict], timeout: float) -> Optional[dict]:
+    for c in creds:
+        cred = Credential.from_wire(c)
+        if cred is None or not cred.kind.startswith("snmp"):
+            continue
+        try:
+            vals = SnmpDriver(ip, cred, timeout).get([OID_SYS_NAME, OID_SYS_DESCR, OID_SYS_OBJECT_ID])
+        except DriverError:
+            continue
+        if not vals:
+            continue
+        sys_name = str(vals.get(OID_SYS_NAME, "") or "").strip()
+        sys_descr = str(vals.get(OID_SYS_DESCR, "") or "").strip()
+        sys_oid = str(vals.get(OID_SYS_OBJECT_ID, "") or "").strip()
+        ident = identify(sys_descr, sys_oid)
+        return {
+            "credential_id": c.get("id"),
+            "sys_name": sys_name.split(".")[0] or None,
+            "sys_descr": sys_descr[:1000] or None,
+            "sys_object_id": sys_oid or None,
+            "vendor": ident["vendor"],
+            "platform": ident["platform"],
+            "os_version": ident["os_version"],
+        }
+    return None
+
+
+def run_sweep(payload: dict, ping_fn=ping, tcp_fn=tcp_alive, snmp_fn=snmp_identify, limiter: Optional[RateLimiter] = None) -> dict:
+    sw = payload["sweep"]
+    creds = (payload.get("credentials") or {}).get("snmp") or []
+    timeout = float(payload.get("timeout_sec") or 2)
+    hosts = hosts_of(sw["cidr"], int(sw.get("max_hosts") or 1024))
+    limiter = limiter or RateLimiter(float(sw.get("rate_pps") or 50))
+    single = len(hosts) == 1
+    state = {"ping": True}
+    warnings: list[str] = []
+    wlock = threading.Lock()
+    started = time.monotonic()
+
+    def warn(msg: str) -> None:
+        with wlock:
+            if msg not in warnings:
+                warnings.append(msg)
+
+    def check(ip: str) -> Optional[dict]:
+        via = None
+        if state["ping"]:
+            limiter.acquire()
+            try:
+                if ping_fn(ip, timeout):
+                    via = "icmp"
+            except PingUnavailable as e:
+                state["ping"] = False
+                warn(f"ICMP not used: {e}")
+        if not via and sw.get("tcp_check", True):
+            for port in TCP_PORTS:
+                limiter.acquire()
+                if tcp_fn(ip, port, timeout):
+                    via = f"tcp{port}"
+                    break
+        snmp = None
+        if creds and (via or single):
+            limiter.acquire()
+            snmp = snmp_fn(ip, creds, timeout)
+            if snmp and not via:
+                via = "snmp"
+        return {"ip": ip, "via": via, "snmp": snmp} if via else None
+
+    if not creds:
+        warn("No SNMP credential for sweeps: addresses only, no names or models")
+    with ThreadPoolExecutor(max_workers=max(1, min(MAX_WORKERS, len(hosts)))) as ex:
+        results = list(ex.map(check, hosts))
+    found = [r for r in results if r]
+    return {
+        "schema": SCHEMA,
+        "cidr": sw["cidr"],
+        "scanned": len(hosts),
+        "hosts": found,
+        "duration_ms": int((time.monotonic() - started) * 1000),
+        "methods": {"icmp": state["ping"], "tcp": bool(sw.get("tcp_check", True)), "snmp_credentials": len(creds)},
+        "warnings": warnings,
+    }
diff --git a/frontend/src/components/modals/DiscoveryModal.jsx b/frontend/src/components/modals/DiscoveryModal.jsx
index 31ed766..6f157cd 100644
--- a/frontend/src/components/modals/DiscoveryModal.jsx
+++ b/frontend/src/components/modals/DiscoveryModal.jsx
@@ -17,11 +17,13 @@ import {
   ClipboardList,
   GitPullRequestArrow,
   Link2,
-  Search
+  Search,
+  PackagePlus
 } from 'lucide-react';
 import { apiFetch } from '../../api/client';
 import InventoryTab from './InventoryTab';
 import ChangesTab from './ChangesTab';
+import NewDevicesTab from './NewDevicesTab';
 
 const KIND_LABELS = { ssh: 'SSH', snmp_v2c: 'SNMP v2c', snmp_v3: 'SNMP v3', api_token: 'API token' };
 const DRIVER_LABELS = {
@@ -617,7 +619,7 @@ export default function DiscoveryModal({ isOpen, onClose, activeSite, onToast })
             </div>
             <div>
               <h2 className="text-sm font-bold text-white tracking-wide">Device Discovery</h2>
-              <p className="text-[11px] text-neutral-400">Credentials, targets, inventory and NetBox changes · Phase 4</p>
+              <p className="text-[11px] text-neutral-400">Credentials, targets, inventory, NetBox changes and new devices · Phase 5</p>
             </div>
           </div>
           <div className="flex items-center gap-3">
@@ -637,7 +639,8 @@ export default function DiscoveryModal({ isOpen, onClose, activeSite, onToast })
             ['targets', `Targets (${targets.length})`, Server],
             ['credentials', `Credentials (${credentials.length})`, KeyRound],
             ['inventory', 'Inventory', ClipboardList],
-            ['changes', 'Changes', GitPullRequestArrow]
+            ['changes', 'Changes', GitPullRequestArrow],
+            ['newdevices', 'New devices', PackagePlus]
           ].map(([key, label, Icon]) => (
             <button
               key={key}
@@ -669,6 +672,16 @@ export default function DiscoveryModal({ isOpen, onClose, activeSite, onToast })
             />
           )}
           {tab === 'changes' && <ChangesTab onToast={onToast} focusId={focusChangeset} />}
+          {tab === 'newdevices' && (
+            <NewDevicesTab
+              credentials={credentials}
+              status={status}
+              drivers={DRIVER_LABELS}
+              onToast={onToast}
+              onTargetsChanged={reload}
+              onOpenInventory={() => setTab('inventory')}
+            />
+          )}
         </div>
       </div>
     </div>
diff --git a/frontend/src/components/modals/NewDevicesTab.jsx b/frontend/src/components/modals/NewDevicesTab.jsx
new file mode 100644
index 0000000..3f57ed1
--- /dev/null
+++ b/frontend/src/components/modals/NewDevicesTab.jsx
@@ -0,0 +1,604 @@
+import React, { useCallback, useEffect, useMemo, useState } from 'react';
+import {
+  Loader2, Plus, Trash2, Save, Radar, Ban, Undo2, Search, ChevronDown, ChevronRight, Settings2, Play, X,
+  CheckCircle2, AlertTriangle, PackagePlus, RefreshCw, Network
+} from 'lucide-react';
+import { apiFetch } from '../../api/client';
+
+// Phase 5: devices that are not in NetBox yet (LLDP/CDP neighbours, subnet sweeps, unknown targets).
+// Nothing is created in NetBox until a row is approved here.
+
+async function api(path, options = {}) {
+  const resp = await apiFetch(`/discovery${path}`, { ...options, body: options.body ? JSON.stringify(options.body) : undefined });
+  const data = await resp.json().catch(() => ({}));
+  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
+  return data;
+}
+
+const inputCls = 'w-full px-2.5 py-1.5 rounded-lg bg-[#1b1b1e] border border-neutral-700 text-xs text-neutral-100 focus:outline-none focus:border-violet-500';
+const btn = 'flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-40';
+const btnGrey = `${btn} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`;
+const CATEGORY_LABELS = { switch: 'Switch', router: 'Router', firewall: 'Firewall', ap: 'Access point', phone: 'Phone', server: 'Server', other: 'Other' };
+const SOURCE_LABELS = { neighbor: 'LLDP/CDP', sweep: 'Sweep', target: 'Target' };
+const STATUS_TABS = [['pending', 'Inbox'], ['ignored', 'Ignored'], ['created', 'Created'], ['failed', 'Failed']];
+const SWEEP_CLS = { queued: 'text-neutral-400', running: 'text-sky-300', done: 'text-emerald-300', failed: 'text-red-300', cancelled: 'text-neutral-500' };
+
+const timeAgo = (ts) => {
+  if (!ts) return '–';
+  const s = Math.round((Date.now() - ts) / 1000);
+  if (s < 60) return `${s}s ago`;
+  if (s < 3600) return `${Math.round(s / 60)}m ago`;
+  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
+  return `${Math.round(s / 86400)}d ago`;
+};
+
+// ------------------------------------------------------------------ scope + sweeps
+function ScopePanel({ sites, credentials, status, onToast, onSweepDone }) {
+  const [open, setOpen] = useState(false);
+  const [scope, setScope] = useState(null);
+  const [draft, setDraft] = useState(null);
+  const [newSubnet, setNewSubnet] = useState({ cidr: '', siteId: '', label: '' });
+  const [sweeps, setSweeps] = useState([]);
+  const [sweepCidr, setSweepCidr] = useState('');
+  const [busy, setBusy] = useState(false);
+  const snmpCreds = credentials.filter((c) => c.kind.startsWith('snmp'));
+
+  const load = useCallback(async () => {
+    try {
+      const [s, sw] = await Promise.all([api('/newdevices/scope'), api('/newdevices/sweeps')]);
+      setScope(s);
+      setDraft(s);
+      setSweeps(sw);
+    } catch (e) {
+      onToast?.(e.message, 'error');
+    }
+  }, [onToast]);
+  useEffect(() => {
+    load();
+  }, [load]);
+
+  // follow running sweeps
+  const active = sweeps.some((s) => ['queued', 'running'].includes(s.status));
+  useEffect(() => {
+    if (!active) return undefined;
+    const t = setInterval(async () => {
+      try {
+        const sw = await api('/newdevices/sweeps');
+        const finished = sw.filter((s) => s.status === 'done' && sweeps.find((o) => o.id === s.id && o.status !== 'done'));
+        setSweeps(sw);
+        if (finished.length) onSweepDone?.(finished);
+      } catch (_) {
+        /* next tick */
+      }
+    }, 2000);
+    return () => clearInterval(t);
+  }, [active, sweeps, onSweepDone]);
+
+  if (!scope || !draft) return null;
+  const dirty = JSON.stringify(scope) !== JSON.stringify(draft);
+  const siteName = (id) => sites.find((s) => s.id === id)?.name || '';
+
+  const save = async () => {
+    setBusy(true);
+    try {
+      const s = await api('/newdevices/scope', { method: 'PUT', body: draft });
+      setScope(s);
+      setDraft(s);
+      onToast?.('Scope saved', 'success');
+    } catch (e) {
+      onToast?.(e.message, 'error');
+    } finally {
+      setBusy(false);
+    }
+  };
+  const addSubnet = () => {
+    if (!newSubnet.cidr.trim()) return;
+    setDraft({ ...draft, subnets: [...draft.subnets, { cidr: newSubnet.cidr.trim(), siteId: newSubnet.siteId || null, label: newSubnet.label }] });
+    setNewSubnet({ cidr: '', siteId: '', label: '' });
+  };
+  const startSweep = async (cidr) => {
+    try {
+      const s = await api('/newdevices/sweeps', { method: 'POST', body: { cidr } });
+      onToast?.(s.warning || `Sweep of ${s.cidr} queued`, s.warning ? 'error' : 'success');
+      setSweeps(await api('/newdevices/sweeps'));
+      setSweepCidr('');
+    } catch (e) {
+      onToast?.(e.message, 'error');
+    }
+  };
+  const cancel = async (id) => {
+    try {
+      await api(`/newdevices/sweeps/${id}/cancel`, { method: 'POST' });
+      setSweeps(await api('/newdevices/sweeps'));
+    } catch (e) {
+      onToast?.(e.message, 'error');
+    }
+  };
+
+  return (
+    <div className="rounded-xl bg-[#1e1e22] border border-neutral-800" data-testid="scope-panel">
+      <button type="button" onClick={() => setOpen(!open)} className="w-full flex items-center gap-2 px-3 py-2.5 text-xs text-neutral-200">
+        {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
+        <Settings2 className="w-3.5 h-3.5 text-neutral-400" /> Scope & sweeps
+        <span className="ml-auto flex items-center gap-2 text-[10px] text-neutral-400">
+          {scope.subnets.length ? `${scope.subnets.length} allowed subnet(s)` : <span className="text-amber-300">no allowed subnets: sweeps and new targets are off</span>}
+          {active && <span className="flex items-center gap-1 text-sky-300"><Loader2 className="w-3 h-3 animate-spin" /> sweeping</span>}
+        </span>
+      </button>
+      {open && (
+        <div className="px-3 pb-3 space-y-3 text-xs">
+          {status && !status.sweepSupported && (
+            <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-amber-100">
+              No online collector can sweep. Update the collector to 0.5.0 (this script does) and restart it. Neighbours and unknown targets are listed without it.
+            </div>
+          )}
+          <div>
+            <div className="text-[11px] text-neutral-400 mb-1.5">
+              Allowed subnets. Sweeps run only inside them, and a new device gets a target only if its management IP is inside one.
+            </div>
+            <div className="rounded-lg border border-neutral-800 divide-y divide-neutral-800">
+              {draft.subnets.map((s, i) => (
+                <div key={s.cidr + i} className="flex items-center gap-2 px-2.5 py-1.5">
+                  <span className="font-mono text-neutral-100 w-40">{s.cidr}</span>
+                  <span className="text-neutral-400 w-40 truncate">{siteName(s.siteId) || '— any site —'}</span>
+                  <span className="text-neutral-500 flex-1 truncate">{s.label}</span>
+                  <button type="button" className="text-sky-300 hover:text-sky-200 flex items-center gap-1" disabled={dirty} title={dirty ? 'Save the scope first' : 'Sweep this subnet (at most /22)'} onClick={() => startSweep(s.cidr)}>
+                    <Play className="w-3 h-3" /> Sweep
+                  </button>
+                  <button type="button" title="Remove" onClick={() => setDraft({ ...draft, subnets: draft.subnets.filter((_, j) => j !== i) })} className="p-1 text-neutral-500 hover:text-red-300"><Trash2 className="w-3.5 h-3.5" /></button>
+                </div>
+              ))}
+              <div className="flex items-center gap-2 px-2.5 py-1.5">
+                <input className={`${inputCls} !w-40 font-mono`} placeholder="10.10.0.0/24" value={newSubnet.cidr} onChange={(e) => setNewSubnet({ ...newSubnet, cidr: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && addSubnet()} />
+                <select className={`${inputCls} !w-40`} value={newSubnet.siteId} onChange={(e) => setNewSubnet({ ...newSubnet, siteId: e.target.value })}>
+                  <option value="">— any site —</option>
+                  {sites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
+                </select>
+                <input className={inputCls} placeholder="Label (optional)" value={newSubnet.label} onChange={(e) => setNewSubnet({ ...newSubnet, label: e.target.value })} />
+                <button type="button" className={btnGrey} onClick={addSubnet}><Plus className="w-3.5 h-3.5" /> Add</button>
+              </div>
+            </div>
+          </div>
+          <div className="grid grid-cols-4 gap-3">
+            <label className="space-y-1 text-[11px] text-neutral-400">
+              <span>Crawl depth (hops from the first targets)</span>
+              <input type="number" min="1" max="6" className={inputCls} value={draft.maxDepth} onChange={(e) => setDraft({ ...draft, maxDepth: Number(e.target.value) })} />
+            </label>
+            <label className="space-y-1 text-[11px] text-neutral-400">
+              <span>Sweep rate (packets / second)</span>
+              <input type="number" min="1" max="500" className={inputCls} value={draft.ratePps} onChange={(e) => setDraft({ ...draft, ratePps: Number(e.target.value) })} />
+            </label>
+            <label className="flex items-center gap-2 text-[11px] text-neutral-300 pt-5">
+              <input type="checkbox" checked={draft.tcpCheck} onChange={(e) => setDraft({ ...draft, tcpCheck: e.target.checked })} />
+              Also try TCP 22 / 443 (finds hosts that drop ping)
+            </label>
+            <div className="space-y-1 text-[11px] text-neutral-400">
+              <span>SNMP credentials to try (in order)</span>
+              <div className="space-y-1">
+                {snmpCreds.length === 0 && <div className="text-neutral-500">No SNMP credential yet</div>}
+                {snmpCreds.map((c) => (
+                  <label key={c.id} className="flex items-center gap-2 text-neutral-300">
+                    <input
+                      type="checkbox"
+                      checked={draft.snmpCredentialIds.includes(c.id)}
+                      onChange={(e) => setDraft({ ...draft, snmpCredentialIds: e.target.checked ? [...draft.snmpCredentialIds, c.id] : draft.snmpCredentialIds.filter((x) => x !== c.id) })}
+                    />
+                    {c.name}
+                  </label>
+                ))}
+              </div>
+            </div>
+          </div>
+          <div className="flex items-center gap-2">
+            <button type="button" className={`${btn} bg-violet-600 hover:bg-violet-500 text-white`} disabled={!dirty || busy} onClick={save}>
+              {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />} Save scope
+            </button>
+            {dirty && <button type="button" className={btnGrey} onClick={() => setDraft(scope)}>Undo</button>}
+            <span className="ml-auto flex items-center gap-2">
+              <input className={`${inputCls} !w-44 font-mono`} placeholder="Part of a subnet, e.g. 10.10.1.0/26" value={sweepCidr} onChange={(e) => setSweepCidr(e.target.value)} />
+              <button type="button" className={btnGrey} disabled={!sweepCidr.trim() || dirty} onClick={() => startSweep(sweepCidr.trim())}><Radar className="w-3.5 h-3.5" /> Sweep</button>
+            </span>
+          </div>
+          {sweeps.length > 0 && (
+            <div className="rounded-lg border border-neutral-800">
+              <div className="px-2.5 py-1.5 text-[11px] text-neutral-400 border-b border-neutral-800">Recent sweeps</div>
+              {sweeps.slice(0, 8).map((s) => (
+                <div key={s.id} className="flex items-center gap-3 px-2.5 py-1.5 text-[11px] border-b border-neutral-800/60 last:border-0" data-testid="sweep-row">
+                  <span className="font-mono text-neutral-100 w-36">{s.cidr}</span>
+                  <span className={`w-16 ${SWEEP_CLS[s.status]}`}>{s.status === 'running' ? <span className="flex items-center gap-1"><Loader2 className="w-3 h-3 animate-spin" /> running</span> : s.status}</span>
+                  <span className="text-neutral-400 flex-1">
+                    {s.status === 'done' ? `${s.scanned} addresses · ${s.alive} answered · ${s.snmp} via SNMP · ${s.added} new` : s.error || (s.candidateId ? 'probe of one device' : '')}
+                  </span>
+                  <span className="text-neutral-500">{timeAgo(s.finishedAt || s.createdAt)}</span>
+                  {['queued', 'running'].includes(s.status) && <button type="button" onClick={() => cancel(s.id)} className="text-neutral-400 hover:text-red-300">Cancel</button>}
+                </div>
+              ))}
+            </div>
+          )}
+        </div>
+      )}
+    </div>
+  );
+}
+
+// ------------------------------------------------------------------ approval form
+const L = ({ label, children, hint }) => (
+  <label className="space-y-1 text-[11px] text-neutral-400 block">
+    <span>{label}{hint && <span className="text-neutral-600"> · {hint}</span>}</span>
+    {children}
+  </label>
+);
+
+function ApproveForm({ candidate, credentials, sites, drivers, writeEnabled, onDone, onCancel, onToast }) {
+  const [data, setData] = useState(null);
+  const [form, setForm] = useState(null);
+  const [busy, setBusy] = useState(false);
+  const [error, setError] = useState('');
+
+  useEffect(() => {
+    let alive = true;
+    api(`/newdevices/candidates/${candidate.id}/suggest`)
+      .then((d) => {
+        if (!alive) return;
+        setData(d);
+        const s = d.suggestion;
+        setForm({
+          name: s.name,
+          siteId: s.siteId || '',
+          roleId: s.roleId || '',
+          deviceTypeId: s.deviceTypeId || (s.newType ? 'new' : ''),
+          newModel: s.newType?.model || '',
+          newManufacturer: s.newType?.manufacturer || '',
+          platformId: s.platformId || '',
+          serial: s.serial,
+          createTarget: s.createTarget,
+          topoSiteId: s.topoSiteId || '',
+          driver: s.driver,
+          credentialId: s.credentialId || '',
+          snmpCredentialId: s.snmpCredentialId || '',
+          runInventory: s.runInventory
+        });
+      })
+      .catch((e) => setError(e.message));
+    return () => {
+      alive = false;
+    };
+  }, [candidate.id]);
+
+  if (error && !data) return <div className="text-[11px] text-red-300 px-3 py-2">{error}</div>;
+  if (!data || !form) return <div className="px-3 py-3 text-[11px] text-neutral-400 flex items-center gap-2"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Reading NetBox sites, roles and types…</div>;
+  const o = data.options;
+  const set = (k) => (e) => setForm({ ...form, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
+  const s = data.suggestion;
+  const primary = credentials.filter((c) => c.kind === 'ssh' || c.kind === 'api_token');
+  const snmp = credentials.filter((c) => c.kind.startsWith('snmp'));
+  const canTarget = Boolean(candidate.ip) && candidate.inScope;
+
+  const submit = async () => {
+    setBusy(true);
+    setError('');
+    try {
+      const body = {
+        name: form.name,
+        siteId: Number(form.siteId) || null,
+        roleId: Number(form.roleId) || null,
+        deviceTypeId: form.deviceTypeId && form.deviceTypeId !== 'new' ? Number(form.deviceTypeId) : null,
+        newType: form.deviceTypeId === 'new' ? { model: form.newModel, manufacturer: form.newManufacturer } : null,
+        platformId: Number(form.platformId) || null,
+        serial: form.serial,
+        createTarget: form.createTarget,
+        topoSiteId: form.topoSiteId || null,
+        driver: form.driver,
+        credentialId: form.credentialId || null,
+        snmpCredentialId: form.snmpCredentialId || null,
+        runInventory: form.runInventory
+      };
+      const r = await api(`/newdevices/candidates/${candidate.id}/approve`, { method: 'POST', body });
+      onToast?.(`${r.notes.join(' · ')}`, 'success');
+      onDone(r);
+    } catch (e) {
+      setError(e.message);
+    } finally {
+      setBusy(false);
+    }
+  };
+
+  return (
+    <div className="p-3.5 bg-[#1b1b20] border-t border-violet-500/30 space-y-3" data-testid="approve-form">
+      {!writeEnabled && (
+        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-100">
+          Writing to NetBox is OFF. Turn it on in the Changes tab (Policies & safety) to create devices.
+        </div>
+      )}
+      <div className="grid grid-cols-4 gap-2.5">
+        <L label="Name in NetBox"><input className={inputCls} value={form.name} onChange={set('name')} /></L>
+        <L label="NetBox site" hint={s.siteId ? 'suggested' : 'choose'}>
+          <select className={inputCls} value={form.siteId} onChange={set('siteId')}>
+            <option value="">— choose —</option>
+            {o.sites.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
+          </select>
+        </L>
+        <L label="Role" hint={s.roleId ? `suggested for ${CATEGORY_LABELS[candidate.category] || candidate.category}` : 'choose'}>
+          <select className={inputCls} value={form.roleId} onChange={set('roleId')}>
+            <option value="">— choose —</option>
+            {o.roles.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
+          </select>
+        </L>
+        <L label="Platform" hint="optional">
+          <select className={inputCls} value={form.platformId} onChange={set('platformId')}>
+            <option value="">— none —</option>
+            {o.platforms.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
+          </select>
+        </L>
+        <L label="Device type" hint={s.deviceTypeId ? 'matched by model' : candidate.model ? `no type for ${candidate.model}` : 'choose'}>
+          <select className={inputCls} value={form.deviceTypeId} onChange={set('deviceTypeId')}>
+            <option value="">— choose —</option>
+            <option value="new">+ New device type…</option>
+            {o.types.map((x) => <option key={x.id} value={x.id}>{x.manufacturer ? `${x.manufacturer} · ` : ''}{x.model}{x.part_number ? ` (${x.part_number})` : ''}</option>)}
+          </select>
+        </L>
+        {form.deviceTypeId === 'new' ? (
+          <>
+            <L label="New type: model"><input className={inputCls} value={form.newModel} onChange={set('newModel')} placeholder="WS-C2960X-48TS-L" /></L>
+            <L label="New type: manufacturer">
+              <input className={inputCls} list="nd-manufacturers" value={form.newManufacturer} onChange={set('newManufacturer')} placeholder="Cisco" />
+              <datalist id="nd-manufacturers">{o.manufacturers.map((m) => <option key={m.id} value={m.name} />)}</datalist>
+            </L>
+          </>
+        ) : (
+          <div className="col-span-2" />
+        )}
+        <L label="Serial" hint="optional"><input className={`${inputCls} font-mono`} value={form.serial} onChange={set('serial')} /></L>
+      </div>
+
+      <div className="rounded-lg border border-neutral-800 p-2.5 space-y-2">
+        {s.targetExists ? (
+          <div className="text-[11px] text-neutral-300">Its existing target will be linked to the new NetBox device.</div>
+        ) : (
+          <label className={`flex items-center gap-2 text-[11px] ${canTarget ? 'text-neutral-200' : 'text-neutral-500'}`}>
+            <input type="checkbox" disabled={!canTarget} checked={form.createTarget && canTarget} onChange={set('createTarget')} />
+            Create a target for {candidate.ip || 'it'} so the collector reads it
+            {!candidate.ip && <span className="text-neutral-500">(no management IP known)</span>}
+            {candidate.ip && !candidate.inScope && <span className="text-amber-300">({candidate.ip} is outside the allowed subnets)</span>}
+          </label>
+        )}
+        {(s.targetExists || (form.createTarget && canTarget)) && (
+          <div className="grid grid-cols-4 gap-2.5">
+            {!s.targetExists && (
+              <>
+                <L label="TopoForge site">
+                  <select className={inputCls} value={form.topoSiteId} onChange={set('topoSiteId')}>
+                    <option value="">— none —</option>
+                    {sites.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
+                  </select>
+                </L>
+                <L label="Driver">
+                  <select className={inputCls} value={form.driver} onChange={set('driver')}>
+                    {Object.entries(drivers).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
+                  </select>
+                </L>
+                <L label="Primary credential (SSH / API)">
+                  <select className={inputCls} value={form.credentialId} onChange={set('credentialId')}>
+                    <option value="">— none —</option>
+                    {primary.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
+                  </select>
+                </L>
+                <L label="SNMP credential">
+                  <select className={inputCls} value={form.snmpCredentialId} onChange={set('snmpCredentialId')}>
+                    <option value="">— none —</option>
+                    {snmp.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
+                  </select>
+                </L>
+              </>
+            )}
+            <label className="flex items-center gap-2 text-[11px] text-neutral-300 col-span-4">
+              <input type="checkbox" checked={form.runInventory} onChange={set('runInventory')} />
+              Run the inventory for it right away (interfaces, IPs and cables then come as change sets)
+            </label>
+          </div>
+        )}
+      </div>
+
+      {error && <div className="text-[11px] text-red-300 bg-red-500/10 border border-red-500/30 rounded-lg px-2.5 py-1.5">{error}</div>}
+      <div className="flex justify-end gap-2">
+        <button type="button" className={btnGrey} onClick={onCancel}>Cancel</button>
+        <button type="button" disabled={busy || !writeEnabled} onClick={submit} className={`${btn} bg-violet-600 hover:bg-violet-500 text-white`}>
+          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <PackagePlus className="w-3.5 h-3.5" />} Create in NetBox
+        </button>
+      </div>
+    </div>
+  );
+}
+
+// ------------------------------------------------------------------ tab
+export default function NewDevicesTab({ credentials, status, drivers, onToast, onOpenInventory, onTargetsChanged }) {
+  const [statusTab, setStatusTab] = useState('pending');
+  const [data, setData] = useState({ candidates: [], counts: {} });
+  const [loading, setLoading] = useState(false);
+  const [category, setCategory] = useState('');
+  const [query, setQuery] = useState('');
+  const [openId, setOpenId] = useState(null);
+  const [sites, setSites] = useState([]);
+  const [writeEnabled, setWriteEnabled] = useState(false);
+  const [lastCreated, setLastCreated] = useState(null);
+
+  const load = useCallback(async (st = statusTab) => {
+    setLoading(true);
+    try {
+      setData(await api(`/newdevices/candidates?status=${st}`));
+    } catch (e) {
+      onToast?.(e.message, 'error');
+    } finally {
+      setLoading(false);
+    }
+  }, [statusTab, onToast]);
+  useEffect(() => {
+    load(statusTab);
+  }, [statusTab, load]);
+  useEffect(() => {
+    apiFetch('/sites').then((r) => r.json()).then((s) => setSites(Array.isArray(s) ? s : [])).catch(() => {});
+    api('/policies').then((p) => setWriteEnabled(p.writeEnabled)).catch(() => {});
+  }, []);
+
+  const rows = useMemo(() => {
+    const q = query.trim().toLowerCase();
+    return data.candidates.filter((c) => (!category || c.category === category) &&
+      (!q || [c.name, c.ip, c.model, c.serial, c.foundVia, c.vendor].some((v) => String(v || '').toLowerCase().includes(q))));
+  }, [data, category, query]);
+  const catCounts = useMemo(() => {
+    const m = {};
+    for (const c of data.candidates) m[c.category] = (m[c.category] || 0) + 1;
+    return m;
+  }, [data]);
+
+  // a filter on a category that has no rows left (e.g. after ignoring the last one) shows everything again
+  useEffect(() => {
+    if (category && !catCounts[category]) setCategory('');
+  }, [category, catCounts]);
+
+  const act = async (c, action) => {
+    try {
+      const r = await api(`/newdevices/candidates/${c.id}/${action}`, { method: 'POST' });
+      if (action === 'probe') onToast?.(r.warning || `Probing ${c.ip} with SNMP…`, r.warning ? 'error' : 'success');
+      load();
+    } catch (e) {
+      onToast?.(e.message, 'error');
+    }
+  };
+
+  return (
+    <div className="space-y-3">
+      <p className="text-[11px] text-neutral-400">
+        Devices that are not in NetBox yet: LLDP/CDP neighbours of your targets, addresses that answer a subnet sweep, and targets that match no NetBox device.
+        Nothing is created until you press <b>Create in NetBox</b> on a row.
+      </p>
+      <ScopePanel sites={sites} credentials={credentials} status={status} onToast={onToast} onSweepDone={() => load()} />
+
+      {lastCreated && (
+        <div className="flex items-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-100" data-testid="created-banner">
+          <CheckCircle2 className="w-4 h-4 text-emerald-300" />
+          <span className="flex-1">{lastCreated.notes.join(' · ')}</span>
+          {lastCreated.runId && <button type="button" className={btnGrey} onClick={() => onOpenInventory?.(lastCreated.runId)}>Open inventory</button>}
+          <button type="button" onClick={() => setLastCreated(null)} className="p-0.5 opacity-70 hover:opacity-100"><X className="w-3.5 h-3.5" /></button>
+        </div>
+      )}
+
+      <div className="flex flex-wrap items-center gap-2">
+        {STATUS_TABS.map(([k, label]) => (
+          <button key={k} type="button" onClick={() => { setStatusTab(k); setOpenId(null); }}
+            className={`px-2.5 py-1 rounded-lg border text-[11px] ${statusTab === k ? 'border-violet-500/60 bg-violet-500/15 text-white' : 'border-neutral-800 text-neutral-400 hover:text-neutral-200'}`}>
+            {label} {data.counts[k] ? `(${data.counts[k]})` : ''}
+          </button>
+        ))}
+        <span className="w-px h-5 bg-neutral-800 mx-1" />
+        {Object.entries(CATEGORY_LABELS).filter(([k]) => catCounts[k]).map(([k, label]) => (
+          <button key={k} type="button" onClick={() => setCategory(category === k ? '' : k)}
+            className={`px-2 py-1 rounded-lg border text-[11px] ${category === k ? 'border-sky-500/60 bg-sky-500/15 text-sky-100' : 'border-neutral-800 text-neutral-400 hover:text-neutral-200'}`}>
+            {label} {catCounts[k]}
+          </button>
+        ))}
+        <div className="relative ml-auto w-56">
+          <Search className="w-3.5 h-3.5 absolute left-2.5 top-2 text-neutral-500" />
+          <input className={`${inputCls} pl-8`} placeholder="Filter name, IP, model…" value={query} onChange={(e) => setQuery(e.target.value)} />
+        </div>
+        <button type="button" className={btnGrey} onClick={() => load()} title="Refresh">{loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}</button>
+      </div>
+
+      {rows.length === 0 && (
+        <div className="text-xs text-neutral-500 py-8 text-center">
+          {statusTab === 'pending'
+            ? 'Nothing waiting. Run an inventory (neighbours of linked targets are listed after each run) or sweep an allowed subnet.'
+            : 'Nothing here.'}
+        </div>
+      )}
+
+      {rows.length > 0 && (
+        <div className="rounded-xl border border-neutral-800 overflow-hidden">
+          <table className="w-full text-[11px]">
+            <thead className="bg-[#1b1b1e] text-neutral-500 text-left">
+              <tr>
+                <th className="font-normal px-3 py-2">Device</th>
+                <th className="font-normal py-2 pr-2">Kind</th>
+                <th className="font-normal py-2 pr-2">Model / serial</th>
+                <th className="font-normal py-2 pr-2">Found via</th>
+                <th className="font-normal py-2 pr-2">Last seen</th>
+                <th className="font-normal py-2 pr-3 text-right" />
+              </tr>
+            </thead>
+            <tbody>
+              {rows.map((c) => (
+                <React.Fragment key={c.id}>
+                  <tr className={`border-t border-neutral-800 align-top ${openId === c.id ? 'bg-violet-500/5' : ''}`} data-testid="candidate-row">
+                    <td className="px-3 py-2">
+                      <div className="text-white font-medium">{c.name || <span className="text-neutral-500">(no name)</span>}</div>
+                      <div className="flex items-center gap-1.5 mt-0.5">
+                        <span className="font-mono text-neutral-400">{c.ip || 'no IP'}</span>
+                        {c.ip && (c.inScope
+                          ? <span className="px-1 rounded border border-emerald-500/30 text-emerald-300 text-[10px]" title={`inside ${c.subnet}`}>in scope</span>
+                          : <span className="px-1 rounded border border-neutral-700 text-neutral-500 text-[10px]" title="Outside the allowed subnets: no target, no probe">outside scope</span>)}
+                      </div>
+                    </td>
+                    <td className="py-2 pr-2">
+                      <div className="text-neutral-200">{CATEGORY_LABELS[c.category] || c.category}</div>
+                      <div className="text-neutral-500">{[c.vendor, c.platform].filter(Boolean).join(' · ') || '–'}</div>
+                    </td>
+                    <td className="py-2 pr-2 font-mono">
+                      <div className="text-neutral-200">{c.model || '–'}</div>
+                      <div className="text-neutral-500">{c.serial || ''}</div>
+                    </td>
+                    <td className="py-2 pr-2 text-neutral-400">
+                      <span className="px-1 mr-1 rounded bg-neutral-800 text-neutral-300 text-[10px]">{SOURCE_LABELS[c.source]}</span>
+                      {c.foundVia}
+                      {c.source === 'neighbor' && <span className="text-neutral-600"> · hop {c.depth}</span>}
+                      {c.result && <div className={c.status === 'failed' ? 'text-red-300' : 'text-emerald-300/90'}>{c.result}</div>}
+                    </td>
+                    <td className="py-2 pr-2 text-neutral-500">{timeAgo(c.lastSeen)}{c.seenCount > 1 ? ` · ${c.seenCount}×` : ''}</td>
+                    <td className="py-2 pr-3">
+                      <div className="flex justify-end gap-1">
+                        {['pending', 'failed'].includes(c.status) && (
+                          <>
+                            <button type="button" className={`${btn} bg-violet-600/20 border border-violet-500/40 text-violet-100 hover:bg-violet-600/30`} onClick={() => setOpenId(openId === c.id ? null : c.id)}>
+                              <PackagePlus className="w-3.5 h-3.5" /> Create in NetBox
+                            </button>
+                            {c.ip && c.inScope && <button type="button" title="Ask it with SNMP (name, model)" className={btnGrey} onClick={() => act(c, 'probe')}><Network className="w-3.5 h-3.5" /></button>}
+                            <button type="button" title="Ignore: never list it again" className={btnGrey} onClick={() => act(c, 'ignore')}><Ban className="w-3.5 h-3.5" /></button>
+                          </>
+                        )}
+                        {c.status === 'ignored' && <button type="button" className={btnGrey} onClick={() => act(c, 'unignore')}><Undo2 className="w-3.5 h-3.5" /> Back to inbox</button>}
+                        {c.status === 'created' && c.netboxDeviceId && <span className="text-emerald-300">NetBox #{c.netboxDeviceId}</span>}
+                      </div>
+                    </td>
+                  </tr>
+                  {openId === c.id && (
+                    <tr>
+                      <td colSpan={6} className="p-0">
+                        <ApproveForm
+                          candidate={c}
+                          credentials={credentials}
+                          sites={sites}
+                          drivers={drivers}
+                          writeEnabled={writeEnabled}
+                          onToast={onToast}
+                          onCancel={() => setOpenId(null)}
+                          onDone={(r) => {
+                            setOpenId(null);
+                            setLastCreated(r);
+                            onTargetsChanged?.();
+                            load();
+                          }}
+                        />
+                      </td>
+                    </tr>
+                  )}
+                </React.Fragment>
+              ))}
+            </tbody>
+          </table>
+        </div>
+      )}
+      {statusTab === 'pending' && rows.some((c) => !c.ip) && (
+        <p className="text-[10px] text-neutral-500 flex items-center gap-1"><AlertTriangle className="w-3 h-3" /> Rows without an IP can be created in NetBox, but get no target until their management IP is known.</p>
+      )}
+    </div>
+  );
+}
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
- Device Discovery phase 5: \"New devices\" inbox for devices that are not in NetBox yet: LLDP/CDP
  neighbours of linked targets (crawl up to a set number of hops), subnet sweeps by the collector
  (0.5.0: ping, TCP 22/443, SNMP identity; only inside allowed subnets, rate limited) and targets that
  match no NetBox device. Filters by kind; ignore list.
- Approving a row creates the NetBox device (site, role, type, platform suggested and editable; new
  device types can be created), optionally a target inside the allowed subnets and an inventory run.
  Nothing is created without approval; duplicates by name or serial are refused. Audit:
  DISCOVERY_DEVICE_CREATE.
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

 1) Deploy frontend, restart backend AND collector (collector goes to 0.5.0)
      sudo cp -r frontend/dist/. /var/www/topoforge/
      sudo systemctl restart topoforge topoforge-collector
      sudo journalctl -u topoforge-collector -n 5 --no-pager     # expect: collector 0.5.0 started
    Collector on another (offline) server: run this script there too, or copy collector/ over
    (keep its .venv and wheels), then restart it. Sweeps wait until a 0.5.0 collector is online.
    ICMP uses the system "ping" (package iputils-ping); without it the sweep uses TCP 22/443 + SNMP.

 2) Device Discovery > New devices > Scope & sweeps:
      - add the management subnets you allow (and their TopoForge site), Save scope
      - tick the SNMP credentials sweeps may try
      - tell your security team before the first sweep; keep the rate low (50/s default)
    Neighbours need no setup: run an inventory on a site, the inbox fills after the run.

 3) Create in NetBox on a row (Changes > "Allow writing to NetBox" must be ON):
    check name, site, role and type, choose credentials for the target, Create.
    Then Inventory > the new run > Create change set > approve > Apply (interfaces, IPs, cables).
    The NetBox token needs add on dcim.device (and dcim.device-type / manufacturer for new types).

 4) Commit and push
      git add -A
      git status --short | grep -Ei "\.db$|\.db-|\.sqlite|\.env$|patch-backup|dist/|wheels/|\.venv/" || echo clean
      git commit -m "Device discovery phase 5: new devices inbox, subnet sweeps, approval (8.0.0)"
      git tag -a v8.0.0 -m "TopoForge 8.0.0"
      git pull --rebase origin main && git push origin main --follow-tags

Rollback: copy the files back from the backup folder, delete backend/modules/discovery/newdevices.*,
collector/topoforge_collector/sweep.py, collector/tests/test_sweep.py and
frontend/src/components/modals/NewDevicesTab.jsx, rebuild, restart both services. The two new tables
stay unused (drop them with sqlite3 if you want). Devices created in NetBox stay (audit log).
MSG
