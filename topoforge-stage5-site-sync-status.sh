#!/usr/bin/env bash
# TopoForge 8.4.0 - Stage 5: last topology update per site; "Read device now" / "Refresh from NetBox"
#
#  Last topology update (top of the site's canvas, every user)
#    - when the site was last updated from NetBox, and how: automatic sync, "Sync" by a user,
#      "Refresh from NetBox" on a device, or after "Read device now"
#    - what changed: devices / links added, updated, removed; click it for the details
#    - a failed sync shows in red with the NetBox error and keeps the time of the last good update;
#      amber when automatic sync is on but the site has not been updated for much longer than its interval
#    - admins: "Sync now" next to it
#    - every site sync is recorded (new table site_sync_status; no change to existing tables)
#  Right-click on a device (admins, devices linked to NetBox)
#    - Read device now: the collector reads the device now -> changes whose policy is "Automatic" are
#      written to NetBox -> the site is updated from NetBox. The rest stays in a change set for review
#      (Changes tab). Nothing is written when writing to NetBox is off, a change set is open, or an
#      apply is running; the result says why. Progress and result in the Activity bar.
#      The device must be a Device Discovery target with a credential (found by device, NetBox id or IP).
#    - Refresh from NetBox: reads the device's site from NetBox again (data and cables), layout kept
#  Activity bar: device reads, manual site syncs and failed automatic syncs; the canvas updates itself
#  when a read or a sync finishes, also with automatic sync off.
#  Fix: right-clicking a device no longer starts a drag, so its menu always opens.
#  Version   backend + frontend 8.4.0 + CHANGELOG.md. Collector unchanged (0.5.2).
#
# Requires: topoforge-stage4-ip-reassign.sh (8.3.0) applied.
# Usage:    cd ~/topoforge-app && bash topoforge-stage5-site-sync-status.sh
set -euo pipefail
cd "${1:-$(pwd)}"
NEW_VERSION="8.4.0"

[[ -f backend/server.js && -d frontend/src && -d collector/topoforge_collector ]] || { echo "ERROR: run from topoforge-app root." >&2; exit 1; }
[[ -f backend/modules/discovery/ip.reassign.test.js ]] \
  || { echo "ERROR: apply topoforge-stage4-ip-reassign.sh (8.3.0) first." >&2; exit 1; }
if [[ -f backend/services/siteSync.service.js ]]; then echo "Already applied (siteSync.service.js exists)."; exit 0; fi

BACKUP_DIR=".patch-backup-stage5-$(date +%Y%m%d-%H%M%S)"
FILES=(backend/modules/discovery/discovery.db.js
       backend/modules/discovery/discovery.routes.js
       backend/routes/netbox.routes.js
       backend/routes/topology.routes.js
       frontend/src/App.jsx
       frontend/src/components/canvas/CanvasContextMenu.jsx
       frontend/src/components/canvas/TopologyCanvas.jsx
       frontend/src/components/layout/ActivityBar.jsx
       frontend/src/hooks/useTopology.js)
PATCH_FILE="$(mktemp)"
trap 'rm -f -- "$PATCH_FILE"' EXIT
cat > "$PATCH_FILE" <<'PATCH_EOF'
diff --git a/backend/modules/discovery/devicesync.service.js b/backend/modules/discovery/devicesync.service.js
new file mode 100644
index 0000000..747f4e1
--- /dev/null
+++ b/backend/modules/discovery/devicesync.service.js
@@ -0,0 +1,197 @@
+/**
+ * 8.4.0: "Read device now" (right-click on a device in the topology, admins).
+ *
+ *   1. the collector reads the device now (an inventory run with just this target)
+ *   2. the changes whose policy is "Automatic" are written to NetBox; the rest is left in a change set
+ *      for review (Changes tab). Nothing is written when "Allow writing to NetBox" is off, or when a
+ *      change set is already open / an apply is running (that would be replaced or raced).
+ *   3. the device's site is read from NetBox again, so the topology shows the result
+ *
+ * Runs in the backend: closing the page does not stop it. Progress is in the activity bar.
+ */
+const crypto = require('crypto');
+const { db } = require('./discovery.db');
+const svc = require('./discovery.service');
+const inventory = require('./inventory.service');
+const { DiscoveryError } = svc;
+
+const now = () => Date.now();
+const KEEP = 50;
+const READ_TIMEOUT_MS = Number(process.env.TOPOFORGE_DEVICE_READ_TIMEOUT_MS) || 15 * 60 * 1000;
+const POLL_MS = Number(process.env.TOPOFORGE_DEVICE_READ_POLL_MS) || 1000;
+const ACTIVE = ['reading', 'applying', 'refreshing'];
+let netboxStep = Promise.resolve(); // one NetBox step at a time: change sets of two reads must not replace each other
+
+const host = (ip) => String(ip || '').split('/')[0].trim();
+
+const toPublic = (r) => r && {
+  id: r.id,
+  nodeId: r.node_id,
+  nodeName: r.node_name,
+  siteId: r.site_id,
+  targetId: r.target_id,
+  runId: r.run_id,
+  changesetId: r.changeset_id,
+  status: r.status,
+  message: r.step_message,
+  applied: r.applied,
+  failed: r.failed,
+  toReview: r.to_review,
+  warn: r.warn,
+  error: r.error,
+  createdBy: r.created_by,
+  createdAt: r.created_at,
+  updatedAt: r.updated_at,
+  finishedAt: r.finished_at
+};
+
+function set(id, fields) {
+  const keys = Object.keys(fields);
+  db.prepare(`UPDATE discovery_device_syncs SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => fields[k]), now(), id);
+}
+
+function get(id) {
+  const r = db.prepare('SELECT * FROM discovery_device_syncs WHERE id = ?').get(String(id));
+  if (!r) throw new DiscoveryError('Device read not found', 404);
+  return toPublic(r);
+}
+
+function list(limit = 10) {
+  return db.prepare('SELECT * FROM discovery_device_syncs ORDER BY created_at DESC LIMIT ?').all(Math.min(50, Number(limit) || 10)).map(toPublic);
+}
+
+/** the discovery target of a topology device: linked node, then NetBox device, then management IP */
+function targetForNode(node) {
+  const by = [
+    ['node_id = ?', node.id],
+    ['netbox_device_id = ?', node.netboxDeviceId ? Number(node.netboxDeviceId) : null],
+    ['mgmt_ip = ?', host(node.netboxIp) || null]
+  ];
+  for (const [where, v] of by) {
+    if (v === null || v === undefined || v === '') continue;
+    const rows = db.prepare(`SELECT * FROM discovery_targets WHERE ${where} ORDER BY enabled DESC, updated_at DESC`).all(v);
+    if (rows.length) return rows[0];
+  }
+  return null;
+}
+
+function start(nodeId, user = {}) {
+  const node = db.prepare('SELECT * FROM nodes WHERE id = ?').get(String(nodeId));
+  if (!node) throw new DiscoveryError('Device not found', 404);
+  if (node.type === 'remote_peer') throw new DiscoveryError(`"${node.name}" is a link to another site; read it on its own site`);
+  const running = db.prepare(`SELECT * FROM discovery_device_syncs WHERE node_id = ? AND status IN (${ACTIVE.map(() => '?').join(',')})`).get(node.id, ...ACTIVE);
+  if (running) return { ...toPublic(running), already: true };
+
+  const t = targetForNode(node);
+  if (!t) {
+    throw new DiscoveryError(`"${node.name}" is not a Device Discovery target. Add it in Device Discovery › Targets (or Import site), with a credential`, 404);
+  }
+  if (!t.enabled) throw new DiscoveryError(`Target "${t.name}" is disabled in Device Discovery › Targets`);
+  if (!t.credential_id && !t.snmp_credential_id) throw new DiscoveryError(`Target "${t.name}" has no credential (Device Discovery › Targets)`);
+  if (!svc.collectorsOnline().length) throw new DiscoveryError('No collector is online: start topoforge-collector, then try again', 409);
+
+  const run = inventory.startRun({ scope: 'target', targetId: t.id }, user.username);
+  const id = crypto.randomUUID();
+  const ts = now();
+  db.prepare(
+    `INSERT INTO discovery_device_syncs (id, node_id, node_name, site_id, target_id, run_id, status, step_message, created_by, created_at, updated_at)
+     VALUES (?, ?, ?, ?, ?, ?, 'reading', ?, ?, ?, ?)`
+  ).run(id, node.id, node.name, node.siteId, t.id, run.id, `Reading ${t.mgmt_ip}…`, user.username || '', ts, ts);
+  db.prepare('DELETE FROM discovery_device_syncs WHERE id IN (SELECT id FROM discovery_device_syncs ORDER BY created_at DESC LIMIT -1 OFFSET ?)').run(KEEP);
+  setImmediate(() => runSync(id, user).catch((err) => {
+    console.error('[Discovery] device read', err);
+    set(id, { status: 'failed', error: err.message, step_message: '', finished_at: now() });
+  }));
+  return get(id);
+}
+
+const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
+
+async function waitForRun(runId) {
+  const until = now() + READ_TIMEOUT_MS;
+  for (;;) {
+    const run = inventory.getRun(runId);
+    if (run.status !== 'running') return run;
+    if (now() > until) {
+      try { inventory.cancelRun(runId); } catch (_) { /* ignore */ }
+      throw new Error(`The collector did not finish the read within ${Math.round(READ_TIMEOUT_MS / 60000)} minutes`);
+    }
+    await sleep(POLL_MS);
+  }
+}
+
+function inNetboxStep(fn) {
+  const p = netboxStep.catch(() => {}).then(fn);
+  netboxStep = p.catch(() => {});
+  return p;
+}
+
+async function writeToNetbox(id, row, user) {
+  const changesets = require('./changeset.service');
+  const applyJobs = require('./applyjobs.service');
+  const { writeEnabled } = changesets.getPolicies();
+  if (applyJobs.runningJob()) return { warn: 'An apply is running in Changes: nothing written to NetBox for this read' };
+  const open = db.prepare("SELECT id FROM discovery_changesets WHERE status IN ('draft', 'applying')").get();
+  if (open) return { warn: 'A change set is open in Changes (review or discard it first): nothing written to NetBox for this read' };
+
+  set(id, { status: 'applying', step_message: 'Comparing with NetBox…' });
+  const cs = await changesets.createChangeset(row.run_id, user.username);
+  const approved = cs.changes.filter((c) => c.status === 'approved').length;
+  const pending = cs.changes.filter((c) => c.status === 'pending').length;
+  set(id, { changeset_id: cs.id });
+  if (!cs.changes.length) {
+    changesets.discard(cs.id);
+    return { applied: 0, toReview: 0, changesetId: null };
+  }
+  if (!approved) return { applied: 0, toReview: pending };
+  if (!writeEnabled) return { applied: 0, toReview: pending + approved, warn: 'Writing to NetBox is off (Changes tab): nothing written' };
+  set(id, { step_message: `Writing ${approved} automatic change(s) to NetBox…` });
+  const res = await changesets.applyChangeset(cs.id, user, {
+    onProgress: ({ done, total }) => set(id, { step_message: `Writing to NetBox ${done}/${total}…` })
+  });
+  const applied = res.changes.filter((c) => c.status === 'applied').length;
+  const failed = res.changes.filter((c) => ['failed', 'stale'].includes(c.status)).length;
+  return { applied, failed, toReview: pending, warn: res.stoppedBy ? `NetBox: ${res.stoppedBy}` : '' };
+}
+
+async function runSync(id, user) {
+  let row = db.prepare('SELECT * FROM discovery_device_syncs WHERE id = ?').get(id);
+  const run = await waitForRun(row.run_id);
+  const p = run.progress || {};
+  if (run.status === 'cancelled' || p.cancelled) {
+    set(id, { status: 'failed', error: 'The read was cancelled', step_message: '', finished_at: now() });
+    return;
+  }
+  if (p.failed || !p.done) {
+    const t = db.prepare('SELECT last_error FROM discovery_targets WHERE id = ?').get(row.target_id);
+    set(id, { status: 'failed', error: t?.last_error || 'The device could not be read', step_message: '', finished_at: now() });
+    return;
+  }
+
+  // 2. NetBox
+  let out = {};
+  try {
+    out = await inNetboxStep(() => writeToNetbox(id, row, user));
+  } catch (err) {
+    out = { warn: `NetBox changes: ${err.message}` };
+  }
+  set(id, { applied: out.applied || 0, failed: out.failed || 0, to_review: out.toReview || 0, warn: out.warn || '' });
+
+  // 3. topology
+  row = db.prepare('SELECT * FROM discovery_device_syncs WHERE id = ?').get(id);
+  const site = row.site_id && db.prepare('SELECT id, netboxSiteId, netboxSiteSlug FROM sites WHERE id = ?').get(row.site_id);
+  let refreshWarn = '';
+  if (site && (site.netboxSiteId || site.netboxSiteSlug)) {
+    set(id, { status: 'refreshing', step_message: 'Updating the topology from NetBox…' });
+    try {
+      const netboxRouter = require('../../routes/netbox.routes');
+      await netboxRouter.performSiteNetboxSync(site.id, { trigger: 'read', by: user.username || '', device: row.node_name });
+    } catch (err) {
+      refreshWarn = `Topology not updated: ${err.message}`;
+    }
+  }
+  const warn = [row.warn, refreshWarn].filter(Boolean).join(' · ');
+  set(id, { status: 'done', step_message: '', warn, finished_at: now() });
+}
+
+module.exports = { start, get, list, targetForNode };
diff --git a/backend/modules/discovery/discovery.db.js b/backend/modules/discovery/discovery.db.js
index 150894c..85e5a35 100644
--- a/backend/modules/discovery/discovery.db.js
+++ b/backend/modules/discovery/discovery.db.js
@@ -219,6 +219,34 @@ db.prepare(
   "UPDATE discovery_apply_jobs SET status = 'stopped', message = 'TopoForge restarted during the apply; press Apply to go on (approved changes are kept)', finished_at = ? WHERE status = 'running'"
 ).run(Date.now());
 
+// 8.4.0: "Read device now" from the topology (read -> automatic changes to NetBox -> topology refresh)
+db.exec(`
+  CREATE TABLE IF NOT EXISTS discovery_device_syncs (
+    id TEXT PRIMARY KEY,
+    node_id TEXT,
+    node_name TEXT DEFAULT '',
+    site_id TEXT,
+    target_id TEXT,
+    run_id TEXT,
+    changeset_id TEXT,
+    status TEXT NOT NULL CHECK (status IN ('reading', 'applying', 'refreshing', 'done', 'failed')),
+    step_message TEXT DEFAULT '',
+    applied INTEGER NOT NULL DEFAULT 0,
+    failed INTEGER NOT NULL DEFAULT 0,
+    to_review INTEGER NOT NULL DEFAULT 0,
+    warn TEXT DEFAULT '',
+    error TEXT DEFAULT '',
+    created_by TEXT DEFAULT '',
+    created_at INTEGER NOT NULL,
+    updated_at INTEGER NOT NULL,
+    finished_at INTEGER
+  );
+  CREATE INDEX IF NOT EXISTS idx_discovery_device_syncs_created ON discovery_device_syncs(created_at);
+`);
+db.prepare(
+  "UPDATE discovery_device_syncs SET status = 'failed', error = 'TopoForge restarted during the read', finished_at = ? WHERE status IN ('reading', 'applying', 'refreshing')"
+).run(Date.now());
+
 // a crash or restart during apply leaves 'applying': nothing is running any more
 db.prepare("UPDATE discovery_changesets SET status = 'partial' WHERE status = 'applying'").run();
 
diff --git a/backend/modules/discovery/discovery.routes.js b/backend/modules/discovery/discovery.routes.js
index c63b3a1..b26956f 100644
--- a/backend/modules/discovery/discovery.routes.js
+++ b/backend/modules/discovery/discovery.routes.js
@@ -8,6 +8,7 @@ const { searchNetboxDevices } = require('./netboxLookup');
 const newdev = require('./newdevices.service');
 const applyJobs = require('./applyjobs.service');
 const credrules = require('./credrules.service');
+const devicesync = require('./devicesync.service');
 
 // ------------------------------------------------------------------ admin API (/api/discovery)
 const router = express.Router();
@@ -107,10 +108,17 @@ router.get('/activity', wrap(() => {
     applies: applyJobs.listJobs(5).filter((j) => recent(j.status, j.finishedAt || j.updatedAt)),
     runs: inventory.listRuns(5).filter((r) => recent(r.status, r.finishedAt || r.createdAt)),
     sweeps: newdev.listSweeps(5).filter((s) => recent(s.status, s.finishedAt || s.createdAt)),
+    deviceReads: devicesync.list(10).filter((d) => recent(['reading', 'applying', 'refreshing'].includes(d.status) ? 'running' : d.status, d.finishedAt || d.updatedAt)),
+    siteSyncs: require('../../services/siteSync.service').recentForActivity(),
     at: Date.now()
   };
 }));
 
+// 8.4.0: "Read device now" from the topology
+router.post('/device-reads', wrap((req) => devicesync.start(req.body?.nodeId, { username: req.user?.username, role: req.user?.role, ip: req.ip })));
+router.get('/device-reads', wrap((req) => devicesync.list(req.query.limit)));
+router.get('/device-reads/:id', wrap((req) => devicesync.get(req.params.id)));
+
 router.post('/changesets/:id/apply', wrapAsync((req) =>
   changesets.applyChangeset(req.params.id, { username: req.user?.username, role: req.user?.role, ip: req.ip })
 ));
diff --git a/backend/routes/netbox.routes.js b/backend/routes/netbox.routes.js
index 1e9fa22..455fb4a 100644
--- a/backend/routes/netbox.routes.js
+++ b/backend/routes/netbox.routes.js
@@ -5,6 +5,8 @@ const { requireAuth, requireAdmin } = require('../middleware/auth');
 const { getNetboxConfig, setSetting } = require('../services/settings.service');
 const { netboxRequest, netboxFetchAll, buildTopologyFromNetbox, fetchNetboxDeviceMetadata, clearNetboxMetadataCache, checkDeviceNameInNetbox } = require('../services/netbox.service');
 
+const siteSync = require('../services/siteSync.service');
+
 const router = express.Router();
 
 // All NetBox management endpoints require Admin privileges
@@ -295,9 +297,10 @@ const SYNC_DELETE_GRACE_MS = Number.isFinite(Number(process.env.TOPOFORGE_SYNC_G
 
 // One sync per site at a time (manual + auto sync used to race and could duplicate nodes)
 const siteSyncLocks = new Map();
-function performSiteNetboxSync(siteId) {
+// 8.4.0: meta = { trigger: 'auto' | 'manual' | 'device' | 'read', by, device }; every sync is recorded per site
+function performSiteNetboxSync(siteId, meta = {}) {
   const prev = siteSyncLocks.get(siteId) || Promise.resolve();
-  const run = prev.catch(() => {}).then(() => performSiteNetboxSyncUnlocked(siteId));
+  const run = prev.catch(() => {}).then(() => recordedSiteSync(siteId, meta));
   siteSyncLocks.set(siteId, run);
   run.finally(() => {
     if (siteSyncLocks.get(siteId) === run) siteSyncLocks.delete(siteId);
@@ -305,6 +308,32 @@ function performSiteNetboxSync(siteId) {
   return run;
 }
 
+async function recordedSiteSync(siteId, meta) {
+  const exists = db.prepare('SELECT id FROM sites WHERE id = ?').get(siteId);
+  if (!exists) return performSiteNetboxSyncUnlocked(siteId); // 404, nothing to record
+  const startedAt = Date.now();
+  const info = { trigger: meta.trigger || 'manual', by: meta.by || '', device: meta.device || '' };
+  let before = null;
+  try {
+    siteSync.markRunning(siteId, info);
+    before = siteSync.snapshot(siteId);
+  } catch (_) { /* status is best effort: never blocks a sync */ }
+  try {
+    const result = await performSiteNetboxSyncUnlocked(siteId);
+    try {
+      const summary = before ? siteSync.diff(before, siteId) : {};
+      siteSync.record(siteId, { ok: true, ...info, startedAt, summary });
+      result.syncStatus = siteSync.getStatus(siteId);
+    } catch (_) { /* ignore */ }
+    return result;
+  } catch (err) {
+    try {
+      siteSync.record(siteId, { ok: false, error: err.message, ...info, startedAt });
+    } catch (_) { /* ignore */ }
+    throw err;
+  }
+}
+
 // Reusable helper to synchronize a single TopoForge site with NetBox
 async function performSiteNetboxSyncUnlocked(siteId) {
   const syncStartedAt = Date.now(); // taken BEFORE the NetBox snapshot
@@ -604,7 +633,7 @@ async function performSiteNetboxSyncUnlocked(siteId) {
 // Smart Re-Sync: preserves manual (x, y) coordinates & zones while updating NetBox statuses, metadata, and new devices/cables
 router.post('/sync-site/:siteId', async (req, res) => {
   try {
-    const result = await performSiteNetboxSync(req.params.siteId);
+    const result = await performSiteNetboxSync(req.params.siteId, { trigger: 'manual', by: req.user?.username || '' });
     res.json({ success: true, ...result });
   } catch (err) {
     res.status(err.statusCode || 400).json({ error: err.message });
@@ -631,7 +660,7 @@ async function syncAllNetboxLinkedSites() {
 
     for (const s of linkedSites) {
       try {
-        await performSiteNetboxSync(s.id);
+        await performSiteNetboxSync(s.id, { trigger: 'auto' });
       } catch (_) {
         // Skip individual site error and continue with remaining sites
       }
@@ -655,6 +684,21 @@ function restartNetboxAutoSyncLoop() {
   }, intervalMs);
 }
 
+// POST /api/netbox/sync-node/:nodeId  (8.4.0: "Refresh from NetBox" on a device)
+// Reads the device's site from NetBox again (devices, statuses, cables); the canvas layout is kept.
+router.post('/sync-node/:nodeId', async (req, res) => {
+  try {
+    const node = db.prepare('SELECT * FROM nodes WHERE id = ?').get(req.params.nodeId);
+    if (!node) return res.status(404).json({ error: 'Device not found' });
+    if (!node.netboxDeviceId) return res.status(400).json({ error: `"${node.name}" is not linked to a NetBox device` });
+    const result = await performSiteNetboxSync(node.siteId, { trigger: 'device', by: req.user?.username || '', device: node.name });
+    const now = result.nodes.find((n) => n.id === node.id || Number(n.netboxDeviceId) === Number(node.netboxDeviceId));
+    res.json({ success: true, ...result, node: now || null, gone: !now });
+  } catch (err) {
+    res.status(err.statusCode || 400).json({ error: err.message });
+  }
+});
+
 router.get('/auto-sync-status', (req, res) => {
   const cfg = getNetboxConfig();
   res.json({
diff --git a/backend/routes/topology.routes.js b/backend/routes/topology.routes.js
index 293a53e..9b03313 100644
--- a/backend/routes/topology.routes.js
+++ b/backend/routes/topology.routes.js
@@ -3,6 +3,7 @@ const { db } = require('../db/database');
 const { requireAuth, requireAdmin } = require('../middleware/auth');
 const { syncLinkCableToNetbox, deleteLinkCableFromNetbox, createDeviceInNetbox, checkDeviceNameInNetbox } = require('../services/netbox.service');
 
+const siteSync = require('../services/siteSync.service');
 const router = express.Router();
 
 // Track last topology edit timestamp so Background Auto-Sync pauses during active editing
@@ -29,6 +30,15 @@ router.get('/sites', requireAuth, (req, res) => {
   res.json(db.prepare('SELECT * FROM sites').all());
 });
 
+// 8.4.0: when each site's topology was last updated from NetBox (all users)
+router.get('/sites/sync-status', requireAuth, (req, res) => {
+  const { getNetboxConfig } = require('../services/settings.service');
+  const cfg = getNetboxConfig();
+  const auto = { enabled: cfg.autoSyncEnabled !== false && Boolean(cfg.url && cfg.token), intervalSec: cfg.syncIntervalSec || 10 };
+  if (req.query.siteId) return res.json({ ...siteSync.getStatus(req.query.siteId), auto, at: Date.now() });
+  res.json({ sites: siteSync.listStatus(), auto, at: Date.now() });
+});
+
 router.post('/sites', requireAuth, requireAdmin, (req, res) => {
   const { id, name, createdAt, netboxSiteSlug = '', netboxSiteId = null } = req.body;
   db.prepare('INSERT INTO sites (id, name, createdAt, netboxSiteSlug, netboxSiteId) VALUES (?, ?, ?, ?, ?)').run(
@@ -94,6 +104,7 @@ router.delete('/sites/:id', requireAuth, requireAdmin, (req, res) => {
   });
 
   deleteSiteTx(req.params.id);
+  try { siteSync.forget(req.params.id); } catch (_) { /* ignore */ }
   res.json({ success: true, deletedLinkIds, deletedNodeIds });
 });
 
@@ -331,7 +342,7 @@ router.delete('/nodes/:id', requireAuth, requireAdmin, async (req, res) => {
   if (netboxRouter && typeof netboxRouter.performSiteNetboxSync === 'function') {
     for (const sId of affectedSiteIds) {
       try {
-        const syncRes = await netboxRouter.performSiteNetboxSync(sId);
+        const syncRes = await netboxRouter.performSiteNetboxSync(sId, { trigger: 'manual', by: req.user?.username || '' });
         syncedSites.push(syncRes);
       } catch (_) {}
     }
diff --git a/backend/services/siteSync.service.js b/backend/services/siteSync.service.js
new file mode 100644
index 0000000..a6e286d
--- /dev/null
+++ b/backend/services/siteSync.service.js
@@ -0,0 +1,111 @@
+/**
+ * 8.4.0: when each site's topology was last updated from NetBox, how, and what changed.
+ *
+ * One row per site. Written by every site sync (automatic loop, "Sync" in the top bar, "Refresh from
+ * NetBox" on a device, the refresh after "Read device now"). A failed sync keeps the time of the last
+ * good one, so the page can say "last update failed … · last good update …".
+ */
+const { db } = require('../db/database');
+
+db.exec(`
+  CREATE TABLE IF NOT EXISTS site_sync_status (
+    siteId TEXT PRIMARY KEY,
+    runningSince INTEGER,
+    lastAt INTEGER,          -- last attempt (finished)
+    lastOkAt INTEGER,        -- last attempt that worked
+    ok INTEGER,
+    error TEXT DEFAULT '',
+    trigger TEXT DEFAULT '', -- auto | manual | device | read
+    byUser TEXT DEFAULT '',
+    device TEXT DEFAULT '',  -- device name for device-started syncs
+    durationMs INTEGER,
+    summary TEXT DEFAULT '{}'
+  );
+`);
+
+const SKIP = new Set(['x', 'y', 'updatedAt', 'missingSince']);
+const fingerprint = (row) => JSON.stringify(Object.keys(row).filter((k) => !SKIP.has(k)).sort().map((k) => [k, row[k]]));
+
+/** rows of a site before a sync, to tell what the sync changed */
+function snapshot(siteId) {
+  const nodes = new Map(db.prepare('SELECT * FROM nodes WHERE siteId = ?').all(siteId).map((n) => [n.id, fingerprint(n)]));
+  const links = new Map(db.prepare('SELECT * FROM links WHERE siteId = ?').all(siteId).map((l) => [l.id, fingerprint(l)]));
+  return { nodes, links };
+}
+
+function diff(before, siteId) {
+  const after = snapshot(siteId);
+  const count = (a, b) => {
+    let added = 0, updated = 0, removed = 0;
+    for (const [id, fp] of b) {
+      if (!a.has(id)) added++;
+      else if (a.get(id) !== fp) updated++;
+    }
+    for (const id of a.keys()) if (!b.has(id)) removed++;
+    return { added, updated, removed, total: b.size };
+  };
+  return { nodes: count(before.nodes, after.nodes), links: count(before.links, after.links) };
+}
+
+function markRunning(siteId, { trigger = '', by = '', device = '' } = {}) {
+  db.prepare(
+    `INSERT INTO site_sync_status (siteId, runningSince, trigger, byUser, device) VALUES (?, ?, ?, ?, ?)
+     ON CONFLICT(siteId) DO UPDATE SET runningSince = excluded.runningSince, trigger = excluded.trigger,
+       byUser = excluded.byUser, device = excluded.device`
+  ).run(siteId, Date.now(), trigger, by, device);
+}
+
+function record(siteId, { ok, error = '', trigger = '', by = '', device = '', startedAt, summary = {} }) {
+  const t = Date.now();
+  db.prepare(
+    `INSERT INTO site_sync_status (siteId, runningSince, lastAt, lastOkAt, ok, error, trigger, byUser, device, durationMs, summary)
+     VALUES (@siteId, NULL, @t, @okAt, @ok, @error, @trigger, @by, @device, @dur, @summary)
+     ON CONFLICT(siteId) DO UPDATE SET runningSince = NULL, lastAt = @t, lastOkAt = COALESCE(@okAt, lastOkAt), ok = @ok,
+       error = @error, trigger = @trigger, byUser = @by, device = @device, durationMs = @dur,
+       summary = CASE WHEN @ok = 1 THEN @summary ELSE summary END`
+  ).run({ siteId, t, okAt: ok ? t : null, ok: ok ? 1 : 0, error: String(error || '').slice(0, 500), trigger, by, device, dur: t - (startedAt || t), summary: JSON.stringify(summary) });
+}
+
+const toPublic = (r) => r && {
+  siteId: r.siteId,
+  running: Boolean(r.runningSince),
+  runningSince: r.runningSince || null,
+  lastAt: r.lastAt || null,
+  lastOkAt: r.lastOkAt || null,
+  ok: r.ok === null || r.ok === undefined ? null : Boolean(r.ok),
+  error: r.error || '',
+  trigger: r.trigger || '',
+  by: r.byUser || '',
+  device: r.device || '',
+  durationMs: r.durationMs ?? null,
+  summary: (() => { try { return JSON.parse(r.summary || '{}'); } catch (_) { return {}; } })()
+};
+
+function getStatus(siteId) {
+  return toPublic(db.prepare('SELECT * FROM site_sync_status WHERE siteId = ?').get(String(siteId))) || { siteId: String(siteId), running: false, lastAt: null, lastOkAt: null, ok: null, error: '', summary: {} };
+}
+
+function listStatus() {
+  return db.prepare('SELECT * FROM site_sync_status').all().map(toPublic);
+}
+
+/** manual and device-started syncs of the last 15 minutes, plus failed automatic ones (activity bar);
+ *  the refresh after "Read device now" is shown by the read itself */
+function recentForActivity() {
+  const since = Date.now() - 15 * 60 * 1000;
+  return db
+    .prepare(
+      `SELECT s.*, sites.name AS siteName FROM site_sync_status s LEFT JOIN sites ON sites.id = s.siteId
+       WHERE (s.runningSince IS NOT NULL AND s.trigger NOT IN ('auto', 'read'))
+          OR (s.lastAt >= ? AND (s.trigger NOT IN ('auto', 'read') OR s.ok = 0))`
+    )
+    .all(since)
+    .map((r) => ({ ...toPublic(r), siteName: r.siteName || r.siteId }));
+}
+
+/** a sync for a site that no longer exists must not leave a row behind */
+function forget(siteId) {
+  db.prepare('DELETE FROM site_sync_status WHERE siteId = ?').run(String(siteId));
+}
+
+module.exports = { snapshot, diff, markRunning, record, getStatus, listStatus, recentForActivity, forget };
diff --git a/frontend/src/App.jsx b/frontend/src/App.jsx
index 5e82319..91277bf 100644
--- a/frontend/src/App.jsx
+++ b/frontend/src/App.jsx
@@ -20,7 +20,7 @@ import WebSshModal from './components/modals/WebSshModal';
 import AuditLogModal from './components/modals/AuditLogModal';
 import ZabbixModal from './components/modals/ZabbixModal';
 import DiscoveryModal from './components/modals/DiscoveryModal';
-import ActivityBar from './components/layout/ActivityBar';
+import ActivityBar, { pokeActivity } from './components/layout/ActivityBar';
 import WebSshSettingsModal from './components/modals/WebSshSettingsModal';
 import { exportSiteAsJson, exportSiteAsSvg, exportSiteAsPng } from './utils/exportDiagram';
 import { GRID_SIZE, snapValueToGrid, computeSmartSnap, computeAlignedUpdates } from './utils/alignment';
@@ -995,6 +995,9 @@ export default function App() {
     if (e.button === 1 || isSpacePressed || mode === 'pan') return;
     e.stopPropagation();
     setSelectedLinkId(null);
+    // 8.4.0: the right button opens the device menu; it must not start a drag (the pointer capture
+    // sent the contextmenu event to the canvas, so the menu did not always open)
+    if (e.button === 2) return;
 
     if (mode === 'link' || mode === 'port-channel') {
       const linkType = mode === 'port-channel' ? 'port-channel' : 'standard';
@@ -1290,6 +1293,19 @@ export default function App() {
   const [zabbixModalOpen, setZabbixModalOpen] = useState(false);
   const [discoveryModalOpen, setDiscoveryModalOpen] = useState(false);
   const [discoveryTab, setDiscoveryTab] = useState({ tab: null, key: 0 });
+
+  // 8.4.0: right-click > "Read device now": collector read -> automatic NetBox changes -> topology update
+  const handleReadDevice = useCallback(async (node) => {
+    try {
+      const r = await apiFetch('/discovery/device-reads', { method: 'POST', body: JSON.stringify({ nodeId: node.id }) });
+      const d = await r.json().catch(() => ({}));
+      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
+      showToast(d.already ? `"${node.name}" is already being read (see Activity)` : `Reading "${node.name}"… progress in Activity, bottom right`);
+      pokeActivity();
+    } catch (err) {
+      showToast(`Read device: ${err.message}`);
+    }
+  }, [showToast]);
   const [webSshSettingsOpen, setWebSshSettingsOpen] = useState(false);
   const [webSshAllowed, setWebSshAllowed] = useState(false);
   const [zabbixData, setZabbixData] = useState(null);
@@ -2053,6 +2069,17 @@ export default function App() {
           onOpenWebSsh={webSshAllowed ? handleOpenWebSsh : undefined}
           onQuickUpdateLink={handleQuickUpdateLink}
           showToast={showToast}
+          activeSite={activeSite}
+          netboxSyncing={netboxSyncing}
+          onSyncSite={isAdmin ? async () => {
+            await topology.syncActiveSiteWithNetbox();
+            undoRedo.clearSiteHistory(activeSiteId);
+          } : undefined}
+          onReadDevice={isAdmin ? handleReadDevice : undefined}
+          onRefreshDevice={isAdmin ? async (node) => {
+            await topology.refreshNodeFromNetbox(node);
+            undoRedo.clearSiteHistory(node.siteId);
+          } : undefined}
           pingStatuses={pingStatuses}
           pingSummary={pingSummary}
           pingConfig={pingConfig}
diff --git a/frontend/src/components/canvas/CanvasContextMenu.jsx b/frontend/src/components/canvas/CanvasContextMenu.jsx
index 3b6906d..78e18f2 100644
--- a/frontend/src/components/canvas/CanvasContextMenu.jsx
+++ b/frontend/src/components/canvas/CanvasContextMenu.jsx
@@ -7,7 +7,9 @@ import {
   CopyPlus,
   Pencil,
   Trash2,
-  Eye
+  Eye,
+  Radar,
+  RefreshCw
 } from 'lucide-react';
 import { LINK_COLORS } from '../../constants/topology';
 
@@ -52,6 +54,8 @@ export default function CanvasContextMenu({
   onEditNode,
   onDuplicateNode,
   onOpenWebSsh,
+  onReadDevice,
+  onRefreshDevice,
   onDeleteNode,
   onEditLink,
   onQuickUpdateLink,
@@ -81,7 +85,7 @@ export default function CanvasContextMenu({
   if (!menu) return null;
 
   const menuWidth = menu.type === 'link' ? 256 : 232;
-  const estimatedHeight = menu.type === 'link' ? (isAdmin ? 310 : 120) : isAdmin ? 336 : 225;
+  const estimatedHeight = menu.type === 'link' ? (isAdmin ? 310 : 120) : isAdmin ? 410 : 225;
   const left = Math.min(menu.x, Math.max(12, window.innerWidth - menuWidth - 12));
   const top = Math.min(menu.y, Math.max(12, window.innerHeight - estimatedHeight - 12));
 
@@ -202,6 +206,40 @@ export default function CanvasContextMenu({
           </div>
         )}
 
+        {/* 8.4.0: sync this device now (admins, devices linked to NetBox) */}
+        {isAdmin && !isRemotePeer && node.netboxDeviceId && (onReadDevice || onRefreshDevice) && (
+          <div className="py-1 border-t border-neutral-800" data-testid="node-sync-menu">
+            {onReadDevice && (
+              <button
+                type="button"
+                onClick={() => {
+                  onClose();
+                  onReadDevice(node);
+                }}
+                className="w-full px-3.5 py-1.5 text-left text-violet-200 hover:bg-violet-500/15 flex items-center gap-2.5 transition-colors"
+                title="The collector reads the device now; automatic changes go to NetBox, then the topology is updated"
+              >
+                <Radar className="w-3.5 h-3.5 text-violet-300" />
+                <span>Read device now</span>
+              </button>
+            )}
+            {onRefreshDevice && (
+              <button
+                type="button"
+                onClick={() => {
+                  onClose();
+                  onRefreshDevice(node);
+                }}
+                className="w-full px-3.5 py-1.5 text-left text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5 transition-colors"
+                title="Read this device's data and cables from NetBox again (layout is kept)"
+              >
+                <RefreshCw className="w-3.5 h-3.5 text-emerald-400" />
+                <span>Refresh from NetBox</span>
+              </button>
+            )}
+          </div>
+        )}
+
         {/* Edit / Duplicate / Delete */}
         <div className="py-1 border-t border-neutral-800">
           <button
diff --git a/frontend/src/components/canvas/SiteSyncStatus.jsx b/frontend/src/components/canvas/SiteSyncStatus.jsx
new file mode 100644
index 0000000..d786eea
--- /dev/null
+++ b/frontend/src/components/canvas/SiteSyncStatus.jsx
@@ -0,0 +1,172 @@
+import React, { useCallback, useEffect, useState } from 'react';
+import { RefreshCw, CheckCircle2, AlertTriangle, Clock, ChevronDown, ChevronUp, Loader2 } from 'lucide-react';
+import { apiFetch } from '../../api/client';
+
+// 8.4.0: top of the site's topology: when it was last updated from NetBox, how, and what changed.
+
+const ago = (ts, nowTs) => {
+  if (!ts) return '';
+  const s = Math.max(0, Math.round((nowTs - ts) / 1000));
+  if (s < 45) return 'just now';
+  const m = Math.round(s / 60);
+  if (m < 60) return `${m} min ago`;
+  const h = Math.round(m / 60);
+  if (h < 48) return `${h} h ago`;
+  return `${Math.round(h / 24)} days ago`;
+};
+const when = (ts) => (ts ? new Date(ts).toLocaleString() : '-');
+const how = (st) => {
+  switch (st.trigger) {
+    case 'auto': return 'automatic sync';
+    case 'manual': return st.by ? `Sync by ${st.by}` : 'Sync';
+    case 'device': return `Refresh of ${st.device || 'a device'}${st.by ? ` by ${st.by}` : ''}`;
+    case 'read': return `after reading ${st.device || 'a device'}`;
+    default: return '';
+  }
+};
+
+/** "+2 devices · 1 cable removed" (links are cables / connections in the topology) */
+export function summaryText(sm = {}) {
+  const parts = [];
+  const add = (c, one, many) => {
+    if (!c) return;
+    if (c.added) parts.push(`+${c.added} ${c.added === 1 ? one : many}`);
+    if (c.updated) parts.push(`${c.updated} ${c.updated === 1 ? one : many} updated`);
+    if (c.removed) parts.push(`${c.removed} ${c.removed === 1 ? one : many} removed`);
+  };
+  add(sm.nodes, 'device', 'devices');
+  add(sm.links, 'link', 'links');
+  return parts.length ? parts.join(' · ') : 'no changes';
+}
+
+export default function SiteSyncStatus({ site, isAdmin, syncing, onSyncNow }) {
+  const [st, setSt] = useState(null);
+  const [auto, setAuto] = useState(null);
+  const [open, setOpen] = useState(false);
+  const [nowTs, setNowTs] = useState(Date.now());
+  const linked = Boolean(site && (site.netboxSiteId || site.netboxSiteSlug));
+  const siteId = site?.id;
+
+  const load = useCallback(async () => {
+    if (!siteId) return;
+    try {
+      const r = await apiFetch(`/sites/sync-status?siteId=${encodeURIComponent(siteId)}`);
+      if (!r.ok) return;
+      const d = await r.json();
+      if (d.siteId !== siteId) return;
+      setSt(d);
+      setAuto(d.auto || null);
+      setNowTs(Date.now());
+    } catch (_) {
+      /* offline: keep what we have */
+    }
+  }, [siteId]);
+
+  useEffect(() => {
+    setSt(null);
+    setOpen(false);
+    if (!linked) return undefined;
+    load();
+    const poll = setInterval(load, 20000);
+    const tick = setInterval(() => setNowTs(Date.now()), 15000);
+    const now = () => load();
+    window.addEventListener('topoforge:site-synced', now);
+    window.addEventListener('topoforge:topology-changed', now);
+    return () => {
+      clearInterval(poll);
+      clearInterval(tick);
+      window.removeEventListener('topoforge:site-synced', now);
+      window.removeEventListener('topoforge:topology-changed', now);
+    };
+  }, [linked, load]);
+
+  // while a sync runs, look more often
+  useEffect(() => {
+    if (!st?.running && !syncing) return undefined;
+    const t = setTimeout(load, 1500);
+    return () => clearTimeout(t);
+  }, [st, syncing, load]);
+
+  if (!linked || !st) return null;
+
+  const running = st.running || syncing;
+  const failed = st.ok === false;
+  const never = !st.lastAt && !st.running;
+  // automatic sync on, but nothing good for much longer than its interval
+  const late = !failed && auto?.enabled && st.lastOkAt && nowTs - st.lastOkAt > Math.max(10 * 60 * 1000, (auto.intervalSec || 60) * 5000);
+
+  let tone = 'text-neutral-300 border-neutral-700/80';
+  let Icon = CheckCircle2;
+  let iconCls = 'text-emerald-400';
+  let text;
+  if (running) {
+    Icon = Loader2;
+    iconCls = 'text-cyan-300 animate-spin';
+    text = 'Updating topology from NetBox…';
+  } else if (never) {
+    Icon = Clock;
+    iconCls = 'text-neutral-500';
+    text = 'Topology not updated from NetBox yet';
+  } else if (failed) {
+    Icon = AlertTriangle;
+    iconCls = 'text-red-400';
+    tone = 'text-red-200 border-red-500/50';
+    text = `Last update failed ${ago(st.lastAt, nowTs)}`;
+  } else {
+    if (late) {
+      Icon = AlertTriangle;
+      iconCls = 'text-amber-300';
+      tone = 'text-amber-100 border-amber-500/40';
+    }
+    text = `Topology updated ${ago(st.lastOkAt, nowTs)}`;
+  }
+
+  const sm = st.summary || {};
+  return (
+    <div className="absolute top-[68px] left-4 z-20 max-w-[min(460px,45vw)] text-xs" data-testid="site-sync-status">
+      <div className={`flex items-center gap-1.5 bg-[#252526]/95 backdrop-blur-md border rounded-xl pl-2.5 pr-1 py-1 shadow-xl ${tone}`}>
+        <Icon className={`w-3.5 h-3.5 shrink-0 ${iconCls}`} />
+        <button
+          type="button"
+          onClick={() => setOpen(!open)}
+          className="flex items-center gap-1.5 min-w-0 text-left"
+          title={`Last update: ${when(st.lastAt)}${st.lastOkAt && st.lastOkAt !== st.lastAt ? ` · last good: ${when(st.lastOkAt)}` : ''}`}
+          data-testid="site-sync-text"
+        >
+          <span className="truncate">{text}</span>
+          {!running && !never && !failed && <span className="text-neutral-500 truncate hidden lg:inline">· {how(st)}</span>}
+          {open ? <ChevronUp className="w-3 h-3 text-neutral-500 shrink-0" /> : <ChevronDown className="w-3 h-3 text-neutral-500 shrink-0" />}
+        </button>
+        {isAdmin && onSyncNow && (
+          <button
+            type="button"
+            onClick={onSyncNow}
+            disabled={running}
+            className="ml-1 flex items-center gap-1 px-2 py-0.5 rounded-lg text-emerald-300 hover:text-white hover:bg-emerald-500/15 disabled:opacity-50 shrink-0"
+            title="Sync this site from NetBox now (layout is kept)"
+            data-testid="site-sync-now"
+          >
+            <RefreshCw className={`w-3 h-3 ${running ? 'animate-spin' : ''}`} />
+            <span>Sync now</span>
+          </button>
+        )}
+      </div>
+      {open && (
+        <div className="mt-1.5 bg-[#252526]/97 backdrop-blur-md border border-neutral-700/80 rounded-xl px-3 py-2 shadow-xl text-neutral-300 space-y-1" data-testid="site-sync-detail">
+          {failed && <div className="text-red-300 break-words">{st.error || 'Unknown error'}</div>}
+          <div className="flex justify-between gap-3"><span className="text-neutral-500">Last update</span><span>{when(st.lastAt)}{st.lastAt ? ` · ${failed ? 'failed' : 'OK'}` : ''}</span></div>
+          {st.lastOkAt && <div className="flex justify-between gap-3"><span className="text-neutral-500">Last good update</span><span>{when(st.lastOkAt)}</span></div>}
+          {st.trigger && <div className="flex justify-between gap-3"><span className="text-neutral-500">By</span><span>{how(st)}</span></div>}
+          {st.lastOkAt && <div className="flex justify-between gap-3"><span className="text-neutral-500">Changed</span><span className="text-right">{summaryText(sm)}</span></div>}
+          {sm.nodes && <div className="flex justify-between gap-3"><span className="text-neutral-500">On the canvas</span><span>{sm.nodes.total} devices · {sm.links?.total ?? 0} links</span></div>}
+          {st.durationMs !== null && st.durationMs !== undefined && <div className="flex justify-between gap-3"><span className="text-neutral-500">Took</span><span>{(st.durationMs / 1000).toFixed(1)} s</span></div>}
+          <div className="flex justify-between gap-3">
+            <span className="text-neutral-500">Automatic sync</span>
+            <span>{auto?.enabled ? `on, every ${auto.intervalSec} s` : 'off'}</span>
+          </div>
+          {late && <div className="text-amber-300">Automatic sync is on but this site has not been updated for a while: check the NetBox connection.</div>}
+        </div>
+      )}
+    </div>
+  );
+}
diff --git a/frontend/src/components/canvas/TopologyCanvas.jsx b/frontend/src/components/canvas/TopologyCanvas.jsx
index 7ee5a89..d11a5f9 100644
--- a/frontend/src/components/canvas/TopologyCanvas.jsx
+++ b/frontend/src/components/canvas/TopologyCanvas.jsx
@@ -7,6 +7,7 @@ import AnnotationsLayer from './AnnotationsLayer';
 import FloatingCanvasControls from './FloatingCanvasControls';
 import CanvasContextMenu from './CanvasContextMenu';
 import PingBandwidthWidget from './PingBandwidthWidget';
+import SiteSyncStatus from './SiteSyncStatus';
 
 export default function TopologyCanvas({
   canvasWrapperRef,
@@ -89,7 +90,12 @@ export default function TopologyCanvas({
   onRunPingNow,
   onUpdatePingConfig,
   zabbixStatuses = {},
-  onClearSelections
+  onClearSelections,
+  activeSite = null,
+  netboxSyncing = false,
+  onSyncSite,
+  onReadDevice,
+  onRefreshDevice
 }) {
   const [contextMenu, setContextMenu] = useState(null);
   const totalSelectedCount = selectedNodeIds.length + selectedZoneIds.length + selectedAnnotationIds.length;
@@ -266,6 +272,10 @@ export default function TopologyCanvas({
               );
             })()}
         </div>
+        {/* 8.4.0: last topology update of this site (inside the canvas, under the sidebar's right edge) */}
+        <div onPointerDown={(e) => e.stopPropagation()}>
+          <SiteSyncStatus site={activeSite} isAdmin={isAdmin} syncing={netboxSyncing} onSyncNow={onSyncSite} />
+        </div>
       </main>
 
       {/* Multi-Selection Alignment & Action Bar */}
@@ -445,6 +455,8 @@ export default function TopologyCanvas({
         onEditNode={onNodeDoubleClick}
         onDuplicateNode={onDuplicateNode}
         onOpenWebSsh={onOpenWebSsh}
+        onReadDevice={onReadDevice}
+        onRefreshDevice={onRefreshDevice}
         onDeleteNode={onDeleteNode}
         onEditLink={onEditLink}
         onQuickUpdateLink={onQuickUpdateLink}
diff --git a/frontend/src/components/layout/ActivityBar.jsx b/frontend/src/components/layout/ActivityBar.jsx
index c9ea2b3..32a6e83 100644
--- a/frontend/src/components/layout/ActivityBar.jsx
+++ b/frontend/src/components/layout/ActivityBar.jsx
@@ -1,9 +1,11 @@
 import React, { useEffect, useMemo, useRef, useState } from 'react';
-import { Activity, Loader2, CheckCircle2, AlertTriangle, X, ChevronDown, ChevronUp, Upload, ClipboardList, Radar } from 'lucide-react';
+import { Activity, Loader2, CheckCircle2, AlertTriangle, X, ChevronDown, ChevronUp, Upload, ClipboardList, Radar, ScanLine, RefreshCw } from 'lucide-react';
 import { apiFetch } from '../../api/client';
+import { summaryText } from '../canvas/SiteSyncStatus';
 
 // 8.1.0: what is running in Device Discovery (inventory runs, applies to NetBox, subnet sweeps),
 // shown at the bottom of the page whatever window is open. Finished items stay 15 minutes.
+// 8.4.0: also "Read device now" and site syncs from NetBox (manual ones, and automatic ones that failed).
 
 const ACTIVE = new Set(['running', 'queued']);
 const fmtAgo = (ts) => {
@@ -60,9 +62,56 @@ function toItems(a) {
       at: s.finishedAt || s.createdAt
     });
   }
+  for (const d of a.deviceReads || []) {
+    const active = ['reading', 'applying', 'refreshing'].includes(d.status);
+    const parts = [];
+    if (d.applied) parts.push(`${d.applied} written to NetBox`);
+    if (d.failed) parts.push(`${d.failed} failed`);
+    if (d.toReview) parts.push(`${d.toReview} to review in Changes`);
+    if (!parts.length && d.status === 'done' && !d.warn) parts.push('NetBox already matches');
+    items.push({
+      id: `read:${d.id}`,
+      tab: d.toReview || d.failed ? 'changes' : 'inventory',
+      icon: ScanLine,
+      active,
+      ok: d.status === 'done' && !d.warn && !d.failed,
+      title: `Read device · ${d.nodeName}`,
+      detail: active ? d.message : d.status === 'failed' ? d.error : [parts.join(' · '), d.warn].filter(Boolean).join(' · '),
+      warn: d.status === 'failed' || Boolean(d.warn) || d.failed > 0,
+      pct: null,
+      at: d.finishedAt || d.updatedAt
+    });
+  }
+  for (const s of a.siteSyncs || []) {
+    items.push({
+      id: `site:${s.siteId}:${s.lastAt || s.runningSince}`,
+      tab: null,
+      icon: RefreshCw,
+      active: s.running,
+      ok: s.ok === true,
+      title: `Topology · ${s.siteName}`,
+      detail: s.running ? 'Updating from NetBox…' : s.ok ? summaryText(s.summary) : s.error || 'failed',
+      warn: s.ok === false,
+      pct: null,
+      at: s.running ? s.runningSince : s.lastAt
+    });
+  }
   return items.sort((x, y) => Number(y.active) - Number(x.active) || (y.at || 0) - (x.at || 0));
 }
 
+/** device reads and site syncs that just finished: the canvas should show their result now */
+function finishedNow(prev, next) {
+  if (!prev) return false;
+  const wasActive = new Set([
+    ...(prev.deviceReads || []).filter((d) => ['reading', 'applying', 'refreshing'].includes(d.status)).map((d) => `r:${d.id}`),
+    ...(prev.siteSyncs || []).filter((s) => s.running).map((s) => `s:${s.siteId}`)
+  ]);
+  if (!wasActive.size) return false;
+  return (next.deviceReads || []).some((d) => wasActive.has(`r:${d.id}`) && !['reading', 'applying', 'refreshing'].includes(d.status))
+    || (next.siteSyncs || []).some((s) => wasActive.has(`s:${s.siteId}`) && !s.running)
+    || [...wasActive].some((k) => k.startsWith('s:') && !(next.siteSyncs || []).some((s) => `s:${s.siteId}` === k));
+}
+
 /** call after starting a run, an apply or a sweep */
 export const pokeActivity = () => window.dispatchEvent(new Event('topoforge:activity'));
 
@@ -90,6 +139,7 @@ export default function ActivityBar({ onOpen }) {
         const r = await apiFetch('/discovery/activity');
         if (r.ok && alive) {
           const d = await r.json();
+          if (finishedNow(latest.current, d)) window.dispatchEvent(new Event('topoforge:topology-changed'));
           latest.current = d;
           setData(d);
         }
@@ -141,7 +191,7 @@ export default function ActivityBar({ onOpen }) {
             return (
               <div key={i.id} className="flex items-start gap-2 px-3 py-2 border-b border-neutral-800/60 last:border-0 hover:bg-neutral-800/40" data-testid="activity-item">
                 <Icon className="w-3.5 h-3.5 mt-0.5 text-neutral-400 shrink-0" />
-                <button type="button" className="flex-1 min-w-0 text-left" onClick={() => onOpen?.(i.tab)} title="Open in Device Discovery">
+                <button type="button" className="flex-1 min-w-0 text-left" onClick={() => i.tab && onOpen?.(i.tab)} title={i.tab ? 'Open in Device Discovery' : i.detail}>
                   <div className="flex items-center gap-1.5">
                     <span className="text-neutral-100 truncate">{i.title}</span>
                     {i.active ? <Loader2 className="w-3 h-3 animate-spin text-violet-300 shrink-0" />
diff --git a/frontend/src/hooks/useTopology.js b/frontend/src/hooks/useTopology.js
index ab4a638..2485a59 100644
--- a/frontend/src/hooks/useTopology.js
+++ b/frontend/src/hooks/useTopology.js
@@ -230,11 +230,15 @@ export function useTopology({ currentUser, isAdmin, showToast }) {
       }
     };
     window.addEventListener('netbox-config-updated', onConfigUpdated);
+    // 8.4.0: a device read or a sync finished elsewhere: show it now, also when auto sync is off
+    const onTopologyChanged = () => runPoll();
+    window.addEventListener('topoforge:topology-changed', onTopologyChanged);
 
     return () => {
       cancelled = true;
       stopPoll();
       window.removeEventListener('netbox-config-updated', onConfigUpdated);
+      window.removeEventListener('topoforge:topology-changed', onTopologyChanged);
     };
   }, [currentUser]);
 
@@ -945,9 +949,38 @@ export function useTopology({ currentUser, isAdmin, showToast }) {
       showToast?.(`Sync error: ${err.message}`);
     } finally {
       setNetboxSyncing(false);
+      window.dispatchEvent(new Event('topoforge:site-synced'));
     }
   }, [isAdmin, activeSite, showToast]);
 
+  // 8.4.0: right-click > "Refresh from NetBox": reads the device's site from NetBox again (layout kept)
+  const refreshNodeFromNetbox = useCallback(async (node) => {
+    if (!isAdmin || !node) return;
+    try {
+      const resp = await apiFetch(`/netbox/sync-node/${node.id}`, { method: 'POST' });
+      const data = await resp.json();
+      if (!resp.ok) throw new Error(data.error || 'Refresh failed');
+      setNodes((prev) => [...prev.filter((n) => n.siteId !== node.siteId), ...data.nodes]);
+      setLinks((prev) => [...prev.filter((l) => l.siteId !== node.siteId), ...data.links]);
+      setLocalNodePositions((prev) => {
+        const updated = { ...prev };
+        data.nodes.forEach((n) => {
+          if (!updated[n.id]) updated[n.id] = { x: n.x, y: n.y };
+        });
+        return updated;
+      });
+      const sm = data.syncStatus?.summary || {};
+      const changed = (sm.nodes?.added || 0) + (sm.nodes?.updated || 0) + (sm.nodes?.removed || 0) + (sm.links?.added || 0) + (sm.links?.updated || 0) + (sm.links?.removed || 0);
+      showToast?.(data.gone
+        ? `"${node.name}" is no longer in this NetBox site (it stays until it has been missing for a while)`
+        : `Refreshed "${node.name}" from NetBox${changed ? '' : ': no changes'}`);
+    } catch (err) {
+      showToast?.(`Refresh error: ${err.message}`);
+    } finally {
+      window.dispatchEvent(new Event('topoforge:site-synced'));
+    }
+  }, [isAdmin, showToast]);
+
   return {
     sites,
     nodes,
@@ -996,6 +1029,7 @@ export function useTopology({ currentUser, isAdmin, showToast }) {
     deleteAnnotations,
     importSiteFromJson,
     applyNetboxImportedSite,
-    syncActiveSiteWithNetbox
+    syncActiveSiteWithNetbox,
+    refreshNodeFromNetbox
   };
 }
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
for f in backend/modules/discovery/*.js backend/routes/*.js backend/services/*.js; do node --check "$f"; done
echo "    OK"
echo "==> Self-tests"
node backend/modules/discovery/ip.reassign.test.js | tail -1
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
- Topology: the last update of each site from NetBox (when, how, what changed, errors) at the top of
  the canvas, with \"Sync now\" for admins.
- Right-click on a device: \"Read device now\" (collector read, automatic changes to NetBox, topology
  update) and \"Refresh from NetBox\".
- Activity bar: device reads, manual site syncs and failed automatic syncs.

### Fixed
- Right-clicking a device did not always open its menu (it started a drag).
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

 1) Deploy frontend and restart the backend (the collector is unchanged)
      sudo cp -r frontend/dist/. /var/www/topoforge/
      sudo systemctl restart topoforge
    The time shows after the first sync of each site (automatic sync starts a few seconds after the
    restart; or press "Sync now").

 2) Right-click a device (as admin):
      Read device now      -> progress in Activity (bottom right); needs a Device Discovery target
      Refresh from NetBox  -> its data and cables from NetBox again
    Automatic changes are only written when "Allow writing to NetBox" is on and no change set is open.

 3) Commit and push
      git add -A
      git status --short | grep -Ei "\.db$|\.db-|\.sqlite|\.env$|patch-backup|dist/|wheels/|\.venv/" || echo clean
      git commit -m "Stage 5: last topology update per site, read/refresh device from the topology (8.4.0)"
      git tag -a v8.4.0 -m "TopoForge 8.4.0"
      git pull --rebase origin main && git push origin main --follow-tags

Rollback: copy the 9 files back from the backup folder, delete backend/services/siteSync.service.js,
backend/modules/discovery/devicesync.service.js and frontend/src/components/canvas/SiteSyncStatus.jsx,
rebuild, restart topoforge. The two new tables (site_sync_status, discovery_device_syncs) can stay.
MSG
