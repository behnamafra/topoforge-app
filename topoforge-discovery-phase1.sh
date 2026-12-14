#!/usr/bin/env bash
# TopoForge - Device Discovery Phase 1: read-only inventory and drift report
#
#  Collector  New job kind "facts" (collector 0.2.0). Reads model, serial, OS version and
#             stack / HA / FEX members with read-only commands only:
#               SNMP     ENTITY-MIB (entPhysicalTable), every device
#               IOS/XE   show version, show inventory, show switch
#               NX-OS    show version, show inventory, show fex
#               Junos    show version, show chassis hardware, show chassis cluster status
#               FortiOS  REST GET /monitor/system/status and /monitor/system/ha-peer
#             SSH/API results win, SNMP fills gaps. Parsers are tested on recorded outputs.
#  Backend    Inventory runs (all / site / one target), progress, cancel, retention (30 runs).
#             Drift report per device: match, drift, missing members, serial conflict,
#             not linked, unreachable. NetBox is only READ (GET); nothing is written.
#             CSV export. Audit events INVENTORY_RUN / RUN_CANCEL.
#  UI         Device Discovery > Inventory tab: run, progress, status filter, search,
#             expandable details (device vs NetBox per field, members), CSV, Re-compare.
#
# Requires: topoforge-discovery-phase0.sh applied, and the collector/ folder present.
# Works with or without topoforge-webssh-hardening.sh.
# Usage:    cd ~/topoforge-app && bash topoforge-discovery-phase1.sh
set -euo pipefail
cd "${1:-$(pwd)}"

[[ -f backend/server.js && -d frontend/src ]] || { echo "ERROR: run from topoforge-app root." >&2; exit 1; }
[[ -f backend/modules/discovery/discovery.service.js && -f backend/services/crypto.service.js ]] \
  || { echo "ERROR: apply topoforge-discovery-phase0.sh first (modules/discovery missing)." >&2; exit 1; }
if [[ -f backend/modules/discovery/inventory.service.js ]]; then echo "Already applied (inventory.service.js exists)."; exit 0; fi
[[ -f collector/topoforge_collector/runner.py ]] \
  || { echo "ERROR: collector/ folder not found. Copy it from the server where Phase 0 was applied (see the offline guide), then run this again." >&2; exit 1; }

BACKUP_DIR=".patch-backup-phase1-$(date +%Y%m%d-%H%M%S)"
FILES=(backend/modules/discovery/discovery.db.js backend/modules/discovery/discovery.routes.js
       backend/modules/discovery/discovery.service.js backend/services/auditLog.service.js
       collector/README.md collector/topoforge_collector/__init__.py collector/topoforge_collector/main.py
       collector/topoforge_collector/runner.py collector/topoforge_collector/drivers/base.py
       collector/topoforge_collector/drivers/fortigate.py collector/topoforge_collector/drivers/snmp.py
       collector/topoforge_collector/drivers/ssh_cli.py frontend/src/components/modals/DiscoveryModal.jsx)
PATCH_FILE="$(mktemp)"
trap 'rm -f -- "$PATCH_FILE"' EXIT
cat > "$PATCH_FILE" <<'PATCH_EOF'
diff --git a/backend/modules/discovery/discovery.db.js b/backend/modules/discovery/discovery.db.js
index 47e6fb8..7ba3c81 100644
--- a/backend/modules/discovery/discovery.db.js
+++ b/backend/modules/discovery/discovery.db.js
@@ -61,6 +61,30 @@ db.exec(`
     collected_at INTEGER NOT NULL
   );
   CREATE INDEX IF NOT EXISTS idx_discovery_results_target ON discovery_results(target_id, collected_at);
+
+  -- Phase 1: an inventory run = one 'facts' job per target, reported together
+  CREATE TABLE IF NOT EXISTS discovery_runs (
+    id TEXT PRIMARY KEY,
+    scope TEXT NOT NULL CHECK (scope IN ('all', 'site', 'target')),
+    scope_id TEXT,
+    scope_label TEXT DEFAULT '',
+    requested_by TEXT DEFAULT '',
+    status TEXT NOT NULL CHECK (status IN ('running', 'done', 'cancelled')),
+    total INTEGER NOT NULL DEFAULT 0,
+    created_at INTEGER NOT NULL,
+    finished_at INTEGER,
+    report_json TEXT,
+    report_at INTEGER
+  );
+  CREATE INDEX IF NOT EXISTS idx_discovery_runs_created ON discovery_runs(created_at);
+
+  CREATE TABLE IF NOT EXISTS discovery_run_jobs (
+    run_id TEXT NOT NULL,
+    job_id TEXT NOT NULL,
+    target_id TEXT NOT NULL,
+    PRIMARY KEY (run_id, job_id)
+  );
+  CREATE INDEX IF NOT EXISTS idx_discovery_run_jobs_job ON discovery_run_jobs(job_id);
 `);
 
 module.exports = { db };
diff --git a/backend/modules/discovery/discovery.routes.js b/backend/modules/discovery/discovery.routes.js
index baf1e08..85ba580 100644
--- a/backend/modules/discovery/discovery.routes.js
+++ b/backend/modules/discovery/discovery.routes.js
@@ -3,6 +3,7 @@ const crypto = require('crypto');
 const { requireAuth, requireAdmin } = require('../../middleware/auth');
 const { getOrCreateConfigSecret } = require('../../services/crypto.service');
 const svc = require('./discovery.service');
+const inventory = require('./inventory.service');
 
 // ------------------------------------------------------------------ admin API (/api/discovery)
 const router = express.Router();
@@ -32,6 +33,31 @@ router.delete('/targets/:id', wrap((req) => svc.deleteTarget(req.params.id)));
 router.post('/targets/import-site/:siteId', wrap((req) => svc.importTargetsFromSite(req.params.siteId, req.body || {})));
 router.post('/targets/:id/probe', wrap((req) => svc.enqueueJob(req.params.id, 'probe', req.user?.username)));
 
+// ---- Phase 1: inventory runs + drift report (read-only)
+const wrapAsync = (fn) => async (req, res) => {
+  try {
+    const out = await fn(req, res);
+    if (out !== undefined) res.json(out);
+  } catch (err) {
+    const status = err instanceof svc.DiscoveryError ? err.status : 500;
+    if (status === 500) console.error('[Discovery]', err);
+    res.status(status).json({ error: status === 500 ? 'Internal error' : err.message });
+  }
+};
+router.get('/runs', wrap((req) => inventory.listRuns(req.query.limit)));
+router.post('/runs', wrap((req) => inventory.startRun(req.body || {}, req.user?.username)));
+router.get('/runs/:id', wrap((req) => inventory.getRun(req.params.id)));
+router.post('/runs/:id/cancel', wrap((req) => inventory.cancelRun(req.params.id)));
+router.get('/runs/:id/report', wrapAsync((req) => inventory.buildReport(req.params.id, { refresh: req.query.refresh === '1' })));
+router.get('/runs/:id/report.csv', wrapAsync(async (req, res) => {
+  const report = await inventory.buildReport(req.params.id);
+  const stamp = new Date(report.generatedAt).toISOString().slice(0, 16).replace(/[:T]/g, '-');
+  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
+  res.setHeader('Content-Disposition', `attachment; filename="topoforge-inventory-${stamp}.csv"`);
+  res.send(inventory.reportToCsv(report));
+  return undefined;
+}));
+
 router.get('/jobs', wrap((req) => svc.listJobs({ targetId: req.query.targetId, limit: req.query.limit })));
 router.get('/jobs/:id', wrap((req) => {
   const job = svc.getJob(req.params.id, { withResult: true });
@@ -75,8 +101,8 @@ collectorRouter.use(requireLocalCollector);
 collectorRouter.post('/lease', (req, res) => {
   const collectorId = String(req.body?.collector_id || '').slice(0, 120);
   if (!collectorId) return res.status(400).json({ error: 'collector_id required' });
-  svc.touchCollector(collectorId, req.body?.version);
   const caps = Array.isArray(req.body?.capabilities) ? req.body.capabilities.map(String) : [];
+  svc.touchCollector(collectorId, req.body?.version, caps);
   return res.json({ job_payload: svc.leaseJob(collectorId, caps) });
 });
 
diff --git a/backend/modules/discovery/discovery.service.js b/backend/modules/discovery/discovery.service.js
index 429830e..b8898d8 100644
--- a/backend/modules/discovery/discovery.service.js
+++ b/backend/modules/discovery/discovery.service.js
@@ -9,6 +9,7 @@ const { encryptJson, decryptJson } = require('../../services/crypto.service');
 const { validate } = require('./schemaValidator');
 
 const LEASE_MS = 5 * 60 * 1000;
+const JOB_TIMEOUT_SEC = { probe: 15, facts: 30 }; // per-command timeout handed to the collector
 const MAX_ATTEMPTS = 3;
 const RESULTS_KEEP_PER_TARGET = 20;
 const DRIVERS = ['auto', 'snmp', 'ios', 'nxos', 'junos', 'fortigate'];
@@ -230,11 +231,13 @@ function saveTarget(input, id = null) {
 function deleteTarget(id) {
   const row = db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(id);
   if (!row) throw new DiscoveryError('Target not found', 404);
+  const open = db.prepare("SELECT id FROM discovery_jobs WHERE target_id = ? AND status IN ('queued', 'running')").all(id).map((r) => r.id);
   db.transaction(() => {
     db.prepare("UPDATE discovery_jobs SET status = 'cancelled', finished_at = ? WHERE target_id = ? AND status IN ('queued', 'running')").run(now(), id);
     db.prepare('DELETE FROM discovery_results WHERE target_id = ?').run(id);
     db.prepare('DELETE FROM discovery_targets WHERE id = ?').run(id);
   })();
+  notifyFinished(open);
   return { success: true, name: row.name };
 }
 
@@ -276,7 +279,22 @@ function importTargetsFromSite(siteId, defaults = {}) {
 }
 
 // ---------------------------------------------------------------- jobs
+// Phase 1 registers a hook to close inventory runs when their last job ends (avoids a require cycle)
+let jobsFinishedHook = null;
+function onJobsFinished(fn) {
+  jobsFinishedHook = fn;
+}
+function notifyFinished(jobIds) {
+  if (!jobsFinishedHook || !jobIds.length) return;
+  try {
+    jobsFinishedHook(jobIds);
+  } catch (err) {
+    console.error('[Discovery] job-finished hook failed:', err.message);
+  }
+}
+
 function enqueueJob(targetId, kind, requestedBy) {
+  if (!['probe', 'facts'].includes(kind)) throw new DiscoveryError(`Unknown job kind ${kind}`);
   const target = db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(targetId);
   if (!target) throw new DiscoveryError('Target not found', 404);
   if (!target.credential_id && !target.snmp_credential_id) throw new DiscoveryError('Assign at least one credential to this target first');
@@ -329,10 +347,15 @@ function listJobs({ targetId, limit = 50 } = {}) {
 const leaseTx = db.transaction((collectorId, capabilities) => {
   const t = now();
   // Jobs whose lease expired too many times -> failed
+  const expired = db
+    .prepare("SELECT id FROM discovery_jobs WHERE status = 'running' AND lease_until < ? AND attempts >= ?")
+    .all(t, MAX_ATTEMPTS)
+    .map((r) => r.id);
   db.prepare(
     `UPDATE discovery_jobs SET status = 'failed', finished_at = ?, error = 'Collector lease expired ' || attempts || ' times'
      WHERE status = 'running' AND lease_until < ? AND attempts >= ?`
   ).run(t, t, MAX_ATTEMPTS);
+  leaseTx.expired = expired;
 
   const kinds = capabilities.length ? capabilities : ['probe'];
   const job = db
@@ -357,7 +380,9 @@ const leaseTx = db.transaction((collectorId, capabilities) => {
 });
 
 function leaseJob(collectorId, capabilities = []) {
+  leaseTx.expired = [];
   const job = leaseTx(collectorId, capabilities);
+  notifyFinished(leaseTx.expired);
   if (!job) return null;
   const target = db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(job.target_id);
   return {
@@ -373,7 +398,7 @@ function leaseJob(collectorId, capabilities = []) {
       primary: credentialForCollector(target.credential_id),
       snmp: credentialForCollector(target.snmp_credential_id)
     },
-    timeout_sec: 15
+    timeout_sec: JOB_TIMEOUT_SEC[job.kind] || 15
   };
 }
 
@@ -420,16 +445,21 @@ function completeJob(jobId, collectorId, { status, data, error }) {
       "UPDATE discovery_jobs SET status = ?, error = ?, finished_at = ?, lease_until = NULL WHERE id = ?"
     ).run(status === 'done' ? 'done' : 'failed', status === 'done' ? '' : String(error || 'failed').slice(0, 2000), t, jobId);
   })();
+  notifyFinished([jobId]);
   return getJob(jobId, { withResult: true });
 }
 
 // ---------------------------------------------------------------- collector health
-const collectorSeen = new Map(); // collectorId -> { lastSeenAt, version }
+const collectorSeen = new Map(); // collectorId -> { lastSeenAt, version, capabilities }
 
-function touchCollector(collectorId, version) {
+function touchCollector(collectorId, version, capabilities) {
   if (!collectorId) return;
   const prev = collectorSeen.get(collectorId);
-  collectorSeen.set(collectorId, { lastSeenAt: now(), version: version || prev?.version || '' });
+  collectorSeen.set(collectorId, {
+    lastSeenAt: now(),
+    version: version || prev?.version || '',
+    capabilities: Array.isArray(capabilities) ? capabilities.slice(0, 20) : prev?.capabilities || []
+  });
 }
 
 function getStatus() {
@@ -440,7 +470,15 @@ function getStatus() {
   const counts = Object.fromEntries(
     db.prepare('SELECT status, COUNT(*) AS c FROM discovery_jobs GROUP BY status').all().map((r) => [r.status, r.c])
   );
-  return { collectors, jobs: counts, drivers: DRIVERS, credentialKinds: CREDENTIAL_KINDS };
+  const online = collectors.filter((c) => c.online);
+  return {
+    collectors,
+    jobs: counts,
+    drivers: DRIVERS,
+    credentialKinds: CREDENTIAL_KINDS,
+    // Phase 1 needs a collector that advertises "facts" (collector >= 0.2.0)
+    inventorySupported: online.some((c) => (c.capabilities || []).includes('facts'))
+  };
 }
 
 module.exports = {
@@ -458,5 +496,6 @@ module.exports = {
   leaseJob,
   completeJob,
   touchCollector,
-  getStatus
+  getStatus,
+  onJobsFinished
 };
diff --git a/backend/modules/discovery/inventory.compare.js b/backend/modules/discovery/inventory.compare.js
new file mode 100644
index 0000000..65c036d
--- /dev/null
+++ b/backend/modules/discovery/inventory.compare.js
@@ -0,0 +1,192 @@
+/**
+ * Phase 1 drift rules: collected facts vs the NetBox device (pure functions, no I/O).
+ *
+ * Status of a row (first match wins):
+ *   pending        job not finished yet
+ *   unreachable    every transport failed (job error)
+ *   netbox_error   NetBox could not be read, so nothing was compared
+ *   unlinked       target has no NetBox device, or that device no longer exists
+ *   conflict       a serial seen on this device belongs to another NetBox device
+ *   drift          a NetBox field differs from the device (serial, model, OS version, VC members)
+ *   missing        stack / HA / FEX members that exist on the device but not in NetBox
+ *   match          everything compared is equal (info notes may still exist)
+ * Nothing here writes to NetBox: Phase 1 only reports.
+ */
+
+const OS_VERSION_FIELDS = ['os_version', 'software_version', 'sw_version', 'firmware_version', 'version'];
+const PLATFORM_TOKENS = { ios: ['ios', 'iosxe'], nxos: ['nxos'], junos: ['junos'], fortios: ['fortios', 'fortigate'] };
+const STATUS_ORDER = ['pending', 'unreachable', 'netbox_error', 'unlinked', 'conflict', 'drift', 'missing', 'match'];
+
+const norm = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
+const normModel = (v) => norm(v).replace(/^fortigate/, 'fg');
+const sameSerial = (a, b) => Boolean(a) && Boolean(b) && String(a).trim().toUpperCase() === String(b).trim().toUpperCase();
+
+/** 'equal' | 'suffix' (WS-C3750E-48PD vs WS-C3750E-48PD-S) | 'different' | 'unknown' */
+function compareModel(deviceModel, nbCandidates) {
+  const d = normModel(deviceModel);
+  const cands = nbCandidates.map(normModel).filter(Boolean);
+  if (!d || !cands.length) return 'unknown';
+  if (cands.includes(d)) return 'equal';
+  const close = cands.some((c) => {
+    const [short, long] = c.length < d.length ? [c, d] : [d, c];
+    return short.length >= 6 && long.startsWith(short) && long.length - short.length <= 2;
+  });
+  return close ? 'suffix' : 'different';
+}
+
+function platformMatches(platform, nbPlatform) {
+  const tokens = PLATFORM_TOKENS[platform];
+  if (!tokens || !nbPlatform) return null;
+  const names = [norm(nbPlatform.slug), norm(nbPlatform.name)];
+  if (platform === 'ios') {
+    // "nxos" contains no "ios", but be explicit: an NX-OS platform is never IOS
+    if (names.some((n) => n.includes('nxos'))) return false;
+  }
+  return names.some((n) => tokens.some((t) => n.includes(t)));
+}
+
+function osVersionFieldOf(nbDevice) {
+  const cf = nbDevice?.custom_fields || {};
+  return OS_VERSION_FIELDS.find((k) => Object.prototype.hasOwnProperty.call(cf, k)) || null;
+}
+
+/**
+ * @param {object} p
+ * @param {object} p.target      discovery target row (public shape)
+ * @param {object|null} p.job    { status, error }
+ * @param {object|null} p.facts  facts/v1 result
+ * @param {object|null} p.nb     NetBox device (with device_type.part_number filled) or null
+ * @param {object} p.index       { bySerial: Map<SERIAL, nbDevice[]>, vcMembers: Map<vcId, nbDevice[]> }
+ * @param {string|null} p.netboxError
+ */
+function compareDevice({ target, job, facts, nb, index, netboxError = null }) {
+  const issues = [];
+  const add = (code, severity, field, device, netbox, message) => issues.push({ code, severity, field, device: device ?? null, netbox: netbox ?? null, message });
+  const dev = facts?.device || null;
+  const row = {
+    targetId: target.id,
+    name: target.name,
+    mgmtIp: target.mgmtIp,
+    netboxDeviceId: target.netboxDeviceId || null,
+    jobStatus: job?.status || 'missing',
+    collectedAt: facts?.collected_at || null,
+    driver: facts?.driver || null,
+    warnings: facts?.warnings || [],
+    error: job?.status === 'failed' ? job.error || 'failed' : null,
+    device: dev,
+    netbox: null,
+    issues,
+    status: 'match'
+  };
+
+  if (!job || job.status === 'queued' || job.status === 'running') return { ...row, status: 'pending' };
+  if (job.status !== 'done' || !dev) return { ...row, status: job.status === 'cancelled' ? 'pending' : 'unreachable' };
+  if (netboxError) return { ...row, status: 'netbox_error', error: netboxError };
+
+  const serialOwners = (serial) => (serial ? index.bySerial.get(String(serial).trim().toUpperCase()) || [] : []);
+  const memberSerials = (dev.members || []).map((m) => m.serial);
+
+  if (!nb) {
+    const owners = serialOwners(dev.serial);
+    const hint = owners.length ? ` NetBox device "${owners[0].name}" (#${owners[0].id}) has this serial; link the target to it.` : '';
+    add(
+      'unlinked',
+      'info',
+      'device',
+      dev.hostname,
+      null,
+      target.netboxDeviceId
+        ? `NetBox device #${target.netboxDeviceId} no longer exists.${hint}`
+        : `Target is not linked to a NetBox device.${hint}`
+    );
+    return { ...row, status: 'unlinked' };
+  }
+
+  const vcId = nb.virtual_chassis?.id || null;
+  const vcMembers = vcId ? index.vcMembers.get(vcId) || [] : [];
+  const sameUnit = (other) => other.id === nb.id || (vcId && other.virtual_chassis?.id === vcId);
+  const osField = osVersionFieldOf(nb);
+  row.netbox = {
+    id: nb.id,
+    name: nb.name,
+    url: nb.url ? String(nb.url).replace('/api/', '/') : null,
+    model: nb.device_type?.model || null,
+    partNumber: nb.device_type?.part_number || null,
+    manufacturer: nb.device_type?.manufacturer?.name || null,
+    serial: nb.serial || '',
+    platform: nb.platform?.name || null,
+    osVersionField: osField,
+    osVersion: osField ? nb.custom_fields[osField] ?? null : null,
+    virtualChassis: vcId ? { id: vcId, name: nb.virtual_chassis.name, members: vcMembers.map((m) => ({ id: m.id, name: m.name, serial: m.serial || '', position: m.vc_position ?? null })) } : null,
+    site: nb.site?.name || null
+  };
+
+  // --- serial
+  const nbSerial = (nb.serial || '').trim();
+  if (dev.serial) {
+    if (!nbSerial) add('serial_empty', 'drift', 'serial', dev.serial, '', 'Serial is empty in NetBox');
+    else if (!sameSerial(nbSerial, dev.serial) && !memberSerials.some((s) => sameSerial(s, nbSerial))) {
+      add('serial_mismatch', 'drift', 'serial', dev.serial, nbSerial, 'NetBox serial differs from the device (hardware replaced, or wrong record)');
+    }
+    for (const other of serialOwners(dev.serial)) {
+      if (!sameUnit(other)) add('serial_conflict', 'conflict', 'serial', dev.serial, other.name, `Serial ${dev.serial} is recorded on another NetBox device "${other.name}" (#${other.id})`);
+    }
+  }
+
+  // --- model
+  const modelCmp = compareModel(dev.model, [nb.device_type?.part_number, nb.device_type?.model, nb.device_type?.slug]);
+  const nbModelText = nb.device_type?.part_number || nb.device_type?.model || null;
+  if (modelCmp === 'different') add('model_mismatch', 'drift', 'model', dev.model, nbModelText, 'Device model differs from the NetBox device type (compared with part number, model and slug)');
+  else if (modelCmp === 'suffix') add('model_suffix', 'info', 'model', dev.model, nbModelText, 'Model matches except for a suffix (e.g. -S, -E, -L)');
+
+  // --- OS version (only when NetBox has a field for it)
+  if (osField && dev.os_version) {
+    const nbVer = nb.custom_fields[osField];
+    if (nbVer === null || nbVer === undefined || String(nbVer).trim() === '') add('os_version_empty', 'info', 'os_version', dev.os_version, '', `Custom field "${osField}" is empty in NetBox`);
+    else if (String(nbVer).trim().toLowerCase() !== String(dev.os_version).trim().toLowerCase()) add('os_version_mismatch', 'drift', 'os_version', dev.os_version, String(nbVer), `Custom field "${osField}" differs from the running version`);
+  }
+
+  // --- hostname and platform (informational: often different on purpose)
+  if (dev.hostname && nb.name && dev.hostname.toLowerCase() !== String(nb.name).toLowerCase() && !(vcId && vcMembers.some((m) => String(m.name).toLowerCase() === dev.hostname.toLowerCase()))) {
+    add('hostname_differs', 'info', 'hostname', dev.hostname, nb.name, 'Device hostname differs from the NetBox name');
+  }
+  const pm = platformMatches(dev.platform, nb.platform);
+  if (pm === false) add('platform_differs', 'info', 'platform', dev.platform, nb.platform?.name, 'NetBox platform does not look like the detected OS');
+  else if (pm === null && dev.platform && !nb.platform) add('platform_empty', 'info', 'platform', dev.platform, null, 'Platform is empty in NetBox');
+
+  // --- members (stack / HA / chassis cluster / FEX)
+  for (const m of dev.members || []) {
+    const owners = serialOwners(m.serial);
+    const label = m.role === 'fex' ? `FEX ${m.position}` : `member ${m.position ?? '?'}${m.role ? ` (${m.role})` : ''}`;
+    if (!owners.length) {
+      add('member_missing', 'missing', 'members', `${label}: ${m.serial}${m.model ? ` ${m.model}` : ''}`, null, `${label} is not in NetBox`);
+      continue;
+    }
+    if (m.role === 'fex') continue; // a FEX is its own NetBox device: existing anywhere is fine
+    for (const other of owners) {
+      if (!sameUnit(other)) {
+        add('member_conflict', 'conflict', 'members', `${label}: ${m.serial}`, other.name, `Serial of ${label} is on NetBox device "${other.name}" (#${other.id}), which is not part of this device or its virtual chassis`);
+      }
+    }
+  }
+  const stackMembers = (dev.members || []).filter((m) => m.role !== 'fex');
+  if (vcId && stackMembers.length) {
+    for (const vm of vcMembers) {
+      if (vm.serial && !stackMembers.some((m) => sameSerial(m.serial, vm.serial))) {
+        add('vc_member_not_seen', 'drift', 'members', null, `${vm.name}: ${vm.serial}`, `NetBox virtual chassis member "${vm.name}" was not seen on the device (removed from the stack?)`);
+      }
+    }
+  }
+
+  const sev = new Set(issues.map((i) => i.severity));
+  const status = sev.has('conflict') ? 'conflict' : sev.has('drift') ? 'drift' : sev.has('missing') ? 'missing' : 'match';
+  return { ...row, status };
+}
+
+function summarize(rows) {
+  const counts = Object.fromEntries(STATUS_ORDER.map((s) => [s, 0]));
+  for (const r of rows) counts[r.status] = (counts[r.status] || 0) + 1;
+  return counts;
+}
+
+module.exports = { compareDevice, compareModel, platformMatches, osVersionFieldOf, summarize, STATUS_ORDER, OS_VERSION_FIELDS };
diff --git a/backend/modules/discovery/inventory.service.js b/backend/modules/discovery/inventory.service.js
new file mode 100644
index 0000000..50b4ede
--- /dev/null
+++ b/backend/modules/discovery/inventory.service.js
@@ -0,0 +1,316 @@
+/**
+ * Discovery Phase 1: inventory runs and the drift report (read-only - nothing is written to NetBox).
+ *
+ * A run queues one 'facts' job per enabled target in its scope. The collector executes them
+ * (SSH / SNMP / API, `show` commands only). The report joins each job's facts with the linked
+ * NetBox device and lists the differences (inventory.compare.js).
+ */
+const crypto = require('crypto');
+const { db } = require('./discovery.db');
+const svc = require('./discovery.service');
+const { compareDevice, summarize, STATUS_ORDER } = require('./inventory.compare');
+const { netboxFetchAll } = require('../../services/netbox.service');
+const { getNetboxConfig } = require('../../services/settings.service');
+
+const { DiscoveryError } = svc;
+const RUNS_KEEP = 30;
+const NETBOX_BATCH = 40; // ids / serials per query string (keeps URLs well under proxy limits)
+const now = () => Date.now();
+
+// ------------------------------------------------------------------ runs
+function runToPublic(row) {
+  if (!row) return null;
+  const counts = Object.fromEntries(
+    db
+      .prepare(
+        `SELECT j.status, COUNT(*) AS c FROM discovery_run_jobs rj JOIN discovery_jobs j ON j.id = rj.job_id
+         WHERE rj.run_id = ? GROUP BY j.status`
+      )
+      .all(row.id)
+      .map((r) => [r.status, r.c])
+  );
+  return {
+    id: row.id,
+    scope: row.scope,
+    scopeId: row.scope_id,
+    scopeLabel: row.scope_label,
+    requestedBy: row.requested_by,
+    status: row.status,
+    total: row.total,
+    progress: {
+      queued: counts.queued || 0,
+      running: counts.running || 0,
+      done: counts.done || 0,
+      failed: counts.failed || 0,
+      cancelled: counts.cancelled || 0
+    },
+    createdAt: row.created_at,
+    finishedAt: row.finished_at,
+    reportAt: row.report_at
+  };
+}
+
+function finishRunIfComplete(runId) {
+  const run = db.prepare('SELECT * FROM discovery_runs WHERE id = ?').get(runId);
+  if (!run || run.status !== 'running') return;
+  const open = db
+    .prepare(
+      `SELECT COUNT(*) AS c FROM discovery_run_jobs rj JOIN discovery_jobs j ON j.id = rj.job_id
+       WHERE rj.run_id = ? AND j.status IN ('queued', 'running')`
+    )
+    .get(runId).c;
+  if (open === 0) db.prepare("UPDATE discovery_runs SET status = 'done', finished_at = ? WHERE id = ?").run(now(), runId);
+}
+
+/** Called after every job result: closes runs whose last job just finished. */
+function onJobFinished(jobId) {
+  for (const r of db.prepare('SELECT run_id FROM discovery_run_jobs WHERE job_id = ?').all(jobId)) finishRunIfComplete(r.run_id);
+}
+
+function pruneRuns() {
+  const old = db.prepare('SELECT id FROM discovery_runs ORDER BY created_at DESC LIMIT -1 OFFSET ?').all(RUNS_KEEP);
+  const del = db.transaction((ids) => {
+    for (const { id } of ids) {
+      db.prepare('DELETE FROM discovery_run_jobs WHERE run_id = ?').run(id);
+      db.prepare('DELETE FROM discovery_runs WHERE id = ?').run(id);
+    }
+  });
+  del(old);
+}
+
+function startRun({ scope, siteId, targetId }, requestedBy) {
+  let targets;
+  let label;
+  if ((scope === 'target' && !targetId) || (scope === 'site' && !siteId)) {
+    throw new DiscoveryError(scope === 'site' ? 'siteId is required' : 'targetId is required');
+  }
+  targetId = targetId ? String(targetId) : null;
+  siteId = siteId ? String(siteId) : null;
+  if (scope === 'target') {
+    const t = db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(targetId);
+    if (!t) throw new DiscoveryError('Target not found', 404);
+    targets = [t];
+    label = t.name;
+  } else if (scope === 'site') {
+    const site = db.prepare('SELECT id, name FROM sites WHERE id = ?').get(siteId);
+    if (!site) throw new DiscoveryError('Site not found', 404);
+    targets = db.prepare('SELECT * FROM discovery_targets WHERE site_id = ?').all(siteId);
+    label = site.name;
+  } else if (scope === 'all') {
+    targets = db.prepare('SELECT * FROM discovery_targets').all();
+    label = 'All targets';
+  } else {
+    throw new DiscoveryError("scope must be 'all', 'site' or 'target'");
+  }
+  const runnable = targets.filter((t) => t.enabled && (t.credential_id || t.snmp_credential_id));
+  const skipped = targets.length - runnable.length;
+  if (!runnable.length) {
+    throw new DiscoveryError(targets.length ? 'No target in this scope is enabled with a credential assigned' : 'No targets in this scope');
+  }
+
+  const id = crypto.randomUUID();
+  db.transaction(() => {
+    db.prepare(
+      "INSERT INTO discovery_runs (id, scope, scope_id, scope_label, requested_by, status, total, created_at) VALUES (?, ?, ?, ?, ?, 'running', ?, ?)"
+    ).run(id, scope, scope === 'site' ? siteId : scope === 'target' ? targetId : null, label, requestedBy || '', runnable.length, now());
+    for (const t of runnable) {
+      const job = svc.enqueueJob(t.id, 'facts', requestedBy); // reuses a job already queued for this target
+      db.prepare('INSERT OR IGNORE INTO discovery_run_jobs (run_id, job_id, target_id) VALUES (?, ?, ?)').run(id, job.id, t.id);
+    }
+  })();
+  pruneRuns();
+  finishRunIfComplete(id);
+  return { ...getRun(id), skipped };
+}
+
+function getRun(id) {
+  const run = runToPublic(db.prepare('SELECT * FROM discovery_runs WHERE id = ?').get(id));
+  if (!run) throw new DiscoveryError('Run not found', 404);
+  return run;
+}
+
+function listRuns(limit = 20) {
+  const lim = Math.min(RUNS_KEEP, Math.max(1, Number(limit) || 20));
+  return db.prepare('SELECT * FROM discovery_runs ORDER BY created_at DESC LIMIT ?').all(lim).map(runToPublic);
+}
+
+function cancelRun(id) {
+  const run = db.prepare('SELECT * FROM discovery_runs WHERE id = ?').get(id);
+  if (!run) throw new DiscoveryError('Run not found', 404);
+  if (run.status !== 'running') return getRun(id);
+  const t = now();
+  const queued = db
+    .prepare(
+      `SELECT j.id FROM discovery_jobs j JOIN discovery_run_jobs rj ON rj.job_id = j.id
+       WHERE rj.run_id = ? AND j.status = 'queued'`
+    )
+    .all(id)
+    .map((r) => r.id);
+  db.transaction(() => {
+    // queued jobs are cancelled; a job already running on a device is left to finish
+    db.prepare(
+      `UPDATE discovery_jobs SET status = 'cancelled', finished_at = ?, error = 'Run cancelled'
+       WHERE status = 'queued' AND id IN (SELECT job_id FROM discovery_run_jobs WHERE run_id = ?)`
+    ).run(t, id);
+    db.prepare("UPDATE discovery_runs SET status = 'cancelled', finished_at = ? WHERE id = ?").run(t, id);
+  })();
+  queued.forEach(onJobFinished); // another run sharing a cancelled job may now be complete
+  return getRun(id);
+}
+
+// ------------------------------------------------------------------ NetBox reads (GET only)
+const chunks = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));
+const qs = (key, values) => values.map((v) => `${key}=${encodeURIComponent(v)}`).join('&');
+
+async function fetchNetboxIndex(deviceIds, serials) {
+  const devices = new Map();
+  for (const part of chunks([...new Set(deviceIds)], NETBOX_BATCH)) {
+    for (const d of await netboxFetchAll(`/dcim/devices/?${qs('id', part)}`)) devices.set(d.id, d);
+  }
+  const bySerial = new Map();
+  const remember = (d) => {
+    const key = String(d.serial || '').trim().toUpperCase();
+    if (!key) return;
+    const list = bySerial.get(key) || [];
+    if (!list.some((x) => x.id === d.id)) list.push(d);
+    bySerial.set(key, list);
+  };
+  for (const part of chunks([...new Set(serials.filter(Boolean))], NETBOX_BATCH)) {
+    for (const d of await netboxFetchAll(`/dcim/devices/?${qs('serial', part)}`)) remember(d);
+  }
+  const vcIds = [...new Set([...devices.values()].map((d) => d.virtual_chassis?.id).filter(Boolean))];
+  const vcMembers = new Map();
+  for (const part of chunks(vcIds, NETBOX_BATCH)) {
+    for (const d of await netboxFetchAll(`/dcim/devices/?${qs('virtual_chassis_id', part)}`)) {
+      const list = vcMembers.get(d.virtual_chassis.id) || [];
+      list.push(d);
+      vcMembers.set(d.virtual_chassis.id, list);
+      remember(d);
+    }
+  }
+  // device_type in a device response has no part_number: read the types once
+  const typeIds = [...new Set([...devices.values()].map((d) => d.device_type?.id).filter(Boolean))];
+  const types = new Map();
+  for (const part of chunks(typeIds, NETBOX_BATCH)) {
+    for (const t of await netboxFetchAll(`/dcim/device-types/?${qs('id', part)}`)) types.set(t.id, t);
+  }
+  for (const d of devices.values()) {
+    const t = types.get(d.device_type?.id);
+    if (t) d.device_type = { ...d.device_type, part_number: t.part_number || '', model: t.model, slug: t.slug };
+  }
+  return { devices, bySerial, vcMembers };
+}
+
+// ------------------------------------------------------------------ report
+function runJobs(runId) {
+  return db
+    .prepare(
+      `SELECT rj.target_id, j.id AS job_id, j.status, j.error, r.data_json
+       FROM discovery_run_jobs rj
+       JOIN discovery_jobs j ON j.id = rj.job_id
+       LEFT JOIN discovery_results r ON r.job_id = j.id
+       WHERE rj.run_id = ?`
+    )
+    .all(runId);
+}
+
+async function buildReport(runId, { refresh = false } = {}) {
+  const runRow = db.prepare('SELECT * FROM discovery_runs WHERE id = ?').get(runId);
+  if (!runRow) throw new DiscoveryError('Run not found', 404);
+  if (runRow.status !== 'running' && runRow.report_json && !refresh) return JSON.parse(runRow.report_json);
+
+  const items = runJobs(runId).map((j) => {
+    const targetRow = db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(j.target_id);
+    let facts = null;
+    try {
+      facts = j.data_json ? JSON.parse(j.data_json) : null;
+    } catch (_) {
+      facts = null;
+    }
+    return {
+      target: targetRow
+        ? { id: targetRow.id, name: targetRow.name, mgmtIp: targetRow.mgmt_ip, netboxDeviceId: targetRow.netbox_device_id, siteId: targetRow.site_id }
+        : { id: j.target_id, name: '(deleted target)', mgmtIp: '', netboxDeviceId: null },
+      job: { status: j.status, error: j.error },
+      facts: facts && facts.kind === 'facts' ? facts : null
+    };
+  });
+
+  const nbCfg = getNetboxConfig();
+  let netboxError = null;
+  let index = { devices: new Map(), bySerial: new Map(), vcMembers: new Map() };
+  if (!nbCfg.url || !nbCfg.token) {
+    netboxError = 'NetBox is not configured';
+  } else {
+    const ids = items.map((i) => i.target.netboxDeviceId).filter(Boolean);
+    const serials = items.flatMap((i) => (i.facts ? [i.facts.device.serial, ...(i.facts.device.members || []).map((m) => m.serial)] : []));
+    try {
+      index = await fetchNetboxIndex(ids, serials);
+    } catch (err) {
+      netboxError = `NetBox read failed: ${err.message}`;
+    }
+  }
+
+  const rows = items
+    .map((i) =>
+      compareDevice({
+        target: i.target,
+        job: i.job,
+        facts: i.facts,
+        nb: i.target.netboxDeviceId ? index.devices.get(Number(i.target.netboxDeviceId)) || null : null,
+        index,
+        netboxError: i.facts ? netboxError : null
+      })
+    )
+    .sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || a.name.localeCompare(b.name));
+
+  const osFields = [...new Set(rows.map((r) => r.netbox?.osVersionField).filter(Boolean))];
+  const report = {
+    run: runToPublic(runRow),
+    generatedAt: now(),
+    netbox: { configured: Boolean(nbCfg.url && nbCfg.token), error: netboxError, osVersionField: osFields[0] || null },
+    summary: summarize(rows),
+    rows
+  };
+  // cache only complete reports of finished runs; partial or NetBox-failed reports are rebuilt on demand
+  if (runRow.status !== 'running' && !netboxError) {
+    db.prepare('UPDATE discovery_runs SET report_json = ?, report_at = ? WHERE id = ?').run(JSON.stringify(report), report.generatedAt, runId);
+  }
+  return report;
+}
+
+// ------------------------------------------------------------------ CSV
+const CSV_COLUMNS = [
+  ['name', (r) => r.name],
+  ['mgmt_ip', (r) => r.mgmtIp],
+  ['status', (r) => r.status],
+  ['netbox_id', (r) => r.netbox?.id ?? r.netboxDeviceId ?? ''],
+  ['netbox_name', (r) => r.netbox?.name || ''],
+  ['device_hostname', (r) => r.device?.hostname || ''],
+  ['device_model', (r) => r.device?.model || ''],
+  ['netbox_model', (r) => r.netbox?.partNumber || r.netbox?.model || ''],
+  ['device_serial', (r) => r.device?.serial || ''],
+  ['netbox_serial', (r) => r.netbox?.serial || ''],
+  ['device_os_version', (r) => r.device?.os_version || ''],
+  ['netbox_os_version', (r) => r.netbox?.osVersion ?? ''],
+  ['members', (r) => (r.device?.members || []).map((m) => `${m.role === 'fex' ? 'FEX' : ''}${m.position ?? '?'}:${m.serial}`).join(' ')],
+  ['issues', (r) => r.issues.map((i) => `[${i.severity}] ${i.message}`).join(' | ')],
+  ['error', (r) => r.error || ''],
+  ['collected_at', (r) => r.collectedAt || '']
+];
+
+function csvCell(v) {
+  let s = String(v ?? '');
+  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // spreadsheet formula injection
+  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
+}
+
+function reportToCsv(report) {
+  const lines = [CSV_COLUMNS.map(([h]) => h).join(',')];
+  for (const r of report.rows) lines.push(CSV_COLUMNS.map(([, f]) => csvCell(f(r))).join(','));
+  return `﻿${lines.join('\r\n')}\r\n`; // BOM: Excel opens UTF-8 correctly
+}
+
+svc.onJobsFinished((jobIds) => jobIds.forEach(onJobFinished));
+
+module.exports = { startRun, getRun, listRuns, cancelRun, buildReport, reportToCsv, onJobFinished, finishRunIfComplete, csvCell };
diff --git a/backend/services/auditLog.service.js b/backend/services/auditLog.service.js
index 7c85376..6449930 100644
--- a/backend/services/auditLog.service.js
+++ b/backend/services/auditLog.service.js
@@ -347,6 +347,16 @@ function buildAuditEvent(req, res, preState) {
   if (resource === 'internal') return null;
   if (resource === 'discovery') {
     const what = subPath || 'discovery';
+    if (subPath === 'runs') {
+      const cancel = parts[3] === 'cancel';
+      const scope = body.scope || (cancel ? 'run' : 'inventory');
+      return {
+        category: 'discovery',
+        action: cancel ? 'RUN_CANCEL' : 'INVENTORY_RUN',
+        targetName: cancel ? parts[2] || 'run' : scope,
+        details: cancel ? `Discovery inventory run ${parts[2] || ''} cancelled` : `Discovery inventory run started (scope: ${scope})`
+      };
+    }
     const target = body.name || preState.targetName || what;
     return {
       category: 'discovery',
diff --git a/collector/README.md b/collector/README.md
index ad58eda..e04e3e5 100644
--- a/collector/README.md
+++ b/collector/README.md
@@ -13,7 +13,7 @@ SSH / SNMP / REST  ->  facts/v1 JSON  ->   validate -> store -> (Phase 1+) diff
   `$TOPOFORGE_CONFIG_DIR`, `/etc/topoforge` or `~/.config/topoforge` of the service user.
 * At most one session per device; credentials arrive per job and are never logged.
 
-## Supported devices (Phase 0: connectivity probe)
+## Supported devices
 
 | Driver | Devices | Transport |
 |---|---|---|
@@ -23,6 +23,26 @@ SSH / SNMP / REST  ->  facts/v1 JSON  ->   validate -> store -> (Phase 1+) diff
 | `junos` | SRX1500 | SSH (Netmiko) |
 | `fortigate` | FortiGate 200F/1100F/1200F | REST API token (read-only) |
 
+## Phase 1: read-only inventory (job kind `facts`, collector 0.2.0+)
+
+Every configured transport is tried; SSH / API results win, SNMP fills the gaps.
+Only `show` commands, SNMP GET / GETBULK and HTTP GET are used: nothing is configured on a device.
+
+| Driver | Commands / requests | Members reported |
+|---|---|---|
+| `snmp` (all) | ENTITY-MIB `entPhysicalTable` columns 4, 5, 7, 10, 11, 13 | chassis entries (stack units, FEX) |
+| `ios` | `show version`, `show inventory`, `show switch` | stack units with role (active/standby/member) |
+| `nxos` | `show version`, `show inventory`, `show fex` | each FEX, role `fex` |
+| `junos` | `show version`, `show chassis hardware`, `show chassis cluster status` | cluster nodes, role primary/secondary (RG 0) |
+| `fortigate` | `/api/v2/monitor/system/status`, `/api/v2/monitor/system/ha-peer` | HA units, role primary/secondary |
+
+A rejected optional command (`show switch` on a 2960G, `show fex` without FEX, cluster status
+on a standalone SRX) is normal and produces no warning.
+
+Parsers live in `topoforge_collector/parsers/` and are pure functions. They are tested against
+recorded outputs in `tests/recorded/<case>/`; add a sanitized output from your own device there
+to lock its format in (`pytest tests/test_parsers.py`).
+
 `paramiko` is pinned `<4`: version 4+ removed `diffie-hellman-group1/14-sha1` and `ssh-rsa`,
 which IOS 12.2/15.0 (2960G, 3750E) require.
 
diff --git a/collector/tests/recorded/README.md b/collector/tests/recorded/README.md
new file mode 100644
index 0000000..ebbb0be
--- /dev/null
+++ b/collector/tests/recorded/README.md
@@ -0,0 +1,8 @@
+# Recorded device outputs
+
+One folder per device case. Each file is the raw output of one command
+(`show version` -> `show_version.txt`, API calls -> `*.json`), and `expected.json`
+lists the facts the parser must produce.
+
+The serials and hostnames are invented. To add a real device: paste its outputs here
+(remove secrets, change serials if you like), write `expected.json`, run `pytest tests/test_parsers.py`.
diff --git a/collector/tests/recorded/fortios_ha/expected.json b/collector/tests/recorded/fortios_ha/expected.json
new file mode 100644
index 0000000..ae25a67
--- /dev/null
+++ b/collector/tests/recorded/fortios_ha/expected.json
@@ -0,0 +1,5 @@
+{"hostname": "FW-DC-01", "vendor": "Fortinet", "platform": "fortios", "model": "FG-1100F", "serial": "FG1K1FTB00000001",
+ "os_version": "7.2.8", "uptime_sec": null,
+ "members": [
+   {"position": 0, "serial": "FG1K1FTB00000001", "model": "FG-1100F", "role": "primary"},
+   {"position": 1, "serial": "FG1K1FTB00000002", "model": "FG-1100F", "role": "secondary"}]}
diff --git a/collector/tests/recorded/fortios_ha/ha_peer.json b/collector/tests/recorded/fortios_ha/ha_peer.json
new file mode 100644
index 0000000..43bfe7a
--- /dev/null
+++ b/collector/tests/recorded/fortios_ha/ha_peer.json
@@ -0,0 +1,4 @@
+{"http_method": "GET", "results": [
+  {"serial_no": "FG1K1FTB00000002", "vcluster_id": 0, "priority": 100, "hostname": "FW-DC-01", "primary": false},
+  {"serial_no": "FG1K1FTB00000001", "vcluster_id": 0, "priority": 200, "hostname": "FW-DC-01", "primary": true}],
+ "vdom": "root", "path": "system", "name": "ha-peer", "status": "success", "serial": "FG1K1FTB00000001", "version": "v7.2.8"}
diff --git a/collector/tests/recorded/fortios_ha/system_status.json b/collector/tests/recorded/fortios_ha/system_status.json
new file mode 100644
index 0000000..2a1c884
--- /dev/null
+++ b/collector/tests/recorded/fortios_ha/system_status.json
@@ -0,0 +1,2 @@
+{"http_method": "GET", "results": {"model_name": "FortiGate", "model_number": "1100F", "model": "FGT1100F", "hostname": "FW-DC-01", "log_disk_status": "available"},
+ "vdom": "root", "path": "system", "name": "status", "status": "success", "serial": "FG1K1FTB00000001", "version": "v7.2.8", "build": 1639}
diff --git a/collector/tests/recorded/fortios_single/expected.json b/collector/tests/recorded/fortios_single/expected.json
new file mode 100644
index 0000000..74f083d
--- /dev/null
+++ b/collector/tests/recorded/fortios_single/expected.json
@@ -0,0 +1,2 @@
+{"hostname": "FW-BR-03", "vendor": "Fortinet", "platform": "fortios", "model": "FG-100F", "serial": "FG100FTK20000003",
+ "os_version": "7.0.15", "uptime_sec": null, "members": []}
diff --git a/collector/tests/recorded/fortios_single/ha_peer.json b/collector/tests/recorded/fortios_single/ha_peer.json
new file mode 100644
index 0000000..f2e08d9
--- /dev/null
+++ b/collector/tests/recorded/fortios_single/ha_peer.json
@@ -0,0 +1 @@
+{"http_method": "GET", "results": [], "status": "success", "serial": "FG100FTK20000003", "version": "v7.0.15"}
diff --git a/collector/tests/recorded/fortios_single/system_status.json b/collector/tests/recorded/fortios_single/system_status.json
new file mode 100644
index 0000000..462af47
--- /dev/null
+++ b/collector/tests/recorded/fortios_single/system_status.json
@@ -0,0 +1,2 @@
+{"http_method": "GET", "results": {"model_name": "FortiGate", "model_number": "100F", "model": "FGT100F", "hostname": "FW-BR-03"},
+ "status": "success", "serial": "FG100FTK20000003", "version": "v7.0.15"}
diff --git a/collector/tests/recorded/ios_2960g/expected.json b/collector/tests/recorded/ios_2960g/expected.json
new file mode 100644
index 0000000..cddadf0
--- /dev/null
+++ b/collector/tests/recorded/ios_2960g/expected.json
@@ -0,0 +1,2 @@
+{"hostname": "ACC-FL2-01", "vendor": "Cisco", "platform": "ios", "model": "WS-C2960G-24TC-L", "serial": "FOC1150Z0AB",
+ "os_version": "12.2(55)SE12", "uptime_sec": 45214860, "members": []}
diff --git a/collector/tests/recorded/ios_2960g/show_inventory.txt b/collector/tests/recorded/ios_2960g/show_inventory.txt
new file mode 100644
index 0000000..e42955b
--- /dev/null
+++ b/collector/tests/recorded/ios_2960g/show_inventory.txt
@@ -0,0 +1,5 @@
+NAME: "1", DESCR: "WS-C2960G-24TC-L"
+PID: WS-C2960G-24TC-L  , VID: V03  , SN: FOC1150Z0AB
+
+NAME: "GigabitEthernet0/24", DESCR: "1000BaseSX SFP"
+PID:                     , VID:      , SN: FNS11240ABC
diff --git a/collector/tests/recorded/ios_2960g/show_switch.txt b/collector/tests/recorded/ios_2960g/show_switch.txt
new file mode 100644
index 0000000..ebbfc9d
--- /dev/null
+++ b/collector/tests/recorded/ios_2960g/show_switch.txt
@@ -0,0 +1,2 @@
+                    ^
+% Invalid input detected at '^' marker.
diff --git a/collector/tests/recorded/ios_2960g/show_version.txt b/collector/tests/recorded/ios_2960g/show_version.txt
new file mode 100644
index 0000000..a9e58d1
--- /dev/null
+++ b/collector/tests/recorded/ios_2960g/show_version.txt
@@ -0,0 +1,42 @@
+Cisco IOS Software, C2960 Software (C2960-LANBASEK9-M), Version 12.2(55)SE12, RELEASE SOFTWARE (fc2)
+Technical Support: http://www.cisco.com/techsupport
+Copyright (c) 1986-2017 by Cisco Systems, Inc.
+Compiled Thu 02-Feb-17 04:01 by prod_rel_team
+
+ROM: Bootstrap program is C2960 boot loader
+BOOTLDR: C2960 Boot Loader (C2960-HBOOT-M) Version 12.2(44)SE5, RELEASE SOFTWARE (fc1)
+
+ACC-FL2-01 uptime is 1 year, 22 weeks, 4 days, 7 hours, 41 minutes
+System returned to ROM by power-on
+System image file is "flash:c2960-lanbasek9-mz.122-55.SE12.bin"
+
+cisco WS-C2960G-24TC-L (PowerPC405) processor (revision D0) with 61440K/4088K bytes of memory.
+Processor board ID FOC1150Z0AB
+Last reset from power-on
+1 Virtual Ethernet interface
+24 Gigabit Ethernet interfaces
+The password-recovery mechanism is enabled.
+
+64K bytes of flash-simulated non-volatile configuration memory.
+Base ethernet MAC Address       : 00:1B:D5:11:22:00
+Motherboard assembly number     : 73-10613-08
+Power supply part number        : 341-0098-02
+Motherboard serial number       : FOC11493ABC
+Power supply serial number      : DCA11450XYZ
+Model revision number           : D0
+Motherboard revision number     : A0
+Model number                    : WS-C2960G-24TC-L
+System serial number            : FOC1150Z0AB
+Top Assembly Part Number        : 800-26671-03
+Top Assembly Revision Number    : C0
+Version ID                      : V03
+CLEI Code Number                : COMB400ARA
+Hardware Board Revision Number  : 0x01
+
+
+Switch Ports Model              SW Version            SW Image                 
+------ ----- -----              ----------            ----------               
+*    1 24    WS-C2960G-24TC-L   12.2(55)SE12          C2960-LANBASEK9-M        
+
+
+Configuration register is 0xF
diff --git a/collector/tests/recorded/ios_3750e_stack/expected.json b/collector/tests/recorded/ios_3750e_stack/expected.json
new file mode 100644
index 0000000..3391d34
--- /dev/null
+++ b/collector/tests/recorded/ios_3750e_stack/expected.json
@@ -0,0 +1,5 @@
+{"hostname": "DIST-B1-01", "vendor": "Cisco", "platform": "ios", "model": "WS-C3750E-48PD-S", "serial": "FDO1234A1BC",
+ "os_version": "15.0(2)SE11", "uptime_sec": 71817120,
+ "members": [
+   {"position": 1, "serial": "FDO1234A1BC", "model": "WS-C3750E-48PD-S", "role": "master"},
+   {"position": 2, "serial": "FDO1234B2CD", "model": "WS-C3750E-48PD-S", "role": "member"}]}
diff --git a/collector/tests/recorded/ios_3750e_stack/show_inventory.txt b/collector/tests/recorded/ios_3750e_stack/show_inventory.txt
new file mode 100644
index 0000000..93d0f02
--- /dev/null
+++ b/collector/tests/recorded/ios_3750e_stack/show_inventory.txt
@@ -0,0 +1,11 @@
+NAME: "1", DESCR: "WS-C3750E-48PD"
+PID: WS-C3750E-48PD-S  , VID: V02  , SN: FDO1234A1BC
+
+NAME: "GigabitEthernet1/0/49", DESCR: "1000BaseSX SFP"
+PID: GLC-SX-MM           , VID: V01  , SN: FNS12345678
+
+NAME: "2", DESCR: "WS-C3750E-48PD"
+PID: WS-C3750E-48PD-S  , VID: V02  , SN: FDO1234B2CD
+
+NAME: "TenGigabitEthernet2/0/1", DESCR: "SFP-10GBase-SR"
+PID: SFP-10G-SR          , VID: V03  , SN: FNS17220XYZ
diff --git a/collector/tests/recorded/ios_3750e_stack/show_switch.txt b/collector/tests/recorded/ios_3750e_stack/show_switch.txt
new file mode 100644
index 0000000..ffcf766
--- /dev/null
+++ b/collector/tests/recorded/ios_3750e_stack/show_switch.txt
@@ -0,0 +1,6 @@
+Switch/Stack Mac Address : 001e.f7aa.bb00
+                                           H/W   Current
+Switch#  Role   Mac Address     Priority Version  State 
+----------------------------------------------------------
+*1       Master 001e.f7aa.bb00     15     0       Ready               
+ 2       Member 001e.f7aa.cc00     1      0       Ready               
diff --git a/collector/tests/recorded/ios_3750e_stack/show_version.txt b/collector/tests/recorded/ios_3750e_stack/show_version.txt
new file mode 100644
index 0000000..fc26c9c
--- /dev/null
+++ b/collector/tests/recorded/ios_3750e_stack/show_version.txt
@@ -0,0 +1,61 @@
+Cisco IOS Software, C3750E Software (C3750E-UNIVERSALK9-M), Version 15.0(2)SE11, RELEASE SOFTWARE (fc3)
+Technical Support: http://www.cisco.com/techsupport
+Copyright (c) 1986-2017 by Cisco Systems, Inc.
+Compiled Sat 19-Aug-17 09:34 by prod_rel_team
+
+ROM: Bootstrap program is C3750E boot loader
+BOOTLDR: C3750E Boot Loader (C3750X-HBOOT-M) Version 12.2(58r)SE, RELEASE SOFTWARE (fc1)
+
+DIST-B1-01 uptime is 2 years, 14 weeks, 3 days, 5 hours, 12 minutes
+System returned to ROM by power-on
+System image file is "flash:/c3750e-universalk9-mz.150-2.SE11.bin"
+
+cisco WS-C3750E-48PD (PowerPC405) processor (revision B0) with 262144K bytes of memory.
+Processor board ID FDO1234A1BC
+Last reset from power-on
+2 Virtual Ethernet interfaces
+1 FastEthernet interface
+104 Gigabit Ethernet interfaces
+4 Ten Gigabit Ethernet interfaces
+
+512K bytes of flash-simulated non-volatile configuration memory.
+Base ethernet MAC Address       : 00:1E:F7:AA:BB:00
+Motherboard assembly number     : 73-11148-08
+Motherboard serial number       : FDO12340ABC
+Model revision number           : B0
+Motherboard revision number     : A0
+Model number                    : WS-C3750E-48PD-S
+Daughterboard assembly number   : 800-27645-02
+Daughterboard serial number     : FDO12341ABC
+System serial number            : FDO1234A1BC
+Top Assembly Part Number        : 800-26737-02
+Top Assembly Revision Number    : C0
+Version ID                      : V02
+CLEI Code Number                : COMAA00ARB
+Hardware Board Revision Number  : 0x00
+
+
+Switch Ports Model              SW Version            SW Image                 
+------ ----- -----              ----------            ----------               
+*    1 54    WS-C3750E-48PD     15.0(2)SE11           C3750E-UNIVERSALK9-M     
+     2 54    WS-C3750E-48PD     15.0(2)SE11           C3750E-UNIVERSALK9-M     
+
+
+Switch 02
+---------
+Switch Uptime                   : 2 years, 14 weeks, 3 days, 5 hours, 10 minutes 
+Base ethernet MAC Address       : 00:1E:F7:AA:CC:00
+Motherboard assembly number     : 73-11148-08
+Motherboard serial number       : FDO12340DEF
+Model revision number           : B0
+Motherboard revision number     : A0
+Model number                    : WS-C3750E-48PD-S
+Daughterboard assembly number   : 800-27645-02
+Daughterboard serial number     : FDO12341DEF
+System serial number            : FDO1234B2CD
+Top Assembly Part Number        : 800-26737-02
+Top Assembly Revision Number    : C0
+Version ID                      : V02
+CLEI Code Number                : COMAA00ARB
+
+Configuration register is 0xF
diff --git a/collector/tests/recorded/iosxe_3850_stack/expected.json b/collector/tests/recorded/iosxe_3850_stack/expected.json
new file mode 100644
index 0000000..66bf2b8
--- /dev/null
+++ b/collector/tests/recorded/iosxe_3850_stack/expected.json
@@ -0,0 +1,6 @@
+{"hostname": "CORE-B2-01", "vendor": "Cisco", "platform": "ios", "model": "WS-C3850-48P-E", "serial": "FCW2101A0AA",
+ "os_version": "16.12.05b", "uptime_sec": 25045380,
+ "members": [
+   {"position": 1, "serial": "FCW2101A0AA", "model": "WS-C3850-48P-E", "role": "active"},
+   {"position": 2, "serial": "FCW2101B0BB", "model": "WS-C3850-48P-E", "role": "standby"},
+   {"position": 3, "serial": "FCW2101C0CC", "model": "WS-C3850-48P-E", "role": "member"}]}
diff --git a/collector/tests/recorded/iosxe_3850_stack/show_inventory.txt b/collector/tests/recorded/iosxe_3850_stack/show_inventory.txt
new file mode 100644
index 0000000..f55df22
--- /dev/null
+++ b/collector/tests/recorded/iosxe_3850_stack/show_inventory.txt
@@ -0,0 +1,20 @@
+NAME: "c38xx Stack", DESCR: "c38xx Stack"
+PID: WS-C3850-48P-E    , VID: V07  , SN: FCW2101A0AA
+
+NAME: "Switch 1", DESCR: "WS-C3850-48P-E"
+PID: WS-C3850-48P-E    , VID: V07  , SN: FCW2101A0AA
+
+NAME: "Switch 1 - Power Supply A", DESCR: "Switch 1 - Power Supply A"
+PID: PWR-C1-715WAC     , VID: V02  , SN: LIT2050AAAA
+
+NAME: "Switch 2", DESCR: "WS-C3850-48P-E"
+PID: WS-C3850-48P-E    , VID: V07  , SN: FCW2101B0BB
+
+NAME: "Switch 2 - Power Supply A", DESCR: "Switch 2 - Power Supply A"
+PID: PWR-C1-715WAC     , VID: V02  , SN: LIT2050BBBB
+
+NAME: "Switch 3", DESCR: "WS-C3850-48P-E"
+PID: WS-C3850-48P-E    , VID: V07  , SN: FCW2101C0CC
+
+NAME: "Te1/1/1", DESCR: "SFP-10GBase-LR"
+PID: SFP-10G-LR          , VID: V02  , SN: FNS20100AAA
diff --git a/collector/tests/recorded/iosxe_3850_stack/show_switch.txt b/collector/tests/recorded/iosxe_3850_stack/show_switch.txt
new file mode 100644
index 0000000..04be0da
--- /dev/null
+++ b/collector/tests/recorded/iosxe_3850_stack/show_switch.txt
@@ -0,0 +1,8 @@
+Switch/Stack Mac Address : 7069.5a11.2200 - Local Mac Address
+Mac persistency wait time: Indefinite
+                                             H/W   Current
+Switch#   Role    Mac Address     Priority Version  State 
+------------------------------------------------------------
+*1       Active   7069.5a11.2200     15     V07     Ready                
+ 2       Standby  7069.5a11.3300     14     V07     Ready                
+ 3       Member   7069.5a11.4400     1      V07     Ready                
diff --git a/collector/tests/recorded/iosxe_3850_stack/show_version.txt b/collector/tests/recorded/iosxe_3850_stack/show_version.txt
new file mode 100644
index 0000000..ace83c3
--- /dev/null
+++ b/collector/tests/recorded/iosxe_3850_stack/show_version.txt
@@ -0,0 +1,37 @@
+Cisco IOS XE Software, Version 16.12.05b
+Cisco IOS Software [Gibraltar], Catalyst L3 Switch Software (CAT3K_CAA-UNIVERSALK9-M), Version 16.12.5b, RELEASE SOFTWARE (fc3)
+Technical Support: http://www.cisco.com/techsupport
+Copyright (c) 1986-2021 by Cisco Systems, Inc.
+Compiled Thu 25-Mar-21 13:21 by mcpre
+
+ROM: IOS-XE ROMMON
+BOOTLDR: CAT3K_CAA Boot Loader (CAT3K_CAA-HBOOT-M) Version 4.78, RELEASE SOFTWARE (P)
+
+CORE-B2-01 uptime is 41 weeks, 2 days, 21 hours, 3 minutes
+Uptime for this control processor is 41 weeks, 2 days, 21 hours, 5 minutes
+System returned to ROM by Power Failure
+System image file is "flash:packages.conf"
+Last reload reason: Power Failure
+
+cisco WS-C3850-48P (MIPS) processor (revision V07) with 797944K/6147K bytes of memory.
+Processor board ID FCW2101A0AA
+3 Virtual Ethernet interfaces
+156 Gigabit Ethernet interfaces
+12 Ten Gigabit Ethernet interfaces
+
+Base Ethernet MAC Address          : 70:69:5a:11:22:00
+Motherboard Assembly Number        : 73-15800-08
+Motherboard Serial Number          : FOC21010AAA
+Model Revision Number              : V07
+Motherboard Revision Number        : C0
+Model Number                       : WS-C3850-48P
+System Serial Number               : FCW2101A0AA
+
+
+Switch Ports Model              SW Version        SW Image              Mode   
+------ ----- -----              ----------        ----------            ----   
+*    1 56    WS-C3850-48P       16.12.5b          CAT3K_CAA-UNIVERSALK9 INSTALL
+     2 56    WS-C3850-48P       16.12.5b          CAT3K_CAA-UNIVERSALK9 INSTALL
+     3 56    WS-C3850-48P       16.12.5b          CAT3K_CAA-UNIVERSALK9 INSTALL
+
+Configuration register is 0x102
diff --git a/collector/tests/recorded/junos_srx_cluster/expected.json b/collector/tests/recorded/junos_srx_cluster/expected.json
new file mode 100644
index 0000000..3ad3804
--- /dev/null
+++ b/collector/tests/recorded/junos_srx_cluster/expected.json
@@ -0,0 +1,5 @@
+{"hostname": "SRX-EDGE-01", "vendor": "Juniper", "platform": "junos", "model": "SRX1500", "serial": "DB4419AF0123",
+ "os_version": "21.4R3-S5.4", "uptime_sec": null,
+ "members": [
+   {"position": 0, "serial": "DB4419AF0123", "model": "SRX1500", "role": "primary"},
+   {"position": 1, "serial": "DB4419AF0456", "model": "SRX1500", "role": "secondary"}]}
diff --git a/collector/tests/recorded/junos_srx_cluster/show_chassis_cluster_status.txt b/collector/tests/recorded/junos_srx_cluster/show_chassis_cluster_status.txt
new file mode 100644
index 0000000..1986e29
--- /dev/null
+++ b/collector/tests/recorded/junos_srx_cluster/show_chassis_cluster_status.txt
@@ -0,0 +1,15 @@
+Monitor Failure codes:
+    CS  Cold Sync monitoring        FL  Fabric Connection monitoring
+    GR  GRES monitoring             HW  Hardware monitoring
+    IF  Interface monitoring        IP  IP monitoring
+
+Cluster ID: 1
+Node   Priority Status               Preempt Manual   Monitor-failures
+
+Redundancy group: 0 , Failover count: 1
+node0  200      primary              no      no       None           
+node1  100      secondary            no      no       None           
+
+Redundancy group: 1 , Failover count: 3
+node0  0        secondary            yes     no       IF             
+node1  100      primary              yes     no       None           
diff --git a/collector/tests/recorded/junos_srx_cluster/show_chassis_hardware.txt b/collector/tests/recorded/junos_srx_cluster/show_chassis_hardware.txt
new file mode 100644
index 0000000..480da48
--- /dev/null
+++ b/collector/tests/recorded/junos_srx_cluster/show_chassis_hardware.txt
@@ -0,0 +1,21 @@
+node0:
+--------------------------------------------------------------------------
+Hardware inventory:
+Item             Version  Part number  Serial number     Description
+Chassis                                DB4419AF0123      SRX1500
+Midplane         REV 08   750-058562   ACMJ1234          SRX1500
+Pseudo CB 0     
+Routing Engine 0          BUILTIN      BUILTIN           SRX Routing Engine
+FPC 0            REV 08   711-053832   ACMK5678          FEB
+  PIC 0                   BUILTIN      BUILTIN           12x1G-T-4x1G-SFP-4x10G
+Power Supply 0   REV 01   740-070138   1EDN9100001       PS 400W 90-264V AC in
+
+node1:
+--------------------------------------------------------------------------
+Hardware inventory:
+Item             Version  Part number  Serial number     Description
+Chassis                                DB4419AF0456      SRX1500
+Midplane         REV 08   750-058562   ACMJ5678          SRX1500
+Pseudo CB 0     
+Routing Engine 0          BUILTIN      BUILTIN           SRX Routing Engine
+FPC 0            REV 08   711-053832   ACMK9012          FEB
diff --git a/collector/tests/recorded/junos_srx_cluster/show_version.txt b/collector/tests/recorded/junos_srx_cluster/show_version.txt
new file mode 100644
index 0000000..269902d
--- /dev/null
+++ b/collector/tests/recorded/junos_srx_cluster/show_version.txt
@@ -0,0 +1,13 @@
+node0:
+--------------------------------------------------------------------------
+Hostname: SRX-EDGE-01
+Model: srx1500
+Junos: 21.4R3-S5.4
+JUNOS Software Release [21.4R3-S5.4]
+
+node1:
+--------------------------------------------------------------------------
+Hostname: SRX-EDGE-01
+Model: srx1500
+Junos: 21.4R3-S5.4
+JUNOS Software Release [21.4R3-S5.4]
diff --git a/collector/tests/recorded/junos_srx_single/expected.json b/collector/tests/recorded/junos_srx_single/expected.json
new file mode 100644
index 0000000..acddba2
--- /dev/null
+++ b/collector/tests/recorded/junos_srx_single/expected.json
@@ -0,0 +1,2 @@
+{"hostname": "SRX-BR-07", "vendor": "Juniper", "platform": "junos", "model": "SRX345", "serial": "CY1517AF0789",
+ "os_version": "20.4R3-S2.6", "uptime_sec": null, "members": []}
diff --git a/collector/tests/recorded/junos_srx_single/show_chassis_cluster_status.txt b/collector/tests/recorded/junos_srx_single/show_chassis_cluster_status.txt
new file mode 100644
index 0000000..6117ccf
--- /dev/null
+++ b/collector/tests/recorded/junos_srx_single/show_chassis_cluster_status.txt
@@ -0,0 +1 @@
+error: Chassis cluster is not enabled.
diff --git a/collector/tests/recorded/junos_srx_single/show_chassis_hardware.txt b/collector/tests/recorded/junos_srx_single/show_chassis_hardware.txt
new file mode 100644
index 0000000..ce68b40
--- /dev/null
+++ b/collector/tests/recorded/junos_srx_single/show_chassis_hardware.txt
@@ -0,0 +1,7 @@
+Hardware inventory:
+Item             Version  Part number  Serial number     Description
+Chassis                                CY1517AF0789      SRX345
+Routing Engine   REV 0x10 650-065041   CY1517AF0789      RE-SRX345
+FPC 0                                                    FPC
+  PIC 0                                                  8xGE,8xGE SFP Base PIC
+Power Supply 0  
diff --git a/collector/tests/recorded/junos_srx_single/show_version.txt b/collector/tests/recorded/junos_srx_single/show_version.txt
new file mode 100644
index 0000000..01d99f1
--- /dev/null
+++ b/collector/tests/recorded/junos_srx_single/show_version.txt
@@ -0,0 +1,4 @@
+Hostname: SRX-BR-07
+Model: srx345
+Junos: 20.4R3-S2.6
+JUNOS Software Release [20.4R3-S2.6]
diff --git a/collector/tests/recorded/nxos_5k_nofex/expected.json b/collector/tests/recorded/nxos_5k_nofex/expected.json
new file mode 100644
index 0000000..2ac1327
--- /dev/null
+++ b/collector/tests/recorded/nxos_5k_nofex/expected.json
@@ -0,0 +1,2 @@
+{"hostname": "N5K-AGG-01", "vendor": "Cisco", "platform": "nxos", "model": "N5K-C5548UP", "serial": "SSI16010ABC",
+ "os_version": "7.3(8)N1(1)", "uptime_sec": 1037100, "members": []}
diff --git a/collector/tests/recorded/nxos_5k_nofex/show_fex.txt b/collector/tests/recorded/nxos_5k_nofex/show_fex.txt
new file mode 100644
index 0000000..d191b53
--- /dev/null
+++ b/collector/tests/recorded/nxos_5k_nofex/show_fex.txt
@@ -0,0 +1,2 @@
+                ^
+% Invalid command at '^' marker.
diff --git a/collector/tests/recorded/nxos_5k_nofex/show_inventory.txt b/collector/tests/recorded/nxos_5k_nofex/show_inventory.txt
new file mode 100644
index 0000000..f73c7b6
--- /dev/null
+++ b/collector/tests/recorded/nxos_5k_nofex/show_inventory.txt
@@ -0,0 +1,5 @@
+NAME: "Chassis",  DESCR: "Nexus 5548 Chassis"                     
+PID: N5K-C5548UP         ,  VID: V01 ,  SN: SSI16010ABC          
+
+NAME: "Module 1",  DESCR: "O2 32X10GE/Modular Universal Platform Supervisor"
+PID: N5K-C5548UP         ,  VID: V01 ,  SN: FOC16012ABC          
diff --git a/collector/tests/recorded/nxos_5k_nofex/show_version.txt b/collector/tests/recorded/nxos_5k_nofex/show_version.txt
new file mode 100644
index 0000000..da612db
--- /dev/null
+++ b/collector/tests/recorded/nxos_5k_nofex/show_version.txt
@@ -0,0 +1,21 @@
+Cisco Nexus Operating System (NX-OS) Software
+TAC support: http://www.cisco.com/tac
+Copyright (c) 2002-2019, Cisco Systems, Inc. All rights reserved.
+
+Software
+  BIOS:      version 2.0.0
+  loader:    version N/A
+  kickstart: version 7.3(8)N1(1)
+  system:    version 7.3(8)N1(1)
+  power-seq: Module 1: version v1.0
+  BIOS compile time:       02/07/2019
+  kickstart image file is: bootflash:///n5000-uk9-kickstart.7.3.8.N1.1.bin
+
+Hardware
+  cisco Nexus 5548 Chassis ("O2 32X10GE/Modular Universal Platform Supervisor")
+  Intel(R) Xeon(R) CPU         with 8253848 kB of memory.
+  Processor Board ID FOC16012ABC
+
+  Device name: N5K-AGG-01
+  bootflash:    2007040 kB
+Kernel uptime is 12 day(s), 0 hour(s), 5 minute(s), 0 second(s)
diff --git a/collector/tests/recorded/nxos_9k_fex/expected.json b/collector/tests/recorded/nxos_9k_fex/expected.json
new file mode 100644
index 0000000..bbe2e5c
--- /dev/null
+++ b/collector/tests/recorded/nxos_9k_fex/expected.json
@@ -0,0 +1,7 @@
+{"hostname": "N9K-CORE-01", "vendor": "Cisco", "platform": "nxos", "model": "N9K-C93180YC-EX", "serial": "FDO22150ABC",
+ "os_version": "9.3(8)", "uptime_sec": 10380130,
+ "members": [
+   {"position": 101, "serial": "SSI15200ABC", "model": "N2K-C2248TP-1GE", "role": "fex"},
+   {"position": 102, "serial": "SSI15200DEF", "model": "N2K-C2248TP-1GE", "role": "fex"},
+   {"position": 103, "serial": "SSI15200GHI", "model": "N2K-C2248TP-1GE", "role": "fex"}],
+ "warnings": ["FEX not online: 103"]}
diff --git a/collector/tests/recorded/nxos_9k_fex/show_fex.txt b/collector/tests/recorded/nxos_9k_fex/show_fex.txt
new file mode 100644
index 0000000..8f31969
--- /dev/null
+++ b/collector/tests/recorded/nxos_9k_fex/show_fex.txt
@@ -0,0 +1,6 @@
+  FEX         FEX           FEX                       FEX               
+Number    Description      State            Model            Serial     
+------------------------------------------------------------------------
+101        FEX0101                Online    N2K-C2248TP-1GE   SSI15200ABC
+102        FEX0102                Online    N2K-C2248TP-1GE   SSI15200DEF
+103        FEX0103               Offline    N2K-C2248TP-1GE   SSI15200GHI
diff --git a/collector/tests/recorded/nxos_9k_fex/show_inventory.txt b/collector/tests/recorded/nxos_9k_fex/show_inventory.txt
new file mode 100644
index 0000000..a0ed361
--- /dev/null
+++ b/collector/tests/recorded/nxos_9k_fex/show_inventory.txt
@@ -0,0 +1,14 @@
+NAME: "Chassis",  DESCR: "Nexus9000 C93180YC-EX chassis"           
+PID: N9K-C93180YC-EX     ,  VID: V03  ,  SN: FDO22150ABC          
+
+NAME: "Slot 1",  DESCR: "48x10/25G + 6x40/100G Ethernet Module"  
+PID: N9K-C93180YC-EX     ,  VID: V03  ,  SN: FDO22150ABC          
+
+NAME: "Power Supply 1",  DESCR: "Nexus9000 C93180YC-EX chassis Power Supply"
+PID: NXA-PAC-650W-PE     ,  VID: V01  ,  SN: LIT21310AAA          
+
+NAME: "FEX 101 CHASSIS",  DESCR: "Fabric Extender Module: 48x1GE, 4x10GE Supervisor"
+PID: N2K-C2248TP-1GE     ,  VID: V03  ,  SN: SSI15200ABC          
+
+NAME: "FEX 102 CHASSIS",  DESCR: "Fabric Extender Module: 48x1GE, 4x10GE Supervisor"
+PID: N2K-C2248TP-1GE     ,  VID: V03  ,  SN: SSI15200DEF          
diff --git a/collector/tests/recorded/nxos_9k_fex/show_version.txt b/collector/tests/recorded/nxos_9k_fex/show_version.txt
new file mode 100644
index 0000000..605f52c
--- /dev/null
+++ b/collector/tests/recorded/nxos_9k_fex/show_version.txt
@@ -0,0 +1,24 @@
+Cisco Nexus Operating System (NX-OS) Software
+TAC support: http://www.cisco.com/tac
+Documents: http://www.cisco.com/en/US/products/ps9372/tsd_products_support_series_home.html
+Copyright (c) 2002-2021, Cisco Systems, Inc. All rights reserved.
+
+Software
+  BIOS: version 07.69
+ NXOS: version 9.3(8)
+  BIOS compile time:  04/08/2021
+  NXOS image file is: bootflash:///nxos.9.3.8.bin
+  NXOS compile time:  8/18/2021 3:00:00 [08/18/2021 12:39:33]
+
+
+Hardware
+  cisco Nexus9000 C93180YC-EX chassis 
+  Intel(R) Xeon(R) CPU  @ 1.80GHz with 24569968 kB of memory.
+  Processor Board ID FDO22150ABC
+
+  Device name: N9K-CORE-01
+  bootflash:   53298520 kB
+Kernel uptime is 120 day(s), 3 hour(s), 22 minute(s), 10 second(s)
+
+Last reset at 123456 usecs after Mon Aug 14 09:12:05 2026
+  Reason: Reset Requested by CLI command reload
diff --git a/collector/tests/test_facts.py b/collector/tests/test_facts.py
new file mode 100644
index 0000000..49154e2
--- /dev/null
+++ b/collector/tests/test_facts.py
@@ -0,0 +1,155 @@
+"""Phase 1 inventory through the real drivers + runner, against local fakes."""
+import json
+import os
+import sys
+import threading
+from http.server import BaseHTTPRequestHandler, HTTPServer
+from pathlib import Path
+
+import pytest
+
+sys.path.insert(0, str(Path(__file__).parent))
+from fakes.fake_ssh_device import PASSWORD, USERNAME, FakeDevice  # noqa: E402
+
+from topoforge_collector.drivers.base import Credential  # noqa: E402
+from topoforge_collector.normalize.schema import Facts  # noqa: E402
+from topoforge_collector.runner import run_job  # noqa: E402
+
+REC = Path(__file__).parent / "recorded"
+JUNOS_PREP = {
+    "set cli screen-width 511": "Screen width set to 511",
+    "set cli screen-length 0": "Screen length set to 0",
+    "set cli complete-on-space off": "Disabling complete-on-space",
+}
+
+
+def _cli_outputs(case, commands, suffix=""):
+    out = {}
+    for cmd in commands:
+        f = REC / case / (cmd.replace(" ", "_") + ".txt")
+        if f.exists():
+            out[cmd + suffix] = f.read_text().replace("\n", "\r\n")
+    return out
+
+
+def _wire(c: Credential):
+    return {"kind": c.kind, "username": c.username, "params": c.params, "secret": c.secret}
+
+
+def _job(primary=None, snmp=None, driver="auto"):
+    return {
+        "job": {"id": "j1", "kind": "facts", "attempt": 1},
+        "target": {"id": "t1", "name": "X", "mgmt_ip": "127.0.0.1", "driver": driver, "netbox_device_id": 7},
+        "credentials": {"primary": primary, "snmp": snmp},
+        "timeout_sec": 15,
+    }
+
+
+def _ssh(dev):
+    return _wire(Credential("ssh", USERNAME, {"port": dev.port}, {"password": PASSWORD}))
+
+
+def test_ios_stack_over_legacy_ssh():
+    cmds = ("show version", "show inventory", "show switch")
+    dev = FakeDevice("DIST-B1-01#", outputs=_cli_outputs("ios_3750e_stack", cmds), legacy=True)
+    try:
+        out = run_job(_job(primary=_ssh(dev), driver="ios"))
+    finally:
+        dev.close()
+    Facts.model_validate(out)
+    d = out["device"]
+    assert out["kind"] == "facts" and out["driver"] == "ssh:ios"
+    assert (d["hostname"], d["model"], d["serial"], d["os_version"]) == ("DIST-B1-01", "WS-C3750E-48PD-S", "FDO1234A1BC", "15.0(2)SE11")
+    assert [m["serial"] for m in d["members"]] == ["FDO1234A1BC", "FDO1234B2CD"]
+    assert out["warnings"] == []
+
+
+def test_ios_single_switch_rejecting_show_switch():
+    cmds = ("show version", "show inventory", "show switch")
+    dev = FakeDevice("ACC-FL2-01#", outputs=_cli_outputs("ios_2960g", cmds))
+    try:
+        out = run_job(_job(primary=_ssh(dev), driver="ios"))
+    finally:
+        dev.close()
+    assert out["device"]["serial"] == "FOC1150Z0AB" and out["device"]["members"] == []
+    assert out["warnings"] == []  # show switch is optional
+
+
+def test_nxos_with_fex():
+    cmds = ("show version", "show inventory", "show fex")
+    dev = FakeDevice("N9K-CORE-01#", outputs=_cli_outputs("nxos_9k_fex", cmds))
+    try:
+        out = run_job(_job(primary=_ssh(dev), driver="nxos"))
+    finally:
+        dev.close()
+    assert out["device"]["model"] == "N9K-C93180YC-EX"
+    assert [m["position"] for m in out["device"]["members"]] == [101, 102, 103]
+    assert out["warnings"] == ["ssh: FEX not online: 103"]
+
+
+def test_junos_cluster():
+    cmds = ("show version", "show chassis hardware", "show chassis cluster status")
+    outputs = {**JUNOS_PREP, **_cli_outputs("junos_srx_cluster", cmds, " | no-more")}
+    dev = FakeDevice(f"{USERNAME}@SRX-EDGE-01> ", outputs=outputs)
+    try:
+        out = run_job(_job(primary=_ssh(dev), driver="junos"))
+    finally:
+        dev.close()
+    d = out["device"]
+    assert (d["hostname"], d["model"], d["serial"]) == ("SRX-EDGE-01", "SRX1500", "DB4419AF0123")
+    assert [(m["position"], m["role"]) for m in d["members"]] == [(0, "primary"), (1, "secondary")]
+
+
+class _Forti(BaseHTTPRequestHandler):
+    case = "fortios_ha"
+
+    def log_message(self, *a):
+        pass
+
+    def do_GET(self):
+        files = {"/api/v2/monitor/system/status": "system_status.json", "/api/v2/monitor/system/ha-peer": "ha_peer.json"}
+        name = files.get(self.path)
+        if self.headers.get("Authorization") != "Bearer t0k" or not name:
+            self.send_response(401 if name else 404)
+            self.end_headers()
+            return
+        body = (REC / self.case / name).read_bytes()
+        self.send_response(200)
+        self.send_header("Content-Type", "application/json")
+        self.end_headers()
+        self.wfile.write(body)
+
+
+def test_fortigate_ha_over_api():
+    srv = HTTPServer(("127.0.0.1", 0), _Forti)
+    threading.Thread(target=srv.serve_forever, daemon=True).start()
+    try:
+        cred = _wire(Credential("api_token", "", {"port": srv.server_address[1], "scheme": "http"}, {"token": "t0k"}))
+        out = run_job(_job(primary=cred, driver="fortigate"))
+    finally:
+        srv.shutdown()
+    d = out["device"]
+    assert (d["model"], d["serial"], d["os_version"]) == ("FG-1100F", "FG1K1FTB00000001", "7.2.8")
+    assert [m["role"] for m in d["members"]] == ["primary", "secondary"]
+
+
+@pytest.mark.skipif(not os.environ.get("TOPOFORGE_TEST_SNMP"), reason="set TOPOFORGE_TEST_SNMP=host:port:community")
+def test_snmp_entity_walk_then_ssh_merge():
+    """snmpd serves an ENTITY-MIB 2-member stack (override lines); SSH output wins where it has data."""
+    host, port, community = os.environ["TOPOFORGE_TEST_SNMP"].split(":")
+    snmp = {"kind": "snmp_v2c", "username": "", "params": {"port": int(port)}, "secret": {"community": community}}
+    out = run_job(_job(snmp=snmp, driver="snmp"))
+    d = out["device"]
+    assert out["transport"] == "snmp" and d["platform"] == "ios"
+    assert (d["model"], d["serial"]) == ("WS-C3750E-48PD-S", "FDO1234A1BC")
+    assert [m["serial"] for m in d["members"]] == ["FDO1234A1BC", "FDO1234B2CD"]
+
+    cmds = ("show version", "show inventory", "show switch")
+    dev = FakeDevice("ACC-FL2-01#", outputs=_cli_outputs("ios_2960g", cmds))
+    try:
+        merged = run_job(_job(primary=_ssh(dev), snmp=snmp, driver="auto"))
+    finally:
+        dev.close()
+    # SSH says single 2960G: its model/serial AND its (empty) member list win over SNMP
+    assert merged["device"]["serial"] == "FOC1150Z0AB" and merged["device"]["members"] == []
+    assert merged["driver"] == "snmp+ssh:ios" and merged["device"]["uptime_sec"] == 45214860
diff --git a/collector/tests/test_parsers.py b/collector/tests/test_parsers.py
new file mode 100644
index 0000000..27107c2
--- /dev/null
+++ b/collector/tests/test_parsers.py
@@ -0,0 +1,141 @@
+"""Parsers against recorded device outputs (tests/recorded/<case>/)."""
+import json
+import sys
+from pathlib import Path
+
+import pytest
+
+sys.path.insert(0, str(Path(__file__).parent.parent))
+from topoforge_collector.parsers import cisco_ios, cisco_nxos, entity_mib, fortios, junos  # noqa: E402
+from topoforge_collector.parsers.common import is_cli_error, parse_show_inventory, parse_uptime  # noqa: E402
+
+REC = Path(__file__).parent / "recorded"
+CLI = {"ios": cisco_ios, "nxos": cisco_nxos, "junos": junos}
+
+
+def _outputs(case: Path, module) -> dict:
+    out = {}
+    for cmd in module.COMMANDS:
+        f = case / (cmd.replace(" ", "_") + ".txt")
+        if f.exists():
+            out[cmd] = "" if is_cli_error(f.read_text()) else f.read_text()
+    return out
+
+
+def _case_list():
+    for case in sorted(p for p in REC.iterdir() if p.is_dir()):
+        yield pytest.param(case, id=case.name)
+
+
+def _cases():
+    return list(_case_list())
+
+
+@pytest.mark.parametrize("case", _cases())
+def test_recorded_case(case):
+    expected = json.loads((case / "expected.json").read_text())
+    want_warnings = expected.pop("warnings", [])
+    if case.name.startswith("fortios"):
+        status = json.loads((case / "system_status.json").read_text())
+        ha = json.loads((case / "ha_peer.json").read_text())
+        facts, warnings = fortios.build_facts(status, ha)
+    else:
+        module = CLI[case.name.split("_")[0].replace("iosxe", "ios")]
+        facts, warnings = module.build_facts(_outputs(case, module))
+    got = facts.model_dump()
+    got.pop("sys_object_id")
+    assert got == expected
+    assert warnings == want_warnings
+
+
+def test_uptime_units():
+    assert parse_uptime("1 year, 2 weeks, 3 days, 4 hours, 5 minutes") == 31536000 + 2 * 604800 + 3 * 86400 + 4 * 3600 + 300
+    assert parse_uptime("120 day(s), 3 hour(s), 22 minute(s), 10 second(s)") == 120 * 86400 + 3 * 3600 + 22 * 60 + 10
+    assert parse_uptime("") is None
+
+
+def test_inventory_handles_empty_pid_and_double_spaces():
+    items = parse_show_inventory(
+        'NAME: "Gi0/1", DESCR: "SFP"\nPID:                     , VID:      , SN: FNS1\n\n'
+        'NAME: "Chassis",  DESCR: "N9K"\nPID: N9K-X  ,  VID: V01  ,  SN: FDO9\n'
+    )
+    assert items == [
+        {"name": "Gi0/1", "descr": "SFP", "pid": "", "vid": "", "sn": "FNS1"},
+        {"name": "Chassis", "descr": "N9K", "pid": "N9K-X", "vid": "V01", "sn": "FDO9"},
+    ]
+
+
+def test_cli_error_detection():
+    assert is_cli_error("% Invalid input detected at '^' marker.")
+    assert is_cli_error("error: Chassis cluster is not enabled.")
+    assert is_cli_error("   ")
+    assert not is_cli_error("Hostname: SRX-01")
+
+
+def test_ios_without_inventory_falls_back_to_show_version():
+    ver = (REC / "ios_2960g" / "show_version.txt").read_text()
+    facts, warnings = cisco_ios.build_facts({"show version": ver, "show inventory": ""})
+    assert (facts.model, facts.serial) == ("WS-C2960G-24TC-L", "FOC1150Z0AB")
+    assert warnings and "show version" in warnings[0]
+
+
+def test_ios_stack_with_provisioned_member_warns():
+    case = REC / "iosxe_3850_stack"
+    outputs = _outputs(case, cisco_ios)
+    outputs["show switch"] += " 4       Member   0000.0000.0000     0      V07     Provisioned          \n"
+    facts, warnings = cisco_ios.build_facts(outputs)
+    assert len(facts.members) == 3
+    assert warnings == ["stack positions provisioned but not present: 4"]
+
+
+def test_nxos_fex_fallback_from_inventory():
+    case = REC / "nxos_9k_fex"
+    outputs = _outputs(case, cisco_nxos)
+    outputs["show fex"] = ""
+    facts, _ = cisco_nxos.build_facts(outputs)
+    assert [m.position for m in facts.members] == [101, 102]
+
+
+def test_junos_cluster_lost_node_warns():
+    case = REC / "junos_srx_cluster"
+    outputs = _outputs(case, junos)
+    outputs["show chassis cluster status"] = outputs["show chassis cluster status"].replace(
+        "node1  100      secondary", "node1  100      lost     ", 1
+    )
+    _, warnings = junos.build_facts(outputs)
+    assert warnings == ["cluster nodes not healthy: node1"]
+
+
+ENT = entity_mib.ENT_PHYSICAL
+
+
+def _vb(rows):
+    out = {}
+    for idx, r in rows.items():
+        for col, key in entity_mib.COLUMNS.items():
+            if key in r:
+                out[f"{ENT}.{col}.{idx}"] = r[key]
+    return out
+
+
+def test_entity_mib_stack():
+    rows = entity_mib.rows_from_varbinds(_vb({
+        1: {"class": "11", "name": "c37xx Stack", "serial": "", "model": ""},
+        1001: {"class": "3", "name": "1", "serial": "FDO1234A1BC", "model": "WS-C3750E-48PD-S", "sw_rev": "15.0(2)SE11", "contained_in": "1"},
+        1002: {"class": "10", "name": "GigabitEthernet1/0/1", "serial": "", "model": ""},
+        2001: {"class": "3", "name": "2", "serial": "FDO1234B2CD", "model": "WS-C3750E-48PD-S", "contained_in": "1"},
+    }))
+    facts = entity_mib.build_facts(rows)
+    assert (facts.model, facts.serial, facts.os_version) == ("WS-C3750E-48PD-S", "FDO1234A1BC", "15.0(2)SE11")
+    assert [(m.position, m.serial) for m in facts.members] == [(1, "FDO1234A1BC"), (2, "FDO1234B2CD")]
+
+
+def test_entity_mib_nexus_with_fex_and_single():
+    rows = entity_mib.rows_from_varbinds(_vb({
+        10: {"class": "3", "name": "Nexus9000 C93180YC-EX chassis", "serial": "FDO22150ABC", "model": "N9K-C93180YC-EX"},
+        101: {"class": "3", "name": "Fex-101 Nexus2248 Chassis", "serial": "SSI15200ABC", "model": "N2K-C2248TP-1GE"},
+    }))
+    facts = entity_mib.build_facts(rows)
+    assert facts.serial == "FDO22150ABC"
+    assert [(m.position, m.role) for m in facts.members] == [(101, "fex")]
+    assert entity_mib.build_facts({}).serial is None
diff --git a/collector/topoforge_collector/__init__.py b/collector/topoforge_collector/__init__.py
index c354f07..7a1be10 100644
--- a/collector/topoforge_collector/__init__.py
+++ b/collector/topoforge_collector/__init__.py
@@ -1,2 +1,2 @@
 """TopoForge device collector."""
-__version__ = "0.1.0"
+__version__ = "0.2.0"
diff --git a/collector/topoforge_collector/drivers/base.py b/collector/topoforge_collector/drivers/base.py
index 644f220..dd5e3b9 100644
--- a/collector/topoforge_collector/drivers/base.py
+++ b/collector/topoforge_collector/drivers/base.py
@@ -59,4 +59,8 @@ class Driver(ABC):
     def probe(self) -> ProbeResult:
         """Cheap reachability + identity check (hostname, platform). Phase 0."""
 
-    # Phase 1+ (facts, interfaces, neighbors) are added to concrete drivers later.
+    def facts(self) -> ProbeResult:
+        """Read-only inventory: model, serial, OS version, stack / HA members. Phase 1."""
+        raise DriverError(f"{self.name} does not support inventory collection")
+
+    # Phase 3+ (interfaces, neighbors) are added to concrete drivers later.
diff --git a/collector/topoforge_collector/drivers/fortigate.py b/collector/topoforge_collector/drivers/fortigate.py
index 3769105..6a6ddb7 100644
--- a/collector/topoforge_collector/drivers/fortigate.py
+++ b/collector/topoforge_collector/drivers/fortigate.py
@@ -9,6 +9,7 @@ import requests
 import urllib3
 
 from ..normalize.schema import DeviceFacts
+from ..parsers import fortios
 from .base import Driver, DriverError, ProbeResult
 
 
@@ -56,3 +57,14 @@ class FortiGateDriver(Driver):
             os_version=(data.get("version") or "").lstrip("v") or None,
         )
         return ProbeResult(device=device, transport="api", driver=self.name)
+
+    def facts(self) -> ProbeResult:
+        status = self._get("/api/v2/monitor/system/status")
+        warnings: list[str] = []
+        try:
+            ha = self._get("/api/v2/monitor/system/ha-peer")
+        except DriverError as e:
+            ha = None
+            warnings.append(f"ha-peer: {e}")
+        device, parse_warnings = fortios.build_facts(status, ha)
+        return ProbeResult(device=device, transport="api", driver=self.name, warnings=warnings + parse_warnings)
diff --git a/collector/topoforge_collector/drivers/snmp.py b/collector/topoforge_collector/drivers/snmp.py
index 5de0095..e45b9e0 100644
--- a/collector/topoforge_collector/drivers/snmp.py
+++ b/collector/topoforge_collector/drivers/snmp.py
@@ -16,6 +16,7 @@ from pysnmp.hlapi.v3arch.asyncio import (
     SnmpEngine,
     UdpTransportTarget,
     UsmUserData,
+    bulk_walk_cmd,
     get_cmd,
     usmAesCfb128Protocol,
     usmAesCfb192Protocol,
@@ -32,8 +33,11 @@ from pysnmp.hlapi.v3arch.asyncio import (
 )
 
 from ..normalize.schema import DeviceFacts
+from ..parsers import entity_mib
 from .base import Driver, DriverError, ProbeResult
 
+WALK_MAX_ROWS = 5000  # per column; a Nexus with many FEX has a few thousand entities
+
 OID_SYS_DESCR = "1.3.6.1.2.1.1.1.0"
 OID_SYS_OBJECT_ID = "1.3.6.1.2.1.1.2.0"
 OID_SYS_UPTIME = "1.3.6.1.2.1.1.3.0"
@@ -139,6 +143,37 @@ class SnmpDriver(Driver):
     def get(self, oids: list[str]) -> dict[str, Any]:
         return asyncio.run(self._get(oids))
 
+    async def _walk(self, roots: list[str]) -> dict[str, str]:
+        """GETBULK walk of each root (subtree only). Returns {oid: value-as-text}."""
+        engine = SnmpEngine()
+        out: dict[str, str] = {}
+        try:
+            port = int(self.credential.params.get("port", 161))
+            transport = await UdpTransportTarget.create((self.host, port), timeout=min(self.timeout, 5), retries=1)
+            auth = self._auth_data()
+            for root in roots:
+                count = 0
+                async for err_ind, err_stat, _idx, var_binds in bulk_walk_cmd(
+                    engine, auth, transport, ContextData(), 0, 25, ObjectType(ObjectIdentity(root)), lexicographicMode=False
+                ):
+                    if err_ind:
+                        raise DriverError(f"SNMP walk: {err_ind}")
+                    if err_stat:
+                        break  # e.g. noSuchName on v1-only agents: treat as empty
+                    for name, val in var_binds:
+                        if val.__class__.__name__ in ("NoSuchObject", "NoSuchInstance", "EndOfMibView"):
+                            continue
+                        out[str(name)] = val.prettyPrint() if hasattr(val, "prettyPrint") else str(val)
+                        count += 1
+                    if count >= WALK_MAX_ROWS:
+                        break
+        finally:
+            engine.close_dispatcher()
+        return out
+
+    def walk(self, roots: list[str]) -> dict[str, str]:
+        return asyncio.run(self._walk(roots))
+
     def probe(self) -> ProbeResult:
         vals = self.get([OID_SYS_NAME, OID_SYS_DESCR, OID_SYS_OBJECT_ID, OID_SYS_UPTIME])
         sys_name = str(vals.get(OID_SYS_NAME, "") or "").strip() or None
@@ -155,3 +190,23 @@ class SnmpDriver(Driver):
             uptime_sec=int(int(uptime) / 100) if uptime is not None else None,
         )
         return ProbeResult(device=device, transport="snmp", driver=self.name)
+
+    def facts(self) -> ProbeResult:
+        base = self.probe().device
+        warnings: list[str] = []
+        cols = [f"{entity_mib.ENT_PHYSICAL}.{c}" for c in entity_mib.COLUMNS]
+        try:
+            rows = entity_mib.rows_from_varbinds(self.walk(cols))
+        except DriverError as e:
+            rows = {}
+            warnings.append(f"ENTITY-MIB: {e}")
+        ent = entity_mib.build_facts(rows)
+        if not rows:
+            warnings.append("ENTITY-MIB is empty or not in the SNMP view; model/serial need SSH or API")
+        data = base.model_dump()
+        for k, v in ent.model_dump().items():
+            if v not in (None, "", []) and k in ("model", "serial", "members"):
+                data[k] = v
+            elif v not in (None, "", []) and not data.get(k):
+                data[k] = v
+        return ProbeResult(device=DeviceFacts(**data), transport="snmp", driver=self.name, warnings=warnings)
diff --git a/collector/topoforge_collector/drivers/ssh_cli.py b/collector/topoforge_collector/drivers/ssh_cli.py
index 953d6cf..88e540c 100644
--- a/collector/topoforge_collector/drivers/ssh_cli.py
+++ b/collector/topoforge_collector/drivers/ssh_cli.py
@@ -11,8 +11,14 @@ from netmiko import ConnectHandler
 from netmiko.exceptions import NetmikoAuthenticationException, NetmikoTimeoutException
 
 from ..normalize.schema import DeviceFacts
+from ..parsers import cisco_ios, cisco_nxos, junos
+from ..parsers.common import is_cli_error
 from .base import Driver, DriverError, ProbeResult
 
+PARSERS = {"ios": cisco_ios, "nxos": cisco_nxos, "junos": junos}
+# Commands whose rejection is expected on some models (no stack / no FEX / no cluster)
+OPTIONAL = {"show switch", "show fex", "show chassis cluster status"}
+
 NETMIKO_TYPES = {
     "ios": "cisco_ios",  # IOS and IOS-XE share the CLI for everything we read
     "nxos": "cisco_nxos",
@@ -85,3 +91,36 @@ class SshCliDriver(Driver):
             platform=self.platform,
         )
         return ProbeResult(device=device, transport="ssh", driver=self.name)
+
+    def facts(self) -> ProbeResult:
+        """Run the platform's read-only `show` commands and parse them (no config mode, no writes)."""
+        parser = PARSERS[self.platform]
+        conn = self._connect()
+        outputs: dict[str, str] = {}
+        warnings: list[str] = []
+        try:
+            prompt = conn.find_prompt()
+            for cmd in parser.COMMANDS:
+                full = f"{cmd} | no-more" if self.platform == "junos" else cmd
+                try:
+                    out = conn.send_command(full, read_timeout=max(30, self.timeout * 2), strip_command=True, strip_prompt=True)
+                except Exception as e:  # noqa: BLE001 - one slow command must not lose the others
+                    warnings.append(f"{cmd}: {type(e).__name__}")
+                    continue
+                if is_cli_error(out):
+                    if cmd not in OPTIONAL:
+                        warnings.append(f"{cmd}: rejected by device")
+                    outputs[cmd] = ""
+                else:
+                    outputs[cmd] = out
+        finally:
+            try:
+                conn.disconnect()
+            except Exception:  # noqa: BLE001
+                pass
+        if not outputs.get("show version"):
+            raise DriverError("show version returned nothing; check privilege level of the SSH user")
+        device, parse_warnings = parser.build_facts(outputs)
+        if not device.hostname:
+            device = device.model_copy(update={"hostname": hostname_from_prompt(prompt, self.platform)})
+        return ProbeResult(device=device, transport="ssh", driver=self.name, warnings=warnings + parse_warnings)
diff --git a/collector/topoforge_collector/main.py b/collector/topoforge_collector/main.py
index c66142b..81c2eb4 100644
--- a/collector/topoforge_collector/main.py
+++ b/collector/topoforge_collector/main.py
@@ -20,7 +20,7 @@ from .drivers.base import DriverError
 from .runner import run_job
 
 log = logging.getLogger("topoforge.collector")
-CAPABILITIES = ["probe"]
+CAPABILITIES = ["probe", "facts"]
 
 
 class Collector:
diff --git a/collector/topoforge_collector/parsers/__init__.py b/collector/topoforge_collector/parsers/__init__.py
new file mode 100644
index 0000000..4a57be1
--- /dev/null
+++ b/collector/topoforge_collector/parsers/__init__.py
@@ -0,0 +1,4 @@
+"""Pure text/JSON parsers: device output -> DeviceFacts.
+
+No network access here, so every parser is tested against recorded outputs in tests/recorded/.
+"""
diff --git a/collector/topoforge_collector/parsers/cisco_ios.py b/collector/topoforge_collector/parsers/cisco_ios.py
new file mode 100644
index 0000000..de37d7f
--- /dev/null
+++ b/collector/topoforge_collector/parsers/cisco_ios.py
@@ -0,0 +1,115 @@
+"""Cisco IOS / IOS-XE inventory (Catalyst 2960G, 3750E, 3850, 9k, ISR).
+
+Commands: show version, show inventory, show switch (stacks; rejected on non-stack models).
+"""
+from __future__ import annotations
+
+import re
+
+from ..normalize.schema import ChassisMember, DeviceFacts
+from .common import clean, is_cli_error, parse_show_inventory, parse_uptime
+
+COMMANDS = ("show version", "show inventory", "show switch")
+
+_STACK_NAME = re.compile(r"^(?:switch\s*)?(\d{1,2})$", re.I)
+
+
+def parse_show_version(text: str) -> dict:
+    t = text or ""
+    out: dict = {}
+    m = re.search(r"Cisco IOS[ -]XE Software,\s*Version\s+(\S+)", t) or re.search(
+        r"Cisco IOS Software.*?Version\s+([^\s,]+)", t
+    )
+    if m:
+        out["os_version"] = m.group(1).rstrip(",")
+    m = re.search(r"^(\S+)\s+uptime is\s+(.+)$", t, re.M)
+    if m:
+        out["hostname"] = m.group(1)
+        out["uptime_sec"] = parse_uptime(m.group(2))
+    m = re.search(r"^Model [Nn]umber\s*:\s*(\S+)", t, re.M)
+    if m:
+        out["model"] = m.group(1)
+    else:
+        m = re.search(r"^[Cc]isco\s+(\S+)\s+\(.*?\)\s+processor", t, re.M)
+        if m:
+            out["model"] = m.group(1)
+    m = re.search(r"^System [Ss]erial [Nn]umber\s*:\s*(\S+)", t, re.M) or re.search(
+        r"Processor board ID\s+(\S+)", t
+    )
+    if m:
+        out["serial"] = m.group(1).rstrip(",")
+    return out
+
+
+def parse_show_switch(text: str) -> list[dict]:
+    """Stack table -> [{position, role, mac, priority, state, local}]."""
+    if is_cli_error(text):
+        return []
+    rows = []
+    for line in (text or "").splitlines():
+        m = re.match(
+            r"^\s*(\*?)\s*(\d{1,2})\s+(Active|Standby|Member|Master|Provisioned|Removed)\s+([0-9a-f.]+)\s+(\d+)\s+\S+\s+(.+?)\s*$",
+            line,
+            re.I,
+        )
+        if m:
+            rows.append(
+                {
+                    "local": m.group(1) == "*",
+                    "position": int(m.group(2)),
+                    "role": m.group(3).lower(),
+                    "mac": m.group(4),
+                    "priority": int(m.group(5)),
+                    "state": m.group(6).strip(),
+                }
+            )
+    return rows
+
+
+def build_facts(outputs: dict[str, str]) -> tuple[DeviceFacts, list[str]]:
+    """outputs: command -> raw text. Returns (facts, warnings)."""
+    warnings: list[str] = []
+    ver = parse_show_version(outputs.get("show version", ""))
+    inv = [] if is_cli_error(outputs.get("show inventory", "")) else parse_show_inventory(outputs.get("show inventory", ""))
+    stack = parse_show_switch(outputs.get("show switch", ""))
+    roles = {s["position"]: s["role"] for s in stack}
+
+    chassis = []
+    for e in inv:
+        m = _STACK_NAME.match(e["name"])
+        if m and e["sn"]:
+            chassis.append({"position": int(m.group(1)), "model": e["pid"] or e["descr"], "serial": e["sn"]})
+    chassis.sort(key=lambda c: c["position"])
+
+    model, serial = None, None
+    members: list[ChassisMember] = []
+    if len(chassis) >= 2:
+        members = [
+            ChassisMember(position=c["position"], serial=c["serial"], model=c["model"], role=roles.get(c["position"]))
+            for c in chassis
+        ]
+        active = next((c for c in chassis if roles.get(c["position"]) in ("active", "master")), chassis[0])
+        model, serial = active["model"], active["serial"]
+        provisioned = [s["position"] for s in stack if s["role"] == "provisioned" or s["state"].lower() == "provisioned"]
+        if provisioned:
+            warnings.append(f"stack positions provisioned but not present: {', '.join(map(str, provisioned))}")
+    elif len(chassis) == 1:
+        model, serial = chassis[0]["model"], chassis[0]["serial"]
+    else:
+        top = next((e for e in inv if e["name"].lower() in ("chassis", "")), inv[0] if inv else None)
+        if top:
+            model, serial = clean(top["pid"]) or clean(top["descr"]), clean(top["sn"])
+    if not inv and outputs.get("show inventory") is not None:
+        warnings.append("show inventory returned nothing usable; model/serial taken from show version")
+
+    facts = DeviceFacts(
+        hostname=ver.get("hostname"),
+        vendor="Cisco",
+        platform="ios",
+        model=model or ver.get("model"),
+        serial=serial or ver.get("serial"),
+        os_version=ver.get("os_version"),
+        uptime_sec=ver.get("uptime_sec"),
+        members=members,
+    )
+    return facts, warnings
diff --git a/collector/topoforge_collector/parsers/cisco_nxos.py b/collector/topoforge_collector/parsers/cisco_nxos.py
new file mode 100644
index 0000000..89879ac
--- /dev/null
+++ b/collector/topoforge_collector/parsers/cisco_nxos.py
@@ -0,0 +1,85 @@
+"""Cisco NX-OS inventory (Nexus 9k/7k/5k/3k, with FEX).
+
+Commands: show version, show inventory, show fex (rejected when feature fex is off).
+Each FEX is reported as a member with role "fex": it is a separate box with its own serial.
+"""
+from __future__ import annotations
+
+import re
+
+from ..normalize.schema import ChassisMember, DeviceFacts
+from .common import is_cli_error, parse_show_inventory, parse_uptime
+
+COMMANDS = ("show version", "show inventory", "show fex")
+
+
+def parse_show_version(text: str) -> dict:
+    t = text or ""
+    out: dict = {}
+    for key in ("NXOS", "system", "kickstart"):
+        m = re.search(rf"^\s*{key}:\s+version\s+(\S+)", t, re.M | re.I)
+        if m:
+            out["os_version"] = m.group(1)
+            break
+    m = re.search(r"Device name:\s*(\S+)", t)
+    if m:
+        out["hostname"] = m.group(1)
+    m = re.search(r"^\s*cisco\s+(.+?)\s+[Cc]hassis", t, re.M)
+    if m:
+        out["chassis_descr"] = m.group(1).strip()
+    m = re.search(r"Processor [Bb]oard ID\s+(\S+)", t)
+    if m:
+        out["serial"] = m.group(1)
+    m = re.search(r"Kernel uptime is\s+(.+)$", t, re.M)
+    if m:
+        out["uptime_sec"] = parse_uptime(m.group(1))
+    return out
+
+
+def parse_show_fex(text: str) -> list[dict]:
+    if is_cli_error(text):
+        return []
+    rows = []
+    for line in (text or "").splitlines():
+        tok = line.split()
+        if len(tok) >= 5 and tok[0].isdigit():
+            rows.append({"number": int(tok[0]), "state": tok[-3], "model": tok[-2], "serial": tok[-1]})
+    return rows
+
+
+def build_facts(outputs: dict[str, str]) -> tuple[DeviceFacts, list[str]]:
+    warnings: list[str] = []
+    ver = parse_show_version(outputs.get("show version", ""))
+    inv_text = outputs.get("show inventory", "")
+    inv = [] if is_cli_error(inv_text) else parse_show_inventory(inv_text)
+    fex = parse_show_fex(outputs.get("show fex", ""))
+
+    chassis = next((e for e in inv if e["name"].lower() == "chassis"), None)
+    model = chassis["pid"] if chassis and chassis["pid"] else None
+    serial = chassis["sn"] if chassis and chassis["sn"] else ver.get("serial")
+
+    if not fex:  # fall back to inventory "FEX 101 CHASSIS"
+        for e in inv:
+            m = re.match(r"^FEX\s*(\d+)\s+CHASSIS$", e["name"], re.I)
+            if m and e["sn"]:
+                fex.append({"number": int(m.group(1)), "state": "", "model": e["pid"], "serial": e["sn"]})
+    members = [
+        ChassisMember(position=f["number"], serial=f["serial"], model=f["model"] or None, role="fex")
+        for f in sorted(fex, key=lambda f: f["number"])
+        if f["serial"] and f["serial"] != "--"
+    ]
+    offline = [str(f["number"]) for f in fex if f["state"] and f["state"].lower() not in ("online", "")]
+    if offline:
+        warnings.append(f"FEX not online: {', '.join(offline)}")
+
+    facts = DeviceFacts(
+        hostname=ver.get("hostname"),
+        vendor="Cisco",
+        platform="nxos",
+        model=model,
+        serial=serial,
+        os_version=ver.get("os_version"),
+        uptime_sec=ver.get("uptime_sec"),
+        members=members,
+    )
+    return facts, warnings
diff --git a/collector/topoforge_collector/parsers/common.py b/collector/topoforge_collector/parsers/common.py
new file mode 100644
index 0000000..99a7e41
--- /dev/null
+++ b/collector/topoforge_collector/parsers/common.py
@@ -0,0 +1,60 @@
+"""Helpers shared by the inventory parsers."""
+from __future__ import annotations
+
+import re
+
+_UNITS = {
+    "year": 365 * 86400,
+    "week": 7 * 86400,
+    "day": 86400,
+    "hour": 3600,
+    "minute": 60,
+    "second": 1,
+}
+
+INVALID_MARKERS = (
+    "% invalid input",
+    "% incomplete command",
+    "% ambiguous command",
+    "invalid command",
+    "syntax error",
+    "unknown command",
+    "error: chassis cluster is not enabled",
+    "is not supported",
+)
+
+
+def is_cli_error(output: str) -> bool:
+    """True when a command was rejected (unsupported on this model / not configured)."""
+    low = (output or "").strip().lower()
+    return not low or any(m in low for m in INVALID_MARKERS)
+
+
+def parse_uptime(text: str) -> int | None:
+    """'2 years, 14 weeks, 3 days, 5 hours, 12 minutes' or '120 day(s), 3 hour(s)' -> seconds."""
+    total = 0
+    found = False
+    for num, unit in re.findall(r"(\d+)\s+(year|week|day|hour|minute|second)", text or "", re.I):
+        total += int(num) * _UNITS[unit.lower()]
+        found = True
+    return total if found else None
+
+
+INVENTORY_RE = re.compile(
+    r'NAME:\s*"(?P<name>[^"]*)"\s*,\s*DESCR:\s*"(?P<descr>[^"]*)"\s*[\r\n]+\s*'
+    r"PID:\s*(?P<pid>[^,]*?)\s*,\s*VID:\s*(?P<vid>[^,]*?)\s*,\s*SN:\s*(?P<sn>\S*)",
+    re.I,
+)
+
+
+def parse_show_inventory(text: str) -> list[dict]:
+    """Cisco IOS / IOS-XE / NX-OS `show inventory` -> [{name, descr, pid, vid, sn}]."""
+    out = []
+    for m in INVENTORY_RE.finditer(text or ""):
+        out.append({k: (m.group(k) or "").strip() for k in ("name", "descr", "pid", "vid", "sn")})
+    return out
+
+
+def clean(value: str | None) -> str | None:
+    v = (value or "").strip().strip(",").strip()
+    return v or None
diff --git a/collector/topoforge_collector/parsers/entity_mib.py b/collector/topoforge_collector/parsers/entity_mib.py
new file mode 100644
index 0000000..5333c5c
--- /dev/null
+++ b/collector/topoforge_collector/parsers/entity_mib.py
@@ -0,0 +1,56 @@
+"""ENTITY-MIB (RFC 6933) chassis inventory - works on every SNMP device in the fleet.
+
+Only these columns of entPhysicalTable (1.3.6.1.2.1.47.1.1.1.1) are walked:
+  .4 ContainedIn  .5 Class  .7 Name  .10 SoftwareRev  .11 SerialNum  .13 ModelName
+"""
+from __future__ import annotations
+
+import re
+
+from ..normalize.schema import ChassisMember, DeviceFacts
+
+ENT_PHYSICAL = "1.3.6.1.2.1.47.1.1.1.1"
+COLUMNS = {4: "contained_in", 5: "class", 7: "name", 10: "sw_rev", 11: "serial", 13: "model"}
+CLASS_CHASSIS = 3
+
+
+def rows_from_varbinds(varbinds: dict[str, str]) -> dict[int, dict]:
+    """{'1.3.6.1.2.1.47.1.1.1.1.11.1001': 'FOC...'} -> {1001: {'serial': 'FOC...'}}."""
+    rows: dict[int, dict] = {}
+    prefix = ENT_PHYSICAL + "."
+    for oid, value in varbinds.items():
+        oid = oid.lstrip(".")
+        if not oid.startswith(prefix):
+            continue
+        col, _, idx = oid[len(prefix):].partition(".")
+        if not idx.isdigit() or int(col) not in COLUMNS:
+            continue
+        rows.setdefault(int(idx), {})[COLUMNS[int(col)]] = str(value).strip()
+    return rows
+
+
+def build_facts(rows: dict[int, dict]) -> DeviceFacts:
+    chassis = [
+        (idx, r)
+        for idx, r in sorted(rows.items())
+        if str(r.get("class", "")) == str(CLASS_CHASSIS) and r.get("serial")
+    ]
+    fex = [(i, r) for i, r in chassis if "fex" in r.get("name", "").lower()]
+    boxes = [(i, r) for i, r in chassis if "fex" not in r.get("name", "").lower()]
+
+    members: list[ChassisMember] = []
+    if len(boxes) >= 2:
+        for n, (idx, r) in enumerate(boxes, start=1):
+            m = re.search(r"(\d+)", r.get("name", ""))
+            members.append(ChassisMember(position=int(m.group(1)) if m else n, serial=r["serial"], model=r.get("model") or None))
+    for idx, r in fex:
+        m = re.search(r"(\d+)", r.get("name", ""))
+        members.append(ChassisMember(position=int(m.group(1)) if m else None, serial=r["serial"], model=r.get("model") or None, role="fex"))
+
+    main = boxes[0][1] if boxes else (chassis[0][1] if chassis else {})
+    return DeviceFacts(
+        model=main.get("model") or None,
+        serial=main.get("serial") or None,
+        os_version=main.get("sw_rev") or None,
+        members=members,
+    )
diff --git a/collector/topoforge_collector/parsers/fortios.py b/collector/topoforge_collector/parsers/fortios.py
new file mode 100644
index 0000000..8129feb
--- /dev/null
+++ b/collector/topoforge_collector/parsers/fortios.py
@@ -0,0 +1,46 @@
+"""FortiGate inventory from the REST API (FortiOS 6.4 / 7.x).
+
+/api/v2/monitor/system/status  -> serial, version, model, hostname
+/api/v2/monitor/system/ha-peer -> one entry per HA unit (empty / one entry when HA is off)
+"""
+from __future__ import annotations
+
+from ..normalize.schema import ChassisMember, DeviceFacts
+
+
+def model_of(results: dict) -> str | None:
+    number = (results.get("model_number") or "").strip()
+    if number:
+        return f"FG-{number}"  # Fortinet SKU style, e.g. FG-1100F
+    return results.get("model") or results.get("model_name")
+
+
+def build_facts(status: dict, ha_peers: dict | None) -> tuple[DeviceFacts, list[str]]:
+    warnings: list[str] = []
+    res = status.get("results") or {}
+    members: list[ChassisMember] = []
+    peers = (ha_peers or {}).get("results") or []
+    if isinstance(peers, list) and len(peers) >= 2:
+        for i, p in enumerate(sorted(peers, key=lambda p: -(p.get("priority") or 0))):
+            serial = p.get("serial_no") or p.get("serial")
+            if not serial:
+                continue
+            primary = p.get("primary", p.get("master"))
+            members.append(
+                ChassisMember(
+                    position=i,
+                    serial=serial,
+                    model=model_of(res),
+                    role="primary" if primary else "secondary" if primary is not None else None,
+                )
+            )
+    facts = DeviceFacts(
+        hostname=res.get("hostname"),
+        vendor="Fortinet",
+        platform="fortios",
+        model=model_of(res),
+        serial=status.get("serial"),
+        os_version=(status.get("version") or "").lstrip("v") or None,
+        members=members,
+    )
+    return facts, warnings
diff --git a/collector/topoforge_collector/parsers/junos.py b/collector/topoforge_collector/parsers/junos.py
new file mode 100644
index 0000000..306f439
--- /dev/null
+++ b/collector/topoforge_collector/parsers/junos.py
@@ -0,0 +1,93 @@
+"""Juniper Junos inventory (SRX standalone and chassis cluster).
+
+Commands: show version, show chassis hardware, show chassis cluster status.
+A cluster prints one section per node ("node0:", "node1:"); each node is a member.
+"""
+from __future__ import annotations
+
+import re
+
+from ..normalize.schema import ChassisMember, DeviceFacts
+from .common import is_cli_error
+
+COMMANDS = ("show version", "show chassis hardware", "show chassis cluster status")
+
+
+def split_nodes(text: str) -> dict[str, str]:
+    """'node0:\n----\n...' sections -> {'node0': text}. No sections -> {'': text}."""
+    parts = re.split(r"^(node\d+):\s*$", text or "", flags=re.M)
+    if len(parts) == 1:
+        return {"": text or ""}
+    return {parts[i]: parts[i + 1] for i in range(1, len(parts) - 1, 2)}
+
+
+def parse_show_version(text: str) -> dict:
+    out: dict = {}
+    m = re.search(r"^Hostname:\s*(\S+)", text or "", re.M)
+    if m:
+        out["hostname"] = m.group(1)
+    m = re.search(r"^Model:\s*(\S+)", text or "", re.M)
+    if m:
+        out["model"] = m.group(1).upper()
+    m = re.search(r"^Junos:\s*(\S+)", text or "", re.M) or re.search(r"JUNOS (?:Software Release|Base OS boot) \[([^\]]+)\]", text or "")
+    if m:
+        out["os_version"] = m.group(1)
+    return out
+
+
+def parse_chassis(text: str) -> dict | None:
+    m = re.search(r"^Chassis\s+(\S+)\s+(.+?)\s*$", text or "", re.M)
+    if not m:
+        return None
+    return {"serial": m.group(1), "model": m.group(2).strip().upper()}
+
+
+def parse_cluster_status(text: str) -> dict[int, str]:
+    """Redundancy group 0 roles -> {0: 'primary', 1: 'secondary'}."""
+    if is_cli_error(text):
+        return {}
+    block = re.split(r"Redundancy group:\s*0\b", text or "", maxsplit=1)
+    if len(block) < 2:
+        return {}
+    rg0 = re.split(r"Redundancy group:\s*\d+", block[1], maxsplit=1)[0]
+    return {int(n): role.lower() for n, role in re.findall(r"^\s*node(\d+)\s+\d+\s+(\S+)", rg0, re.M)}
+
+
+def build_facts(outputs: dict[str, str]) -> tuple[DeviceFacts, list[str]]:
+    warnings: list[str] = []
+    ver_nodes = split_nodes(outputs.get("show version", ""))
+    ver = next(iter(ver_nodes.values()), "")
+    v = parse_show_version(ver)
+    hw_nodes = split_nodes(outputs.get("show chassis hardware", ""))
+    roles = parse_cluster_status(outputs.get("show chassis cluster status", ""))
+
+    chassis = {}
+    for node, txt in hw_nodes.items():
+        c = parse_chassis(txt)
+        if c:
+            chassis[int(node[4:]) if node else 0] = c
+
+    members: list[ChassisMember] = []
+    if len(chassis) >= 2:
+        members = [
+            ChassisMember(position=n, serial=c["serial"], model=c["model"], role=roles.get(n))
+            for n, c in sorted(chassis.items())
+        ]
+        main_node = next((n for n, r in roles.items() if r == "primary"), min(chassis))
+        main = chassis[main_node]
+        down = [f"node{n}" for n, r in roles.items() if r in ("lost", "disabled", "ineligible")]
+        if down:
+            warnings.append(f"cluster nodes not healthy: {', '.join(down)}")
+    else:
+        main = next(iter(chassis.values()), None)
+
+    facts = DeviceFacts(
+        hostname=v.get("hostname"),
+        vendor="Juniper",
+        platform="junos",
+        model=(main or {}).get("model") or v.get("model"),
+        serial=(main or {}).get("serial"),
+        os_version=v.get("os_version"),
+        members=members,
+    )
+    return facts, warnings
diff --git a/collector/topoforge_collector/runner.py b/collector/topoforge_collector/runner.py
index 940cadc..529a22d 100644
--- a/collector/topoforge_collector/runner.py
+++ b/collector/topoforge_collector/runner.py
@@ -96,8 +96,81 @@ def run_probe(job: dict) -> dict:
     return facts.to_wire()
 
 
+def _merge_facts(results: list[ProbeResult]) -> DeviceFacts:
+    """SSH/API facts win; SNMP fills empty scalar fields.
+
+    Members are never mixed: when SSH/API succeeded, its member list is authoritative even if
+    empty (it ran `show switch` / ha-peer and saw a single box); SNMP members are used only alone.
+    """
+    ordered = sorted(results, key=lambda r: 0 if r.transport != "snmp" else 1)
+    device = ordered[0].device
+    for r in ordered[1:]:
+        members = device.members
+        device = _merge(device, r.device).model_copy(update={"members": members})
+    return device
+
+
+def run_facts(job: dict) -> dict:
+    """Phase 1 inventory: every configured transport, read-only. Fails only if all transports fail."""
+    target = job["target"]
+    creds = job.get("credentials") or {}
+    host = target["mgmt_ip"]
+    driver = target.get("driver") or "auto"
+    if driver not in SUPPORTED_DRIVERS:
+        raise DriverError(f"Unknown driver {driver!r}")
+    timeout = float(job.get("timeout_sec") or 30)
+
+    snmp_cred = Credential.from_wire(creds.get("snmp"))
+    primary_cred = Credential.from_wire(creds.get("primary"))
+    if snmp_cred is None and primary_cred is None:
+        raise DriverError("Target has no credentials assigned")
+
+    started = time.monotonic()
+    results: list[ProbeResult] = []
+    warnings: list[str] = []
+    platform_hint = driver if driver in NETMIKO_TYPES else None
+
+    if snmp_cred is not None:
+        try:
+            r = SnmpDriver(host, snmp_cred, timeout=min(timeout, 5)).facts()
+            results.append(r)
+            warnings += [f"snmp: {w}" for w in r.warnings]
+            platform_hint = platform_hint or r.device.platform
+        except DriverError as e:
+            warnings.append(f"snmp: {e}")
+
+    if driver != "snmp" and primary_cred is not None:
+        try:
+            d = _primary_driver(driver, host, primary_cred, platform_hint, timeout)
+            if d is not None:
+                r = d.facts()
+                results.append(r)
+                warnings += [f"{r.transport}: {w}" for w in r.warnings]
+        except DriverError as e:
+            warnings.append(f"{primary_cred.kind}: {e}")
+
+    if not results:
+        raise DriverError("; ".join(warnings) or "No transport succeeded")
+
+    device = _merge_facts(results)
+    best = sorted(results, key=lambda r: 0 if r.transport != "snmp" else 1)[0]
+    facts = Facts(
+        kind="facts",
+        target=Target(target_id=target["id"], mgmt_ip=host, netbox_device_id=target.get("netbox_device_id")),
+        collected_at=datetime.now(timezone.utc).isoformat(timespec="seconds"),
+        driver="+".join(r.driver for r in results),
+        transport=best.transport,
+        duration_ms=int((time.monotonic() - started) * 1000),
+        device=device,
+        warnings=warnings,
+    )
+    return facts.to_wire()
+
+
 def run_job(job: dict) -> dict:
     kind = job.get("job", {}).get("kind")
     if kind == "probe":
         return run_probe(job)
+    if kind == "facts":
+        return run_facts(job)
     raise DriverError(f"Job kind {kind!r} is not implemented in this collector version")
diff --git a/frontend/src/components/modals/DiscoveryModal.jsx b/frontend/src/components/modals/DiscoveryModal.jsx
index 48e809c..7fa12e3 100644
--- a/frontend/src/components/modals/DiscoveryModal.jsx
+++ b/frontend/src/components/modals/DiscoveryModal.jsx
@@ -13,9 +13,11 @@ import {
   AlertTriangle,
   Download,
   Save,
-  ShieldCheck
+  ShieldCheck,
+  ClipboardList
 } from 'lucide-react';
 import { apiFetch } from '../../api/client';
+import InventoryTab from './InventoryTab';
 
 const KIND_LABELS = { ssh: 'SSH', snmp_v2c: 'SNMP v2c', snmp_v3: 'SNMP v3', api_token: 'API token' };
 const DRIVER_LABELS = {
@@ -515,7 +517,7 @@ export default function DiscoveryModal({ isOpen, onClose, activeSite, onToast })
 
   return (
     <div className="fixed inset-0 z-[145] bg-black/75 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
-      <div className="w-full max-w-4xl max-h-[88vh] bg-[#232326] border border-neutral-700/90 rounded-2xl shadow-2xl flex flex-col overflow-hidden text-neutral-200">
+      <div className="w-full max-w-6xl max-h-[90vh] bg-[#232326] border border-neutral-700/90 rounded-2xl shadow-2xl flex flex-col overflow-hidden text-neutral-200">
         <div className="px-5 py-3.5 bg-[#1b1b1e] border-b border-neutral-800 flex items-center justify-between gap-3 shrink-0">
           <div className="flex items-center gap-3">
             <div className="w-9 h-9 rounded-xl bg-violet-500/15 border border-violet-500/35 flex items-center justify-center">
@@ -523,7 +525,7 @@ export default function DiscoveryModal({ isOpen, onClose, activeSite, onToast })
             </div>
             <div>
               <h2 className="text-sm font-bold text-white tracking-wide">Device Discovery</h2>
-              <p className="text-[11px] text-neutral-400">Collector credentials & targets · Phase 0 (connectivity test)</p>
+              <p className="text-[11px] text-neutral-400">Credentials, targets and read-only inventory · Phase 1</p>
             </div>
           </div>
           <div className="flex items-center gap-3">
@@ -541,7 +543,8 @@ export default function DiscoveryModal({ isOpen, onClose, activeSite, onToast })
         <div className="px-5 pt-2.5 bg-[#1e1e22] border-b border-neutral-800 flex gap-2 shrink-0">
           {[
             ['targets', `Targets (${targets.length})`, Server],
-            ['credentials', `Credentials (${credentials.length})`, KeyRound]
+            ['credentials', `Credentials (${credentials.length})`, KeyRound],
+            ['inventory', 'Inventory', ClipboardList]
           ].map(([key, label, Icon]) => (
             <button
               key={key}
@@ -555,11 +558,11 @@ export default function DiscoveryModal({ isOpen, onClose, activeSite, onToast })
         </div>
 
         <div className="p-5 overflow-y-auto">
-          {tab === 'targets' ? (
+          {tab === 'targets' && (
             <TargetsTab targets={targets} credentials={credentials} activeSite={activeSite} reload={reload} onToast={onToast} />
-          ) : (
-            <CredentialsTab credentials={credentials} reload={reload} onToast={onToast} />
           )}
+          {tab === 'credentials' && <CredentialsTab credentials={credentials} reload={reload} onToast={onToast} />}
+          {tab === 'inventory' && <InventoryTab activeSite={activeSite} targets={targets} status={status} onToast={onToast} />}
         </div>
       </div>
     </div>
diff --git a/frontend/src/components/modals/InventoryTab.jsx b/frontend/src/components/modals/InventoryTab.jsx
new file mode 100644
index 0000000..2e163bb
--- /dev/null
+++ b/frontend/src/components/modals/InventoryTab.jsx
@@ -0,0 +1,411 @@
+import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
+import {
+  Play,
+  Loader2,
+  Square,
+  RefreshCw,
+  FileDown,
+  ChevronRight,
+  ChevronDown,
+  ExternalLink,
+  AlertTriangle,
+  Info,
+  Search
+} from 'lucide-react';
+import { apiFetch } from '../../api/client';
+
+// Phase 1: read-only inventory runs and the drift report. Nothing here writes to NetBox.
+const STATUS = {
+  pending: { label: 'Pending', cls: 'bg-neutral-700/40 border-neutral-600 text-neutral-300', hint: 'Job not finished yet' },
+  unreachable: { label: 'Unreachable', cls: 'bg-red-500/15 border-red-500/40 text-red-300', hint: 'Every transport failed' },
+  netbox_error: { label: 'NetBox error', cls: 'bg-red-500/15 border-red-500/40 text-red-300', hint: 'NetBox could not be read' },
+  unlinked: { label: 'Not linked', cls: 'bg-sky-500/15 border-sky-500/40 text-sky-300', hint: 'Target has no NetBox device' },
+  conflict: { label: 'Serial conflict', cls: 'bg-fuchsia-500/15 border-fuchsia-500/40 text-fuchsia-300', hint: 'A serial belongs to another NetBox device' },
+  drift: { label: 'Drift', cls: 'bg-amber-500/15 border-amber-500/40 text-amber-300', hint: 'A NetBox field differs from the device' },
+  missing: { label: 'Missing members', cls: 'bg-orange-500/15 border-orange-500/40 text-orange-300', hint: 'Stack / HA / FEX members not in NetBox' },
+  match: { label: 'Match', cls: 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300', hint: 'Everything compared is equal' }
+};
+const ORDER = Object.keys(STATUS);
+const SEVERITY_CLS = {
+  conflict: 'text-fuchsia-300',
+  drift: 'text-amber-300',
+  missing: 'text-orange-300',
+  info: 'text-neutral-400'
+};
+
+const inputCls =
+  'px-2.5 py-1.5 rounded-lg bg-[#1b1b1e] border border-neutral-700 text-xs text-neutral-100 focus:outline-none focus:border-violet-500';
+const btnCls = 'flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-50';
+
+async function api(path, options = {}) {
+  const resp = await apiFetch(`/discovery${path}`, { ...options, body: options.body ? JSON.stringify(options.body) : undefined });
+  const data = await resp.json().catch(() => ({}));
+  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
+  return data;
+}
+
+const fmtTime = (ts) => (ts ? new Date(ts).toLocaleString() : '–');
+const runLabel = (r) => `${fmtTime(r.createdAt)} · ${r.scopeLabel || r.scope} · ${r.status}`;
+
+function StatusBadge({ status }) {
+  const s = STATUS[status] || STATUS.pending;
+  return (
+    <span title={s.hint} className={`inline-block px-1.5 py-0.5 rounded border text-[10px] font-medium whitespace-nowrap ${s.cls}`}>
+      {s.label}
+    </span>
+  );
+}
+
+function Cell({ device, netbox, differs }) {
+  return (
+    <div className="leading-tight">
+      <div className={`font-mono ${differs ? 'text-amber-200' : 'text-neutral-200'}`}>{device || <span className="text-neutral-600">–</span>}</div>
+      {netbox !== undefined && <div className="font-mono text-[10px] text-neutral-500">NB: {netbox || '–'}</div>}
+    </div>
+  );
+}
+
+function RowDetails({ row }) {
+  const d = row.device || {};
+  const nb = row.netbox;
+  return (
+    <div className="px-3 pb-3 pt-1 space-y-2.5 text-[11px]">
+      {row.error && <div className="text-red-300 bg-red-500/10 border border-red-500/30 rounded-lg px-2.5 py-1.5">{row.error}</div>}
+      {row.issues.length > 0 && (
+        <table className="w-full">
+          <thead>
+            <tr className="text-neutral-500 text-left">
+              <th className="font-normal pb-1 w-24">Field</th>
+              <th className="font-normal pb-1">Device</th>
+              <th className="font-normal pb-1">NetBox</th>
+              <th className="font-normal pb-1">What it means</th>
+            </tr>
+          </thead>
+          <tbody>
+            {row.issues.map((i, k) => (
+              <tr key={k} className="align-top border-t border-neutral-800">
+                <td className={`py-1 pr-2 ${SEVERITY_CLS[i.severity] || ''}`}>
+                  {i.severity === 'info' ? <Info className="inline w-3 h-3 mr-1" /> : <AlertTriangle className="inline w-3 h-3 mr-1" />}
+                  {i.field}
+                </td>
+                <td className="py-1 pr-2 font-mono text-neutral-200">{i.device ?? '–'}</td>
+                <td className="py-1 pr-2 font-mono text-neutral-400">{i.netbox === '' ? '(empty)' : i.netbox ?? '–'}</td>
+                <td className="py-1 text-neutral-300">{i.message}</td>
+              </tr>
+            ))}
+          </tbody>
+        </table>
+      )}
+      {(d.members || []).length > 0 && (
+        <div>
+          <div className="text-neutral-500 mb-1">Members seen on the device</div>
+          <div className="flex flex-wrap gap-1.5">
+            {d.members.map((m) => (
+              <span key={m.serial} className="px-1.5 py-0.5 rounded bg-neutral-800 border border-neutral-700 font-mono text-[10px] text-neutral-300">
+                {m.role === 'fex' ? `FEX ${m.position}` : `#${m.position ?? '?'}`}
+                {m.role && m.role !== 'fex' ? ` ${m.role}` : ''} · {m.serial}
+                {m.model ? ` · ${m.model}` : ''}
+              </span>
+            ))}
+          </div>
+        </div>
+      )}
+      {nb?.virtualChassis && (
+        <div className="text-neutral-500">
+          NetBox virtual chassis <span className="text-neutral-300">{nb.virtualChassis.name}</span>:{' '}
+          {nb.virtualChassis.members.map((m) => `${m.name} (${m.serial || 'no serial'})`).join(', ')}
+        </div>
+      )}
+      {(row.warnings || []).map((w) => (
+        <div key={w} className="text-amber-300/90">⚠ {w}</div>
+      ))}
+      <div className="text-neutral-500">
+        {row.driver && <span className="mr-3">via {row.driver}</span>}
+        {row.collectedAt && <span className="mr-3">collected {fmtTime(Date.parse(row.collectedAt))}</span>}
+        {d.uptime_sec ? <span className="mr-3">uptime {Math.round(d.uptime_sec / 86400)} days</span> : null}
+        {nb?.site && <span>site {nb.site}</span>}
+      </div>
+    </div>
+  );
+}
+
+export default function InventoryTab({ activeSite, targets, status, onToast }) {
+  const [runs, setRuns] = useState([]);
+  const [runId, setRunId] = useState('');
+  const [run, setRun] = useState(null);
+  const [report, setReport] = useState(null);
+  const [scope, setScope] = useState(activeSite ? 'site' : 'all');
+  const [targetId, setTargetId] = useState('');
+  const [busy, setBusy] = useState(false);
+  const [filter, setFilter] = useState('all');
+  const [query, setQuery] = useState('');
+  const [open, setOpen] = useState({});
+  const timer = useRef(null);
+
+  const loadRuns = useCallback(async (selectNewest = false) => {
+    try {
+      const list = await api('/runs');
+      setRuns(list);
+      if (list.length && (selectNewest || !runId)) setRunId(list[0].id);
+    } catch (err) {
+      onToast?.(err.message, 'error');
+    }
+  }, [onToast, runId]);
+
+  useEffect(() => {
+    loadRuns();
+  }, []); // eslint-disable-line react-hooks/exhaustive-deps
+
+  const loadReport = useCallback(async (id, refresh = false) => {
+    if (!id) return;
+    try {
+      const [r, rep] = await Promise.all([api(`/runs/${id}`), api(`/runs/${id}/report${refresh ? '?refresh=1' : ''}`)]);
+      setRun(r);
+      setReport(rep);
+      if (r.status === 'running') {
+        timer.current = setTimeout(() => loadReport(id), 2000);
+      } else {
+        setRuns((list) => list.map((x) => (x.id === r.id ? r : x)));
+      }
+    } catch (err) {
+      onToast?.(err.message, 'error');
+    }
+  }, [onToast]);
+
+  useEffect(() => {
+    clearTimeout(timer.current);
+    setReport(null);
+    setRun(null);
+    setOpen({});
+    if (runId) loadReport(runId);
+    return () => clearTimeout(timer.current);
+  }, [runId, loadReport]);
+
+  const start = async () => {
+    const body = scope === 'site' ? { scope, siteId: activeSite?.id } : scope === 'target' ? { scope, targetId } : { scope: 'all' };
+    setBusy(true);
+    try {
+      const r = await api('/runs', { method: 'POST', body });
+      onToast?.(`Inventory run started for ${r.total} target(s)${r.skipped ? ` · ${r.skipped} skipped (disabled or no credential)` : ''}`, 'success');
+      await loadRuns(true);
+      setRunId(r.id);
+    } catch (err) {
+      onToast?.(err.message, 'error');
+    } finally {
+      setBusy(false);
+    }
+  };
+
+  const cancel = async () => {
+    try {
+      await api(`/runs/${runId}/cancel`, { method: 'POST' });
+      clearTimeout(timer.current);
+      loadReport(runId);
+      loadRuns();
+    } catch (err) {
+      onToast?.(err.message, 'error');
+    }
+  };
+
+  const exportCsv = async () => {
+    try {
+      const resp = await apiFetch(`/discovery/runs/${runId}/report.csv`);
+      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
+      const blob = await resp.blob();
+      const name = (resp.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/)?.[1] || 'topoforge-inventory.csv';
+      const url = URL.createObjectURL(blob);
+      const a = document.createElement('a');
+      a.href = url;
+      a.download = name;
+      document.body.appendChild(a);
+      a.click();
+      a.remove();
+      setTimeout(() => URL.revokeObjectURL(url), 1000);
+    } catch (err) {
+      onToast?.(`CSV export failed: ${err.message}`, 'error');
+    }
+  };
+
+  const rows = useMemo(() => {
+    const q = query.trim().toLowerCase();
+    return (report?.rows || []).filter(
+      (r) =>
+        (filter === 'all' || r.status === filter) &&
+        (!q || [r.name, r.mgmtIp, r.device?.serial, r.device?.model, r.netbox?.name].some((v) => String(v || '').toLowerCase().includes(q)))
+    );
+  }, [report, filter, query]);
+
+  const p = run?.progress;
+  const finished = p ? p.done + p.failed + p.cancelled : 0;
+  const pct = run?.total ? Math.round((finished / run.total) * 100) : 0;
+  const differs = (r, code) => r.issues.some((i) => i.code === code);
+
+  return (
+    <div className="space-y-3">
+      {status && !status.inventorySupported && (
+        <div className="text-[11px] text-amber-200 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">
+          No online collector supports inventory (collector 0.2.0 or newer is needed). Runs will wait in the queue until one connects.
+        </div>
+      )}
+
+      <div className="p-3 rounded-xl bg-[#1e1e22] border border-neutral-800 flex flex-wrap items-center gap-2">
+        <span className="text-[11px] text-neutral-400">Collect model, serial, OS version and stack/HA members from</span>
+        <select className={inputCls} value={scope} onChange={(e) => setScope(e.target.value)}>
+          {activeSite && <option value="site">Site “{activeSite.name}”</option>}
+          <option value="all">All targets</option>
+          <option value="target">One target…</option>
+        </select>
+        {scope === 'target' && (
+          <select className={inputCls} value={targetId} onChange={(e) => setTargetId(e.target.value)}>
+            <option value="">— choose —</option>
+            {targets.map((t) => (
+              <option key={t.id} value={t.id}>{t.name} ({t.mgmtIp})</option>
+            ))}
+          </select>
+        )}
+        <button
+          type="button"
+          disabled={busy || (scope === 'target' && !targetId)}
+          onClick={start}
+          className={`${btnCls} bg-violet-600 hover:bg-violet-500 text-white ml-auto`}
+        >
+          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />} Run inventory
+        </button>
+      </div>
+      <p className="text-[10px] text-neutral-500">
+        Read-only: the collector runs only <span className="font-mono">show</span> commands, SNMP reads and API GETs, and nothing is written to NetBox. Applying
+        changes comes in Phase 2.
+      </p>
+
+      {runs.length > 0 && (
+        <div className="flex flex-wrap items-center gap-2">
+          <select className={`${inputCls} min-w-[280px]`} value={runId} onChange={(e) => setRunId(e.target.value)}>
+            {runs.map((r) => (
+              <option key={r.id} value={r.id}>{runLabel(r)}</option>
+            ))}
+          </select>
+          {run?.status === 'running' && (
+            <button type="button" onClick={cancel} className={`${btnCls} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`}>
+              <Square className="w-3.5 h-3.5" /> Cancel
+            </button>
+          )}
+          <button type="button" title="Compare again with the current NetBox data" disabled={!run || run.status === 'running'} onClick={() => loadReport(runId, true)} className={`${btnCls} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`}>
+            <RefreshCw className="w-3.5 h-3.5" /> Re-compare
+          </button>
+          <button type="button" disabled={!report} onClick={exportCsv} className={`${btnCls} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`}>
+            <FileDown className="w-3.5 h-3.5" /> CSV
+          </button>
+          {run && (
+            <div className="flex items-center gap-2 ml-auto text-[11px] text-neutral-400">
+              {run.status === 'running' && <Loader2 className="w-3.5 h-3.5 animate-spin text-violet-400" />}
+              <div className="w-36 h-1.5 rounded bg-neutral-800 overflow-hidden">
+                <div className="h-full bg-violet-500" style={{ width: `${pct}%` }} />
+              </div>
+              <span>
+                {finished}/{run.total}
+                {p?.failed ? ` · ${p.failed} failed` : ''}
+                {p?.cancelled ? ` · ${p.cancelled} cancelled` : ''}
+              </span>
+            </div>
+          )}
+        </div>
+      )}
+
+      {report?.netbox?.error && (
+        <div className="text-[11px] text-red-300 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2">{report.netbox.error}</div>
+      )}
+      {report && !report.netbox?.osVersionField && report.netbox?.configured && (
+        <p className="text-[10px] text-neutral-500">
+          OS version is not compared: none of the linked NetBox devices has a custom field named os_version, software_version or sw_version.
+        </p>
+      )}
+
+      {report && (
+        <>
+          <div className="flex flex-wrap items-center gap-1.5">
+            <button type="button" onClick={() => setFilter('all')} className={`px-2 py-1 rounded-lg border text-[11px] ${filter === 'all' ? 'border-violet-500 text-white bg-violet-500/15' : 'border-neutral-700 text-neutral-400 hover:text-neutral-200'}`}>
+              All {report.rows.length}
+            </button>
+            {ORDER.filter((s) => report.summary[s]).map((s) => (
+              <button key={s} type="button" onClick={() => setFilter(filter === s ? 'all' : s)} className={`px-2 py-1 rounded-lg border text-[11px] ${STATUS[s].cls} ${filter === s ? 'ring-1 ring-white/40' : 'opacity-80 hover:opacity-100'}`}>
+                {STATUS[s].label} {report.summary[s]}
+              </button>
+            ))}
+            <div className="relative ml-auto">
+              <Search className="w-3.5 h-3.5 text-neutral-500 absolute left-2 top-1/2 -translate-y-1/2" />
+              <input className={`${inputCls} pl-7 w-52`} placeholder="Name, IP, serial, model" value={query} onChange={(e) => setQuery(e.target.value)} />
+            </div>
+          </div>
+
+          <div className="rounded-xl border border-neutral-800 overflow-hidden">
+            <table className="w-full text-[11px]">
+              <thead className="bg-[#1b1b1e] text-neutral-500 text-left">
+                <tr>
+                  <th className="font-normal px-3 py-2 w-6" />
+                  <th className="font-normal py-2 pr-2">Device</th>
+                  <th className="font-normal py-2 pr-2">Status</th>
+                  <th className="font-normal py-2 pr-2">Model</th>
+                  <th className="font-normal py-2 pr-2">Serial</th>
+                  <th className="font-normal py-2 pr-2">OS version</th>
+                  <th className="font-normal py-2 pr-3">NetBox</th>
+                </tr>
+              </thead>
+              <tbody>
+                {rows.map((r) => {
+                  const isOpen = Boolean(open[r.targetId]);
+                  const d = r.device || {};
+                  const nb = r.netbox;
+                  return (
+                    <React.Fragment key={r.targetId}>
+                      <tr
+                        className="border-t border-neutral-800 hover:bg-neutral-800/40 cursor-pointer align-top"
+                        onClick={() => setOpen((o) => ({ ...o, [r.targetId]: !o[r.targetId] }))}
+                      >
+                        <td className="px-3 py-2 text-neutral-500">{isOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}</td>
+                        <td className="py-2 pr-2">
+                          <div className="font-semibold text-white">{r.name}</div>
+                          <div className="font-mono text-[10px] text-neutral-500">{r.mgmtIp}{d.hostname && d.hostname !== r.name ? ` · ${d.hostname}` : ''}</div>
+                        </td>
+                        <td className="py-2 pr-2">
+                          <StatusBadge status={r.status} />
+                          {r.issues.length > 0 && <div className="text-[10px] text-neutral-500 mt-0.5">{r.issues.length} note(s)</div>}
+                        </td>
+                        <td className="py-2 pr-2"><Cell device={d.model} netbox={nb ? nb.partNumber || nb.model : undefined} differs={differs(r, 'model_mismatch')} /></td>
+                        <td className="py-2 pr-2"><Cell device={d.serial} netbox={nb ? nb.serial : undefined} differs={differs(r, 'serial_mismatch') || differs(r, 'serial_empty')} /></td>
+                        <td className="py-2 pr-2"><Cell device={d.os_version} netbox={nb?.osVersionField ? nb.osVersion : undefined} differs={differs(r, 'os_version_mismatch')} /></td>
+                        <td className="py-2 pr-3">
+                          {nb ? (
+                            <a href={nb.url || undefined} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className="text-violet-300 hover:text-violet-200 inline-flex items-center gap-1">
+                              {nb.name} <ExternalLink className="w-3 h-3" />
+                            </a>
+                          ) : (
+                            <span className="text-neutral-600">{r.netboxDeviceId ? `#${r.netboxDeviceId}` : '–'}</span>
+                          )}
+                        </td>
+                      </tr>
+                      {isOpen && (
+                        <tr className="bg-[#1e1e22]">
+                          <td colSpan={7}><RowDetails row={r} /></td>
+                        </tr>
+                      )}
+                    </React.Fragment>
+                  );
+                })}
+                {rows.length === 0 && (
+                  <tr>
+                    <td colSpan={7} className="text-center text-neutral-500 py-6">No rows match this filter.</td>
+                  </tr>
+                )}
+              </tbody>
+            </table>
+          </div>
+          <p className="text-[10px] text-neutral-500">
+            Compared {fmtTime(report.generatedAt)}. Hostname and platform differences are shown as notes only; they do not change the status.
+          </p>
+        </>
+      )}
+
+      {!runs.length && <div className="text-xs text-neutral-500 py-8 text-center">No inventory run yet. Pick a scope and press Run inventory.</div>}
+    </div>
+  );
+}
PATCH_EOF

echo "==> Dry run..."
if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git apply --check "$PATCH_FILE"; MODE=git
else
  command -v patch >/dev/null 2>&1 || { echo "ERROR: install 'patch' (sudo apt install patch)." >&2; exit 1; }
  patch -p1 --dry-run --forward < "$PATCH_FILE" >/dev/null; MODE=patch
fi
echo "    OK"

mkdir -p "$BACKUP_DIR"
for f in "${FILES[@]}"; do mkdir -p "$BACKUP_DIR/$(dirname "$f")"; cp -p "$f" "$BACKUP_DIR/$f"; done
echo "==> Applying patch (backup: $BACKUP_DIR)"
if [[ $MODE == git ]]; then git apply "$PATCH_FILE"; else patch -p1 --forward --no-backup-if-mismatch < "$PATCH_FILE" >/dev/null; fi

echo "==> Syntax check"
for f in backend/modules/discovery/discovery.db.js backend/modules/discovery/discovery.routes.js \
         backend/modules/discovery/discovery.service.js backend/modules/discovery/inventory.service.js \
         backend/modules/discovery/inventory.compare.js backend/services/auditLog.service.js; do node --check "$f"; done
PY=python3
[[ -x collector/.venv/bin/python ]] && PY=collector/.venv/bin/python
"$PY" - <<'PYEOF'
import pathlib
for f in pathlib.Path("collector/topoforge_collector").rglob("*.py"):
    compile(f.read_text(encoding="utf-8"), str(f), "exec")  # syntax only, writes nothing
PYEOF
if [[ -x collector/.venv/bin/python ]]; then
  (cd collector && .venv/bin/python -c "import topoforge_collector.runner, topoforge_collector.parsers.cisco_ios; from topoforge_collector import __version__; print('    collector', __version__, 'imports OK')")
else
  echo "    collector/.venv not found: install the collector (bash collector/install-collector.sh --offline)."
fi
echo "    OK"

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

 1) Deploy frontend, restart backend AND collector (the collector runs from this folder)
      sudo cp -r frontend/dist/. /var/www/topoforge/
      sudo systemctl restart topoforge topoforge-collector
      sudo journalctl -u topoforge-collector -n 5 --no-pager     # expect: collector 0.2.0 started

 2) Device Discovery > Inventory: pick a scope (site / all / one target) and press Run inventory.
    The header must show "Collector online · v0.2.0"; an older collector leaves runs queued.

 3) Read the report. Nothing is written to NetBox in Phase 1.
      Match / Drift / Missing members / Serial conflict / Not linked / Unreachable
    Click a row for device-vs-NetBox per field and the stack / HA / FEX members.
    OS version is compared only if NetBox devices have a custom field named
    os_version, software_version or sw_version.

 4) Optional: with many devices raise parallelism in /etc/topoforge/collector.env
      TOPOFORGE_COLLECTOR_WORKERS=8
    (still at most one session per device), then restart topoforge-collector.

Rollback: copy the files back from the backup folder, delete
backend/modules/discovery/inventory.service.js, backend/modules/discovery/inventory.compare.js,
collector/topoforge_collector/parsers/, frontend/src/components/modals/InventoryTab.jsx,
collector/tests/test_parsers.py, collector/tests/test_facts.py, collector/tests/recorded/,
then rebuild and restart both services. The discovery_runs tables can stay; older versions ignore them.
MSG
