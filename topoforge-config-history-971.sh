#!/usr/bin/env bash
# TopoForge 9.7.1 - Config history of deleted devices
#
#  Deleting a Discovery target no longer deletes its configuration versions:
#   - they stay in Device Discovery > Configs > "Deleted devices": view, compare and download, no backups
#   - "gone in N days": a deleted device's versions are deleted 'Keep config versions' days after its last
#     backup (no minimum for deleted devices); every version also shows "Kept until" (live devices: the
#     newest N say "kept")
#   - a new target with the same name (case and spaces ignored) continues the history (audit log)
#   - "Delete history" (admin, with confirmation) ends it at once (audit log)
#   - saving the retention settings applies them at once
#
# Requires: topoforge-config-archive-970.sh (9.7.0) applied.
# Usage:    cd ~/topoforge-app && bash topoforge-config-history-971.sh
set -euo pipefail
cd "${1:-$(pwd)}"
NEW_VERSION="9.7.1"
TAG=971

[[ -f backend/server.js && -d frontend/src ]] || { echo "ERROR: run from topoforge-app root." >&2; exit 1; }
if grep -q 'reattachByName' backend/modules/configs/configs.service.js 2>/dev/null; then echo "Already applied (9.7.1)."; exit 0; fi
[[ -f backend/modules/configs/configs.service.js ]] || { echo "ERROR: apply topoforge-config-archive-970.sh (9.7.0) first." >&2; exit 1; }

BACKUP_DIR=".patch-backup-971-$(date +%Y%m%d-%H%M%S)"
FILES=(backend/modules/configs/configs.routes.js backend/modules/configs/configs.service.js
       backend/modules/discovery/discovery.db.js backend/modules/discovery/discovery.routes.js
       backend/modules/discovery/discovery.service.js frontend/src/components/modals/ConfigsTab.jsx
       tests/e2e/e2e970.js)
EXEC_FILES=()
TESTS=(backend/modules/configs/configs.calc.test.js)
PATCH_FILE="$(mktemp)"
trap 'rm -f -- "$PATCH_FILE"' EXIT
cat > "$PATCH_FILE" <<'PATCH_EOF'
diff --git a/backend/modules/configs/configs.routes.js b/backend/modules/configs/configs.routes.js
index 22afd30..f0e8864 100644
--- a/backend/modules/configs/configs.routes.js
+++ b/backend/modules/configs/configs.routes.js
@@ -26,7 +26,7 @@ const wrap = (fn) => (req, res) => {
 router.get('/node/:nodeId/summary', requireAuth, wrap((req) => svc.nodeSummary(req.params.nodeId)));
 
 router.use(requireAuth, requireAdmin);
-router.get('/targets', wrap((req) => ({ targets: svc.listTargets(req.query.siteId || null) })));
+router.get('/targets', wrap((req) => ({ targets: svc.listTargets(req.query.siteId || null), deleted: svc.listDeleted(req.query.siteId || null) })));
 router.get('/targets/:id/snapshots', wrap((req) => svc.listSnapshots(req.params.id)));
 router.get('/snapshots/:id', wrap((req) => svc.getSnapshot(req.params.id)));
 router.get('/diff', wrap((req) => svc.diff(String(req.query.a || ''), req.query.b ? String(req.query.b) : null)));
@@ -37,6 +37,17 @@ router.post('/backup', wrap((req) => {
   return svc.enqueueMany({ targetIds: b.targetIds, siteId: b.siteId }, req.user?.username);
 }));
 
+// 9.7.1: end the kept history of a deleted device (audit log)
+router.delete('/deleted/:id', wrap((req) => {
+  const r = svc.deleteHistory(req.params.id);
+  recordAuditLog({
+    username: req.user?.username || '', userRole: req.user?.role || '', ipAddress: req.headers['x-real-ip'] || req.ip || '',
+    category: 'discovery', action: 'CONFIG_HISTORY_DELETED', targetName: r.name,
+    details: `Deleted the configuration history of the deleted device ${r.name}${r.mgmtIp ? ` (${r.mgmtIp})` : ''}: ${r.versions} version(s)`
+  });
+  return r;
+}));
+
 router.get('/snapshots/:id/download', (req, res) => {
   try {
     const f = svc.rawSnapshot(req.params.id);
diff --git a/backend/modules/configs/configs.service.js b/backend/modules/configs/configs.service.js
index d4e5ab3..433dbeb 100644
--- a/backend/modules/configs/configs.service.js
+++ b/backend/modules/configs/configs.service.js
@@ -9,6 +9,8 @@
  *   alerts   = config_changed:<target> (info) when a device's configuration changed;
  *              config_failed:<target> (warning) when a scheduled backup failed, resolved by the next good one
  *   keep     = Automation: versions newer than configKeepDays, and always the newest configKeepMin of each device
+ *   deleted  = 9.7.1: a deleted target's versions stay (Configs > Deleted devices) until configKeepDays after they were
+ *              last seen (no minimum); a new target with the same name takes the history over; "Delete history" ends it
  */
 const crypto = require('crypto');
 const { db } = require('../discovery/discovery.db');
@@ -16,6 +18,7 @@ const svc = require('../discovery/discovery.service');
 const alerts = require('../discovery/alerts.service');
 const { getAutomation } = require('../discovery/automation.settings');
 const { encrypt, decrypt } = require('../../services/crypto.service');
+const { recordAuditLog } = require('../../services/auditLog.service');
 const calc = require('./configs.calc');
 
 const { DiscoveryError } = svc;
@@ -257,11 +260,95 @@ function listTargets(siteId = null) {
   }));
 }
 
+/** a device's name and state: a live target, or a deleted device whose versions are still kept */
+function deviceOf(targetId) {
+  const live = db.prepare('SELECT id, name, mgmt_ip, site_id FROM discovery_targets WHERE id = ?').get(String(targetId));
+  if (live) return { id: live.id, name: live.name, mgmtIp: live.mgmt_ip, siteId: live.site_id, deleted: false, deletedAt: null };
+  const gone = db.prepare('SELECT * FROM config_devices WHERE target_id = ?').get(String(targetId));
+  if (gone) return { id: gone.target_id, name: gone.name, mgmtIp: gone.mgmt_ip, siteId: gone.site_id, deleted: true, deletedAt: gone.deleted_at };
+  return null;
+}
+
+/**
+ * when each version goes: null = kept (one of the newest configKeepMin of a live device);
+ * a deleted device keeps no minimum, so all of it is gone at purgeAt
+ */
+function expiry(rows, deleted) {
+  const { configKeepDays, configKeepMin } = getAutomation();
+  const keep = configKeepDays * DAY;
+  const at = new Map();
+  rows.forEach((s, i) => at.set(s.id, !deleted && i < configKeepMin ? null : s.last_seen_at + keep));
+  const purgeAt = deleted && rows.length ? Math.max(...rows.map((s) => s.last_seen_at)) + keep : null;
+  return { at, purgeAt, keepDays: configKeepDays, keepMin: configKeepMin };
+}
+
 function listSnapshots(targetId) {
-  const target = db.prepare('SELECT id, name, mgmt_ip FROM discovery_targets WHERE id = ?').get(String(targetId));
-  if (!target) throw new DiscoveryError('Target not found', 404);
-  const rows = db.prepare('SELECT * FROM config_snapshots WHERE target_id = ? ORDER BY collected_at DESC, rowid DESC').all(target.id);
-  return { targetId: target.id, name: target.name, mgmtIp: target.mgmt_ip, snapshots: rows.map(snapToPublic) };
+  const dev = deviceOf(targetId);
+  if (!dev) throw new DiscoveryError('Device not found', 404);
+  const rows = db.prepare('SELECT * FROM config_snapshots WHERE target_id = ? ORDER BY collected_at DESC, rowid DESC').all(dev.id);
+  const ex = expiry(rows, dev.deleted);
+  return {
+    targetId: dev.id, name: dev.name, mgmtIp: dev.mgmtIp, deleted: dev.deleted, deletedAt: dev.deletedAt,
+    purgeAt: ex.purgeAt, keepDays: ex.keepDays, keepMin: ex.keepMin,
+    snapshots: rows.map((s) => ({ ...snapToPublic(s), expiresAt: ex.at.get(s.id) }))
+  };
+}
+
+/** devices deleted from Discovery whose versions are still kept (one site, or all) */
+function listDeleted(siteId = null) {
+  const rows = db.prepare(
+    `SELECT d.*, s.name AS site_name FROM config_devices d LEFT JOIN sites s ON s.id = d.site_id
+     ${siteId ? 'WHERE d.site_id = ?' : ''} ORDER BY d.name COLLATE NOCASE`
+  ).all(...(siteId ? [String(siteId)] : []));
+  return rows.map((d) => {
+    const snaps = db.prepare('SELECT id, last_seen_at, collected_at FROM config_snapshots WHERE target_id = ? ORDER BY collected_at DESC, rowid DESC').all(d.target_id);
+    const ex = expiry(snaps, true);
+    return {
+      targetId: d.target_id, name: d.name, mgmtIp: d.mgmt_ip, siteId: d.site_id, siteName: d.site_name || null,
+      deleted: true, deletedAt: d.deleted_at, versions: snaps.length, latestAt: snaps[0]?.collected_at || null, purgeAt: ex.purgeAt
+    };
+  });
+}
+
+/** 9.7.1: a deleted device's history continues under a target with the same name (case and spaces ignored) */
+function reattachByName(targetId) {
+  const target = db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(String(targetId));
+  if (!target) return 0;
+  const key = String(target.name || '').trim().toLowerCase();
+  if (!key) return 0;
+  const olds = db.prepare('SELECT * FROM config_devices WHERE lower(trim(name)) = ? AND target_id != ?').all(key, target.id);
+  if (!olds.length) return 0;
+  let moved = 0;
+  db.transaction(() => {
+    for (const o of olds) {
+      moved += db.prepare('UPDATE config_snapshots SET target_id = ? WHERE target_id = ?').run(target.id, o.target_id).changes;
+      const has = db.prepare('SELECT 1 FROM config_state WHERE target_id = ?').get(target.id);
+      if (has) db.prepare('DELETE FROM config_state WHERE target_id = ?').run(o.target_id);
+      else db.prepare('UPDATE config_state SET target_id = ? WHERE target_id = ?').run(target.id, o.target_id);
+      db.prepare('DELETE FROM config_devices WHERE target_id = ?').run(o.target_id);
+    }
+  })();
+  if (moved) {
+    recordAuditLog({
+      username: 'system', userRole: '', ipAddress: '', category: 'discovery', action: 'CONFIG_HISTORY_CONTINUED', targetName: target.name,
+      details: `${moved} configuration version(s) of the deleted device "${olds[0].name}" continue under the new target ${target.name} (${target.mgmt_ip})`
+    });
+  }
+  return moved;
+}
+
+/** 9.7.1: "Delete history" of a deleted device (admin); a live device's versions cannot be deleted this way */
+function deleteHistory(targetId) {
+  const dev = deviceOf(targetId);
+  if (!dev) throw new DiscoveryError('Device not found', 404);
+  if (!dev.deleted) throw new DiscoveryError(`${dev.name} is still a Discovery target: delete the target first`, 409);
+  let versions = 0;
+  db.transaction(() => {
+    versions = db.prepare('DELETE FROM config_snapshots WHERE target_id = ?').run(dev.id).changes;
+    db.prepare('DELETE FROM config_state WHERE target_id = ?').run(dev.id);
+    db.prepare('DELETE FROM config_devices WHERE target_id = ?').run(dev.id);
+  })();
+  return { name: dev.name, mgmtIp: dev.mgmtIp, versions };
 }
 
 /** one version with its secrets hidden */
@@ -274,7 +361,7 @@ function getSnapshot(id) {
 /** the device's own text (admin download) */
 function rawSnapshot(id) {
   const s = getSnapshotRow(id);
-  const t = db.prepare('SELECT name FROM discovery_targets WHERE id = ?').get(s.target_id);
+  const t = deviceOf(s.target_id);
   const ext = s.format === 'fortios' ? 'conf' : 'txt';
   const stamp = new Date(s.collected_at).toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
   const safe = String(t?.name || 'device').replace(/[^\w.-]+/g, '_');
@@ -304,10 +391,21 @@ function prune(targetId = null) {
   const targets = targetId ? [targetId] : db.prepare('SELECT DISTINCT target_id FROM config_snapshots').all().map((r) => r.target_id);
   let removed = 0;
   for (const id of targets) {
-    removed += db.prepare(
-      `DELETE FROM config_snapshots WHERE target_id = ? AND last_seen_at < ? AND id NOT IN (
-         SELECT id FROM config_snapshots WHERE target_id = ? ORDER BY collected_at DESC, rowid DESC LIMIT ?)`
-    ).run(id, before, id, Math.max(1, configKeepMin)).changes;
+    const live = db.prepare('SELECT 1 FROM discovery_targets WHERE id = ?').get(id);
+    if (live) {
+      removed += db.prepare(
+        `DELETE FROM config_snapshots WHERE target_id = ? AND last_seen_at < ? AND id NOT IN (
+           SELECT id FROM config_snapshots WHERE target_id = ? ORDER BY collected_at DESC, rowid DESC LIMIT ?)`
+      ).run(id, before, id, Math.max(1, configKeepMin)).changes;
+    } else {
+      // 9.7.1: a deleted device keeps no minimum: everything goes configKeepDays after it was last seen
+      removed += db.prepare('DELETE FROM config_snapshots WHERE target_id = ? AND last_seen_at < ?').run(id, before).changes;
+    }
+  }
+  // deleted devices with nothing left
+  for (const d of db.prepare('SELECT target_id FROM config_devices WHERE target_id NOT IN (SELECT DISTINCT target_id FROM config_snapshots)').all()) {
+    db.prepare('DELETE FROM config_devices WHERE target_id = ?').run(d.target_id);
+    db.prepare('DELETE FROM config_state WHERE target_id = ?').run(d.target_id);
   }
   // old finished jobs
   db.prepare("DELETE FROM config_jobs WHERE status IN ('done', 'failed', 'cancelled') AND created_at < ?").run(now() - 30 * DAY);
@@ -360,5 +458,6 @@ function start() {
 
 module.exports = {
   enqueue, enqueueMany, getJob, isConfigJob, lease, complete, store,
-  listTargets, listSnapshots, getSnapshot, rawSnapshot, diff, prune, nodeSummary, backupNode, start
+  listTargets, listSnapshots, getSnapshot, rawSnapshot, diff, prune, nodeSummary, backupNode, start,
+  listDeleted, reattachByName, deleteHistory
 };
diff --git a/backend/modules/discovery/discovery.db.js b/backend/modules/discovery/discovery.db.js
index fac469c..718c9ca 100644
--- a/backend/modules/discovery/discovery.db.js
+++ b/backend/modules/discovery/discovery.db.js
@@ -351,6 +351,16 @@ db.exec(`
   );
 `);
 try { db.exec('ALTER TABLE discovery_schedules ADD COLUMN backup_configs INTEGER NOT NULL DEFAULT 0'); } catch (_) { /* exists */ }
+// 9.7.1: devices deleted from Discovery whose configuration versions are still kept
+db.exec(`
+  CREATE TABLE IF NOT EXISTS config_devices (
+    target_id TEXT PRIMARY KEY,         -- the deleted target's id (config_snapshots.target_id)
+    name TEXT NOT NULL,
+    mgmt_ip TEXT DEFAULT '',
+    site_id TEXT,
+    deleted_at INTEGER NOT NULL
+  );
+`);
 db.prepare("UPDATE config_jobs SET status = 'queued', lease_owner = '', lease_until = NULL WHERE status = 'running'").run();
 
 db.prepare(
diff --git a/backend/modules/discovery/discovery.routes.js b/backend/modules/discovery/discovery.routes.js
index 2858196..93a2c0c 100644
--- a/backend/modules/discovery/discovery.routes.js
+++ b/backend/modules/discovery/discovery.routes.js
@@ -131,6 +131,10 @@ router.get('/automation', wrap(() => automation.getAutomation()));
 router.put('/automation', wrap((req) => {
   const out = automation.updateAutomation(req.body || {});
   alerts.checkStale();
+  // 9.7.1: new config retention applies at once
+  if (req.body?.configKeepDays !== undefined || req.body?.configKeepMin !== undefined) {
+    try { require('../configs/configs.service').prune(); } catch (err) { console.error('[Configs] retention:', err.message); }
+  }
   return out;
 }));
 router.get('/alerts', wrap((req) => alerts.list({ status: req.query.status || 'active', limit: req.query.limit })));
diff --git a/backend/modules/discovery/discovery.service.js b/backend/modules/discovery/discovery.service.js
index f8c502b..5d4601b 100644
--- a/backend/modules/discovery/discovery.service.js
+++ b/backend/modules/discovery/discovery.service.js
@@ -242,6 +242,12 @@ function saveTarget(input, id = null) {
     if (String(err.message).includes('UNIQUE')) throw new DiscoveryError(`Another target already uses ${mgmtIp}`, 409);
     throw err;
   }
+  // 9.7.1: a device deleted earlier with the same name: its configuration history continues here
+  try {
+    require('../configs/configs.service').reattachByName(id);
+  } catch (err) {
+    console.error('[Discovery] config history:', err.message);
+  }
   return targetToPublic(db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(id));
 }
 
@@ -252,10 +258,17 @@ function deleteTarget(id) {
   db.transaction(() => {
     db.prepare("UPDATE discovery_jobs SET status = 'cancelled', finished_at = ? WHERE target_id = ? AND status IN ('queued', 'running')").run(now(), id);
     db.prepare('DELETE FROM discovery_results WHERE target_id = ?').run(id);
-    // Phase 13: its configuration backups go with it
+    // Phase 13 / 9.7.1: its configuration versions stay (Configs > Deleted devices) until retention removes them;
+    // a new target with the same name continues the history
     db.prepare("UPDATE config_jobs SET status = 'cancelled', finished_at = ? WHERE target_id = ? AND status IN ('queued', 'running')").run(now(), id);
-    db.prepare('DELETE FROM config_snapshots WHERE target_id = ?').run(id);
-    db.prepare('DELETE FROM config_state WHERE target_id = ?').run(id);
+    if (db.prepare('SELECT 1 FROM config_snapshots WHERE target_id = ? LIMIT 1').get(id)) {
+      db.prepare(
+        `INSERT INTO config_devices (target_id, name, mgmt_ip, site_id, deleted_at) VALUES (?, ?, ?, ?, ?)
+         ON CONFLICT(target_id) DO UPDATE SET name = excluded.name, mgmt_ip = excluded.mgmt_ip, site_id = excluded.site_id, deleted_at = excluded.deleted_at`
+      ).run(id, row.name, row.mgmt_ip, row.site_id, now());
+    } else {
+      db.prepare('DELETE FROM config_state WHERE target_id = ?').run(id);
+    }
     db.prepare('DELETE FROM discovery_targets WHERE id = ?').run(id);
   })();
   notifyFinished(open);
diff --git a/frontend/src/components/modals/ConfigsTab.jsx b/frontend/src/components/modals/ConfigsTab.jsx
index 8b5f6d9..c61444e 100644
--- a/frontend/src/components/modals/ConfigsTab.jsx
+++ b/frontend/src/components/modals/ConfigsTab.jsx
@@ -1,5 +1,5 @@
 import React, { useCallback, useEffect, useMemo, useState } from 'react';
-import { FileCode2, Loader2, Download, Search, CheckCircle2, AlertTriangle, Play, Columns2, Rows3, Eye, GitCompareArrows, Lock } from 'lucide-react';
+import { FileCode2, Loader2, Download, Search, CheckCircle2, AlertTriangle, Play, Columns2, Rows3, Eye, GitCompareArrows, Lock, Trash2, Archive, ChevronDown, ChevronRight, Hourglass } from 'lucide-react';
 import { apiFetch } from '../../api/client';
 
 // Phase 13 (9.7.0): configuration archive - versions per device, diff, download
@@ -28,6 +28,15 @@ const timeAgo = (ts) => {
 const when = (ts) => (ts ? new Date(ts).toLocaleString([], { hour12: false }) : '-');
 const size = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : b >= 1024 ? `${Math.round(b / 1024)} KB` : `${b} B`);
 const busy = (s) => s === 'queued' || s === 'running';
+const day = (ts) => (ts ? new Date(ts).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' }) : '-');
+/** time left until ts: "in 12 days", "in 5 h", "soon" */
+const left = (ts) => {
+  const s = (ts - Date.now()) / 1000;
+  if (s <= 3600) return 'soon';
+  if (s < 86400) return `in ${Math.floor(s / 3600)} h`;
+  const d = Math.round(s / 86400);
+  return d === 1 ? 'in 1 day' : `in ${d} days`;
+};
 
 function ChangeBadge({ added, removed }) {
   if (added === null || added === undefined) return <span className="text-neutral-500">first</span>;
@@ -103,7 +112,7 @@ function SideDiff({ d }) {
 }
 
 // ------------------------------------------------------------------ one device
-function DeviceConfigs({ target, onToast, onBackup, refreshKey }) {
+function DeviceConfigs({ target, onToast, onBackup, refreshKey, onDeleted }) {
   const [data, setData] = useState(null);
   const [a, setA] = useState(null); // older
   const [b, setB] = useState(null); // newer
@@ -166,6 +175,17 @@ function DeviceConfigs({ target, onToast, onBackup, refreshKey }) {
     }
   };
 
+  const removeHistory = async () => {
+    if (!window.confirm(`Delete all ${snaps.length} configuration version(s) of ${target.name}? This cannot be undone.`)) return;
+    try {
+      const r = await api(`/deleted/${target.targetId}`, { method: 'DELETE' });
+      onToast?.(`Configuration history of ${r.name} deleted (${r.versions} version(s))`);
+      onDeleted?.();
+    } catch (err) {
+      onToast?.(err.message, 'error');
+    }
+  };
+
   const snaps = data?.snapshots || [];
   const pick = (id) => {
     // a click chooses the newer side; shift-click (or a click on an older one with B set) the older side
@@ -182,10 +202,26 @@ function DeviceConfigs({ target, onToast, onBackup, refreshKey }) {
           <div className="text-sm text-white font-medium truncate">{target.name}</div>
           <div className="text-[11px] text-neutral-500 font-mono">{target.mgmtIp}{target.siteName ? ` · ${target.siteName}` : ''}</div>
         </div>
-        <button type="button" className={btnGrey} disabled={!target.canBackUp || busy(target.jobStatus)} onClick={() => onBackup([target.targetId])} title={target.canBackUp ? 'Back up this device now' : target.reason} data-testid="config-backup-one">
-          {busy(target.jobStatus) ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}Back up now
-        </button>
+        {target.deleted ? (
+          <button type="button" className={`${btn} bg-red-600/80 hover:bg-red-600 text-white`} onClick={removeHistory} data-testid="config-delete-history">
+            <Trash2 className="w-3.5 h-3.5" />Delete history
+          </button>
+        ) : (
+          <button type="button" className={btnGrey} disabled={!target.canBackUp || busy(target.jobStatus)} onClick={() => onBackup([target.targetId])} title={target.canBackUp ? 'Back up this device now' : target.reason} data-testid="config-backup-one">
+            {busy(target.jobStatus) ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}Back up now
+          </button>
+        )}
       </div>
+      {data?.deleted && (
+        <div className="mb-2 px-2.5 py-2 rounded-lg bg-amber-500/10 border border-amber-500/25 text-[11px] text-amber-100 space-y-0.5" data-testid="config-deleted-note">
+          <div className="flex items-center gap-1.5"><Archive className="w-3.5 h-3.5 text-amber-300" />Deleted from Device Discovery {timeAgo(data.deletedAt)} ({day(data.deletedAt)}). No more backups.</div>
+          {data.purgeAt && <div className="flex items-center gap-1.5" data-testid="config-purge"><Hourglass className="w-3.5 h-3.5 text-amber-300" />All versions are deleted {left(data.purgeAt)} ({day(data.purgeAt)}), {data.keepDays} days after the last backup.</div>}
+          <div className="text-amber-200/70">A new target named “{data.name}” continues this history.</div>
+        </div>
+      )}
+      {data && !data.deleted && snaps.length > 0 && (
+        <div className="mb-1.5 text-[10px] text-neutral-500">Versions are kept {data.keepDays} days after they were last seen; the newest {data.keepMin} always stay.</div>
+      )}
       {target.lastError && <div className="mb-2 text-[11px] text-red-300 flex gap-1.5"><AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" />Last backup failed: {target.lastError}</div>}
       {!data && <Loader2 className="w-4 h-4 animate-spin text-neutral-500" />}
       {data && !snaps.length && <div className="text-xs text-neutral-500 py-6 text-center">No configuration backed up yet.</div>}
@@ -194,7 +230,7 @@ function DeviceConfigs({ target, onToast, onBackup, refreshKey }) {
           <div className="rounded-lg border border-neutral-800 max-h-44 overflow-y-auto mb-2" data-testid="config-versions">
             <table className="w-full text-[11px]">
               <thead className="text-neutral-500 sticky top-0 bg-[#1e1e22]">
-                <tr><th className="text-left px-2 py-1 font-normal w-8">{mode === 'diff' ? 'A/B' : ''}</th><th className="text-left py-1 font-normal">Version</th><th className="text-left py-1 font-normal">Change</th><th className="text-left py-1 font-normal">Size</th><th className="text-left py-1 font-normal">Seen</th><th /></tr>
+                <tr><th className="text-left px-2 py-1 font-normal w-8">{mode === 'diff' ? 'A/B' : ''}</th><th className="text-left py-1 font-normal">Version</th><th className="text-left py-1 font-normal">Change</th><th className="text-left py-1 font-normal">Size</th><th className="text-left py-1 font-normal">Seen</th><th className="text-left py-1 font-normal">Kept until</th><th /></tr>
               </thead>
               <tbody>
                 {snaps.map((s, i) => {
@@ -206,6 +242,10 @@ function DeviceConfigs({ target, onToast, onBackup, refreshKey }) {
                       <td className="py-1"><ChangeBadge added={s.added} removed={s.removed} /></td>
                       <td className="py-1 text-neutral-400">{size(s.size)} · {s.lines} lines</td>
                       <td className="py-1 text-neutral-500" title={`last seen ${when(s.lastSeenAt)}`}>{s.reads}×</td>
+                      <td className="py-1 whitespace-nowrap" data-testid="config-expires">
+                        {s.expiresAt === null ? <span className="text-neutral-500" title={`one of the newest ${data.keepMin}: not deleted`}>kept</span>
+                          : <span className={s.expiresAt - Date.now() < 7 * 86400000 ? 'text-amber-300' : 'text-neutral-400'} title={when(s.expiresAt)}>{day(s.expiresAt)} · {left(s.expiresAt)}</span>}
+                      </td>
                       <td className="py-1 pr-2 text-right">
                         <button type="button" onClick={(e) => { e.stopPropagation(); download(s.id); }} className="p-1 text-neutral-400 hover:text-white" title="Download the full text (secrets included; recorded in the audit log)" data-testid="config-download"><Download className="w-3 h-3" /></button>
                       </td>
@@ -261,6 +301,8 @@ function DeviceConfigs({ target, onToast, onBackup, refreshKey }) {
 export default function ConfigsTab({ activeSite, status, onToast, focusTargetId }) {
   const [scope, setScope] = useState(activeSite && activeSite.kind !== 'custom' ? 'site' : 'all');
   const [targets, setTargets] = useState(null);
+  const [deleted, setDeleted] = useState([]);
+  const [showDeleted, setShowDeleted] = useState(true);
   const [q, setQ] = useState('');
   const [sel, setSel] = useState(focusTargetId || null);
   const [checked, setChecked] = useState(new Set());
@@ -269,6 +311,7 @@ export default function ConfigsTab({ activeSite, status, onToast, focusTargetId
   const load = useCallback(async () => {
     try {
       const d = await api(`/targets${scope === 'site' && activeSite ? `?siteId=${encodeURIComponent(activeSite.id)}` : ''}`);
+      setDeleted(d.deleted || []);
       setTargets((prev) => {
         // a backup just finished for the open device: reload its versions
         const before = new Map((prev || []).map((t) => [t.targetId, t]));
@@ -292,7 +335,11 @@ export default function ConfigsTab({ activeSite, status, onToast, focusTargetId
     const s = q.trim().toLowerCase();
     return (targets || []).filter((t) => !s || t.name.toLowerCase().includes(s) || t.mgmtIp.includes(s));
   }, [targets, q]);
-  const selected = (targets || []).find((t) => t.targetId === sel) || null;
+  const shownDeleted = useMemo(() => {
+    const s = q.trim().toLowerCase();
+    return deleted.filter((t) => !s || t.name.toLowerCase().includes(s) || (t.mgmtIp || '').includes(s));
+  }, [deleted, q]);
+  const selected = (targets || []).find((t) => t.targetId === sel) || deleted.find((t) => t.targetId === sel) || null;
 
   const backup = async (body, label) => {
     try {
@@ -368,10 +415,37 @@ export default function ConfigsTab({ activeSite, status, onToast, focusTargetId
               </table>
             </div>
           )}
+          {shownDeleted.length > 0 && (
+            <div className="border-t border-neutral-800" data-testid="configs-deleted">
+              <button type="button" onClick={() => setShowDeleted((v) => !v)} className="w-full flex items-center gap-1.5 px-2 py-1.5 bg-[#1e1e22] text-neutral-400 hover:text-neutral-200">
+                {showDeleted ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}<Archive className="w-3.5 h-3.5" />Deleted devices ({shownDeleted.length})
+              </button>
+              {showDeleted && (
+                <table className="w-full">
+                  <tbody>
+                    {shownDeleted.map((t) => (
+                      <tr key={t.targetId} onClick={() => setSel(t.targetId)} className={`cursor-pointer border-t border-neutral-800/70 ${sel === t.targetId ? 'bg-violet-500/15' : 'hover:bg-neutral-800/40'}`} data-testid="configs-deleted-device">
+                        <td className="w-7 px-2 py-1.5"><Archive className="w-3 h-3 text-neutral-600" /></td>
+                        <td className="py-1.5">
+                          <div className="text-neutral-300 truncate max-w-[180px]">{t.name}</div>
+                          <div className="text-[10px] text-neutral-500 font-mono">{t.mgmtIp}</div>
+                        </td>
+                        <td className="py-1.5 text-neutral-400">{t.versions}</td>
+                        <td className="py-1.5 text-neutral-500" title={when(t.deletedAt)}>deleted {timeAgo(t.deletedAt)}</td>
+                        <td className="py-1.5 pr-2 whitespace-nowrap" title={`all versions deleted on ${when(t.purgeAt)}`} data-testid="configs-deleted-purge">
+                          <span className={`flex items-center gap-1 ${t.purgeAt - Date.now() < 7 * 86400000 ? 'text-amber-300' : 'text-neutral-400'}`}><Hourglass className="w-3 h-3" />gone {left(t.purgeAt)}</span>
+                        </td>
+                      </tr>
+                    ))}
+                  </tbody>
+                </table>
+              )}
+            </div>
+          )}
         </div>
         <div className="rounded-xl border border-neutral-800 bg-[#1e1e22] p-3 min-h-[420px] max-h-[70vh] flex flex-col">
           {selected ? (
-            <DeviceConfigs target={selected} onToast={onToast} refreshKey={refreshKey} onBackup={(ids) => backup({ targetIds: ids }, selected.name)} />
+            <DeviceConfigs target={selected} onToast={onToast} refreshKey={refreshKey} onBackup={(ids) => backup({ targetIds: ids }, selected.name)} onDeleted={() => { setSel(null); load(); }} />
           ) : (
             <div className="flex-1 flex flex-col items-center justify-center text-neutral-500 gap-2">
               <FileCode2 className="w-8 h-8 text-neutral-700" />
diff --git a/tests/e2e/e2e970.js b/tests/e2e/e2e970.js
index 87692e0..66a205e 100644
--- a/tests/e2e/e2e970.js
+++ b/tests/e2e/e2e970.js
@@ -32,6 +32,7 @@ const backup = async (token, body) => (await api('/api/configs/backup', { method
 (async () => {
   try {
     fs.mkdirSync(LIVE, { recursive: true });
+    for (const f of fs.readdirSync(LIVE)) fs.unlinkSync(path.join(LIVE, f)); // devices back to their recorded configs
     const token = (await api('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } })).data.token;
     await api('/api/users', { method: 'POST', token, body: { username: 'cfgviewer', password: 'view1234', role: 'viewer' } });
     const vtok = (await api('/api/auth/login', { method: 'POST', body: { username: 'cfgviewer', password: 'view1234' } })).data.token;
@@ -158,11 +159,12 @@ const backup = async (token, body) => (await api('/api/configs/backup', { method
     const left = db.prepare('SELECT id FROM config_snapshots WHERE target_id = ? ORDER BY collected_at DESC').all(tid).map((x) => x.id);
     ok('retention: the old versions are gone, the recent two stay', left.length === 2 && !left.some((x) => x.startsWith('old-')), left);
 
-    // ---------------- deleting the target deletes its versions
+    // ---------------- 9.7.1: deleting the target keeps its versions (Configs > Deleted devices, e2e971)
     await api(`/api/discovery/targets/${tid}`, { method: 'DELETE', token });
-    ok('deleting a target deletes its configuration versions', db.prepare('SELECT COUNT(*) AS c FROM config_snapshots WHERE target_id = ?').get(tid).c === 0);
+    ok('deleting a target keeps its configuration versions', db.prepare('SELECT COUNT(*) AS c FROM config_snapshots WHERE target_id = ?').get(tid).c === 2);
   } catch (e) { fail++; console.log('ERROR', e); }
   if (col) col.kill('SIGTERM');
+  try { for (const f of fs.readdirSync(LIVE)) fs.unlinkSync(path.join(LIVE, f)); } catch (_) { /* none */ }
   console.log(`\n${pass} passed, ${fail} failed`);
   process.exit(fail ? 1 : 0);
 })();
diff --git a/tests/e2e/e2e971.js b/tests/e2e/e2e971.js
new file mode 100644
index 0000000..1f42475
--- /dev/null
+++ b/tests/e2e/e2e971.js
@@ -0,0 +1,107 @@
+// @title 9.7.1: deleted devices keep their config history (view, diff, download), time left, same name continues it, Delete history
+// @needs collector
+const fs = require('fs');
+const path = require('path');
+const { spawn } = require('child_process');
+const BASE = 'http://127.0.0.1:3998';
+const LIVE = path.join(process.env.TF_TMP, 'fakedev');
+const REC = path.join(process.env.TF_ROOT, 'collector', 'tests', 'recorded_config');
+const DAY = 86400000;
+let pass = 0, fail = 0;
+const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  PASS ${n}`); } else { fail++; console.log(`  FAIL ${n} ${JSON.stringify(x).slice(0, 700)}`); } };
+const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
+async function api(p, { method = 'GET', token, body } = {}) { const r = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); let d = {}; try { d = await r.json(); } catch (_) {} return { status: r.status, data: d }; }
+let col = null;
+async function waitJobs(token, ids) {
+  for (let i = 0; i < 240; i++) {
+    const js = await Promise.all(ids.map((id) => api(`/api/configs/jobs/${id}`, { token }).then((r) => r.data)));
+    if (js.every((j) => !['queued', 'running'].includes(j.status))) return js;
+    await sleep(500);
+  }
+  return [];
+}
+const backup = async (token, targetIds) => { const q = (await api('/api/configs/backup', { method: 'POST', token, body: { targetIds } })).data; return waitJobs(token, q.jobs.map((j) => j.id)); };
+const near = (a, b) => Math.abs(a - b) < 60000;
+
+(async () => {
+  try {
+    fs.mkdirSync(LIVE, { recursive: true });
+    for (const f of fs.readdirSync(LIVE)) fs.unlinkSync(path.join(LIVE, f));
+    const token = (await api('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } })).data.token;
+    await api('/api/users', { method: 'POST', token, body: { username: 'cfgviewer2', password: 'view1234', role: 'viewer' } });
+    const vtok = (await api('/api/auth/login', { method: 'POST', body: { username: 'cfgviewer2', password: 'view1234' } })).data.token;
+    await api('/api/sites', { method: 'POST', token, body: { id: 'site-hq', name: 'HQ', createdAt: Date.now() } });
+    const ssh = (await api('/api/discovery/credentials', { method: 'POST', token, body: { kind: 'ssh', name: 'lab-ssh', username: 'netops', params: { port: 2222 }, secret: { password: 'lab-pass' } } })).data.id;
+    const mk = async (name, ip) => (await api('/api/discovery/targets', { method: 'POST', token, body: { name, mgmtIp: ip, driver: 'ios', siteId: 'site-hq', credentialId: ssh } })).data;
+    const Database = require(process.env.TF_BACKEND + '/node_modules/better-sqlite3');
+    const db = new Database(process.env.TF_BACKEND + '/database.db');
+    col = spawn(process.env.TF_PY, ['-m', 'topoforge_collector', '--backend', BASE, '--workers', '2', '--poll', '0.5'], { cwd: process.env.TF_ROOT + '/collector', env: { ...process.env, TOPOFORGE_CONFIG_DIR: process.env.TF_CFG }, stdio: 'ignore' });
+    for (let i = 0; i < 40; i++) { if ((await api('/api/discovery/status', { token })).data.configSupported) break; await sleep(500); }
+
+    // two versions of ACC, one of DIST
+    const ios = fs.readFileSync(path.join(REC, 'ios_running.txt'), 'utf8');
+    let acc = await mk('ACC-FL2-01', '127.0.0.12');
+    const dist = await mk('DIST-B1-01', '127.0.0.11');
+    await backup(token, [acc.id, dist.id]);
+    fs.writeFileSync(path.join(LIVE, '127.0.0.12.cfg'), ios.replace(' switchport access vlan 10', ' switchport access vlan 30'));
+    await backup(token, [acc.id]);
+    let s = (await api(`/api/configs/targets/${acc.id}/snapshots`, { token })).data;
+    ok('live device: two versions, both kept (newest 10 always stay)', s.snapshots.length === 2 && s.snapshots.every((x) => x.expiresAt === null) && s.deleted === false && s.keepDays === 90 && s.keepMin === 10, s);
+
+    // ---------------- delete the target: history stays
+    const oldId = acc.id;
+    await api(`/api/discovery/targets/${oldId}`, { method: 'DELETE', token });
+    let t = (await api('/api/configs/targets?siteId=site-hq', { token })).data;
+    const del = t.deleted.find((x) => x.targetId === oldId);
+    ok('deleted device listed under Deleted devices', !t.targets.some((x) => x.targetId === oldId) && del && del.name === 'ACC-FL2-01' && del.versions === 2 && del.mgmtIp === '127.0.0.12', t.deleted);
+    const lastSeen = db.prepare('SELECT MAX(last_seen_at) AS m FROM config_snapshots WHERE target_id = ?').get(oldId).m;
+    ok('time left: all versions go 90 days after the last backup', near(del.purgeAt, lastSeen + 90 * DAY), [del.purgeAt, lastSeen]);
+    s = (await api(`/api/configs/targets/${oldId}/snapshots`, { token })).data;
+    ok('versions of a deleted device: deleted, purgeAt, no "kept" minimum', s.deleted === true && s.deletedAt && near(s.purgeAt, del.purgeAt) && s.snapshots.every((x) => x.expiresAt > Date.now()), s);
+    const v = (await api(`/api/configs/snapshots/${s.snapshots[0].id}`, { token })).data;
+    ok('view still works, secrets hidden', /switchport access vlan 30/.test(v.text) && !/HsrpKey2026/.test(v.text));
+    const d = (await api(`/api/configs/diff?a=${s.snapshots[1].id}&b=${s.snapshots[0].id}`, { token })).data;
+    ok('diff still works', d.added === 1 && d.removed === 1);
+    const dl = await fetch(`${BASE}/api/configs/snapshots/${s.snapshots[0].id}/download`, { headers: { Authorization: `Bearer ${token}` } });
+    ok('download still works, named after the device', dl.status === 200 && /ACC-FL2-01-/.test(dl.headers.get('content-disposition')));
+    const b = await api('/api/configs/backup', { method: 'POST', token, body: { targetIds: [oldId] } });
+    ok('no backup of a deleted device', b.data.queued === 0);
+
+    // ---------------- Delete history: rules
+    ok('Delete history: viewers refused', (await api(`/api/configs/deleted/${oldId}`, { method: 'DELETE', token: vtok })).status === 403);
+    const live = await api(`/api/configs/deleted/${dist.id}`, { method: 'DELETE', token });
+    ok('Delete history of a live target refused', live.status === 409 && /still a Discovery target/.test(live.data.error), live);
+
+    // ---------------- a new target with the same name continues the history
+    acc = await mk('  acc-fl2-01 ', '127.0.0.12');
+    s = (await api(`/api/configs/targets/${acc.id}/snapshots`, { token })).data;
+    t = (await api('/api/configs/targets?siteId=site-hq', { token })).data;
+    ok('same name (case and spaces ignored): history continues under the new target', s.snapshots.length === 2 && !t.deleted.length && s.deleted === false, { n: s.snapshots.length, deleted: t.deleted });
+    await backup(token, [acc.id]);
+    s = (await api(`/api/configs/targets/${acc.id}/snapshots`, { token })).data;
+    ok('next backup compares with the old history: unchanged, no new version', s.snapshots.length === 2 && s.snapshots[0].reads === 2, s.snapshots.map((x) => x.reads));
+    let audit = JSON.stringify((await api('/api/audit-logs?limit=100', { token })).data);
+    ok('audit log: history continued', audit.includes('CONFIG_HISTORY_CONTINUED'));
+
+    // ---------------- Delete history of a deleted device
+    await api(`/api/discovery/targets/${acc.id}`, { method: 'DELETE', token });
+    const dh = await api(`/api/configs/deleted/${acc.id}`, { method: 'DELETE', token });
+    t = (await api('/api/configs/targets?siteId=site-hq', { token })).data;
+    ok('Delete history: versions and the deleted entry gone', dh.status === 200 && dh.data.versions === 2 && !t.deleted.length && db.prepare('SELECT COUNT(*) AS c FROM config_snapshots WHERE target_id = ?').get(acc.id).c === 0, dh.data);
+    audit = JSON.stringify((await api('/api/audit-logs?limit=100', { token })).data);
+    ok('audit log: history deleted, with the device name', /CONFIG_HISTORY_DELETED/.test(audit) && /acc-fl2-01/i.test(audit));
+
+    // ---------------- retention removes a deleted device completely when its time is up
+    await api(`/api/discovery/targets/${dist.id}`, { method: 'DELETE', token });
+    db.prepare('UPDATE config_snapshots SET collected_at = ?, last_seen_at = ? WHERE target_id = ?').run(Date.now() - 40 * DAY, Date.now() - 40 * DAY, dist.id);
+    t = (await api('/api/configs/targets?siteId=site-hq', { token })).data;
+    ok('time left follows the retention setting', t.deleted.length === 1 && t.deleted[0].purgeAt > Date.now(), t.deleted);
+    await api('/api/discovery/automation', { method: 'PUT', token, body: { configKeepDays: 30 } });
+    t = (await api('/api/configs/targets?siteId=site-hq', { token })).data;
+    ok('retention time up: the deleted device is removed completely (applied when the setting is saved)', !t.deleted.length && db.prepare('SELECT COUNT(*) AS c FROM config_snapshots WHERE target_id = ?').get(dist.id).c === 0 && !db.prepare('SELECT 1 FROM config_devices WHERE target_id = ?').get(dist.id), t.deleted);
+  } catch (e) { fail++; console.log('ERROR', e); }
+  if (col) col.kill('SIGTERM');
+  try { for (const f of fs.readdirSync(LIVE)) fs.unlinkSync(path.join(LIVE, f)); } catch (_) { /* none */ }
+  console.log(`\n${pass} passed, ${fail} failed`);
+  process.exit(fail ? 1 : 0);
+})();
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
for f in "${EXEC_FILES[@]:-}"; do [[ -n "$f" && -f "$f" ]] && chmod +x "$f"; done

echo "==> Syntax check (backend)"
for f in backend/middleware/*.js backend/modules/*/*.js backend/routes/*.js backend/services/*.js backend/server.js; do node --check "$f"; done
bash -n tests/run.sh
[[ -f scripts/check-secrets.sh ]] && bash -n scripts/check-secrets.sh
echo "    OK"
echo "==> Self-tests"
for t in backend/modules/discovery/*.test.js backend/modules/zabbix/linktraffic.test.js "${TESTS[@]}"; do
  [[ -f "$t" ]] && node "$t" | tail -1
done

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

### Changed
- Deleting a Discovery target keeps its configuration versions (Configs > Deleted devices: view, compare,
  download) until the retention time; each version and deleted device shows when it will be deleted;
  a new target with the same name continues the history; 'Delete history' ends it (audit log).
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

 1) Deploy the frontend and restart the backend (the collector is unchanged)
      sudo cp -r frontend/dist/. /var/www/topoforge/
      sudo systemctl restart topoforge
    Reload the page (Ctrl+F5).

 2) Device Discovery > Configs: "Deleted devices" appears once a target with versions is deleted.
    Versions deleted before 9.7.1 (together with their target) cannot come back.

 3) Tests, then commit and push
      bash tests/run.sh
      git add -A
      git status --short | grep -Ei "\.db$|\.db-|\.sqlite|\.env$|patch-backup|dist/|wheels/|\.venv/" || echo clean
      git commit -m "Config history of deleted devices (9.7.1)"
      git tag -a v9.7.1 -m "TopoForge 9.7.1"
      git pull --rebase origin main && git push origin main --follow-tags

Rollback: copy the files back from the backup folder, delete tests/e2e/e2e971.js, rebuild, restart.
Going back also means deleting a target deletes its versions again; the config_devices table is ignored.
MSG
