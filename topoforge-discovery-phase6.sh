#!/usr/bin/env bash
# TopoForge 9.0.0 - Device Discovery Phase 6: site schedules, alerts, history retention
#
#  Schedules (Device Discovery > Schedules)
#    - one schedule per site: daily / weekly (days) / every N hours, server time zone, on or off
#    - a run: the collector reads the site's targets; the "Automatic" changes go to NetBox
#      ("Write automatic changes", and writing to NetBox allowed in Changes); the rest waits in Changes;
#      then the site is updated from NetBox (topology). "Run now" does the same at once.
#    - a run missed while TopoForge was down: up to 12 h late it runs once at start, older ones are
#      recorded as missed; one run per site at a time; history per site (click the site name)
#    - the change set an earlier scheduled run of the same site left untouched is replaced by the new
#      one; a set in which a person decided something is kept
#  Alerts (in TopoForge: Device Discovery > Alerts, bell in the top bar for admins)
#    - device could not be read in a scheduled run (error), device stale = no good read for N days
#      (warning, default 30), schedule could not run or write (warning), changes wait for review
#      after a scheduled run (info), devices waiting in New devices (info)
#    - they close by themselves when the cause is gone; Acknowledge hides one until there is more of it
#  Retention: resolved alerts (default 90 days), runs / jobs / schedule history / device reads
#    (default 30 days; the 30 newest runs always stay). Inventory runs are no longer limited to 30.
#  New tables: discovery_schedules, discovery_schedule_runs, discovery_alerts. No change to existing tables.
#  Version   backend + frontend 9.0.0 + CHANGELOG.md. Collector unchanged (0.5.2).
#
# Requires: topoforge-stage5-site-sync-status.sh (8.4.0) applied.
# Usage:    cd ~/topoforge-app && bash topoforge-discovery-phase6.sh
set -euo pipefail
cd "${1:-$(pwd)}"
NEW_VERSION="9.0.0"

[[ -f backend/server.js && -d frontend/src && -d collector/topoforge_collector ]] || { echo "ERROR: run from topoforge-app root." >&2; exit 1; }
[[ -f backend/services/siteSync.service.js ]] \
  || { echo "ERROR: apply topoforge-stage5-site-sync-status.sh (8.4.0) first." >&2; exit 1; }
if [[ -f backend/modules/discovery/schedule.service.js ]]; then echo "Already applied (schedule.service.js exists)."; exit 0; fi

BACKUP_DIR=".patch-backup-phase6-$(date +%Y%m%d-%H%M%S)"
FILES=(backend/modules/discovery/devicesync.service.js
       backend/modules/discovery/discovery.db.js
       backend/modules/discovery/discovery.routes.js
       backend/modules/discovery/discovery.service.js
       backend/modules/discovery/inventory.service.js
       backend/services/siteSync.service.js
       frontend/src/App.jsx
       frontend/src/components/canvas/SiteSyncStatus.jsx
       frontend/src/components/layout/ActivityBar.jsx
       frontend/src/components/layout/Navbar.jsx
       frontend/src/components/modals/DiscoveryModal.jsx)
PATCH_FILE="$(mktemp)"
trap 'rm -f -- "$PATCH_FILE"' EXIT
cat > "$PATCH_FILE" <<'PATCH_EOF'
diff --git a/backend/modules/discovery/alerts.service.js b/backend/modules/discovery/alerts.service.js
new file mode 100644
index 0000000..131ddcb
--- /dev/null
+++ b/backend/modules/discovery/alerts.service.js
@@ -0,0 +1,193 @@
+/**
+ * Phase 6: alerts inside TopoForge (Device Discovery › Alerts, bell in the top bar).
+ *
+ * One open alert per key; raising it again updates count/detail. Acknowledged alerts come back when
+ * the count grows past what was acknowledged. Resolved alerts open a fresh one next time.
+ *
+ *   read_failed:<target>   a scheduled read failed               (error)     resolved by a good read
+ *   stale:<target>         not read successfully for staleDays     (warning)   resolved by a good read
+ *   schedule:<site>        a schedule could not run / write        (warning)   resolved by the next good run
+ *   review:<site>          changes wait for a person after a run   (info)      resolved when a run leaves none
+ *   new_devices            devices waiting in "New devices"         (info)      resolved when the inbox is empty
+ */
+const crypto = require('crypto');
+const { db } = require('./discovery.db');
+const svc = require('./discovery.service');
+const { getAutomation } = require('./automation.settings');
+
+const now = () => Date.now();
+const DAY = 24 * 3600 * 1000;
+const SEVERITIES = ['error', 'warning', 'info'];
+
+function raise(key, { kind, severity = 'warning', siteId = null, targetId = null, title, detail = '', count = 1 }) {
+  const t = now();
+  const cur = db.prepare('SELECT * FROM discovery_alerts WHERE key = ? AND resolved_at IS NULL').get(key);
+  if (!cur) {
+    db.prepare(
+      `INSERT INTO discovery_alerts (id, key, kind, severity, site_id, target_id, title, detail, count, first_at, last_at)
+       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
+    ).run(crypto.randomUUID(), key, kind, SEVERITIES.includes(severity) ? severity : 'warning', siteId, targetId, String(title).slice(0, 300), String(detail || '').slice(0, 1000), count, t, t);
+    return;
+  }
+  // acknowledged, but there is more now: show it again
+  const reopen = cur.acked_at && count > (cur.acked_count ?? cur.count);
+  db.prepare(
+    `UPDATE discovery_alerts SET severity = ?, site_id = COALESCE(?, site_id), target_id = COALESCE(?, target_id), title = ?, detail = ?, count = ?, last_at = ?
+       ${reopen ? ', acked_at = NULL, acked_by = \'\', acked_count = NULL' : ''} WHERE id = ?`
+  ).run(severity, siteId, targetId, String(title).slice(0, 300), String(detail || '').slice(0, 1000), count, t, cur.id);
+}
+
+function resolve(key) {
+  return db.prepare('UPDATE discovery_alerts SET resolved_at = ? WHERE key = ? AND resolved_at IS NULL').run(now(), key).changes;
+}
+
+const toPublic = (r) => ({
+  id: r.id,
+  key: r.key,
+  kind: r.kind,
+  severity: r.severity,
+  siteId: r.site_id,
+  siteName: r.site_name || null,
+  targetId: r.target_id,
+  targetName: r.target_name || null,
+  title: r.title,
+  detail: r.detail,
+  count: r.count,
+  firstAt: r.first_at,
+  lastAt: r.last_at,
+  ackedAt: r.acked_at,
+  ackedBy: r.acked_by,
+  resolvedAt: r.resolved_at,
+  status: r.resolved_at ? 'resolved' : r.acked_at ? 'acknowledged' : 'open'
+});
+
+function list({ status = 'active', limit = 200 } = {}) {
+  const where = {
+    open: 'a.resolved_at IS NULL AND a.acked_at IS NULL',
+    active: 'a.resolved_at IS NULL',
+    acknowledged: 'a.resolved_at IS NULL AND a.acked_at IS NOT NULL',
+    resolved: 'a.resolved_at IS NOT NULL',
+    all: '1 = 1'
+  }[status];
+  if (!where) throw new svc.DiscoveryError('status must be open, active, acknowledged, resolved or all');
+  return db
+    .prepare(
+      `SELECT a.*, s.name AS site_name, t.name AS target_name FROM discovery_alerts a
+       LEFT JOIN sites s ON s.id = a.site_id LEFT JOIN discovery_targets t ON t.id = a.target_id
+       WHERE ${where}
+       ORDER BY a.resolved_at IS NOT NULL, a.acked_at IS NOT NULL,
+         CASE a.severity WHEN 'error' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, a.last_at DESC
+       LIMIT ?`
+    )
+    .all(Math.min(1000, Math.max(1, Number(limit) || 200)))
+    .map(toPublic);
+}
+
+function summary() {
+  const rows = db.prepare('SELECT severity, acked_at IS NOT NULL AS acked, COUNT(*) AS c FROM discovery_alerts WHERE resolved_at IS NULL GROUP BY severity, acked').all();
+  const open = { error: 0, warning: 0, info: 0 };
+  let acknowledged = 0;
+  for (const r of rows) {
+    if (r.acked) acknowledged += r.c;
+    else open[r.severity] = (open[r.severity] || 0) + r.c;
+  }
+  return { open: open.error + open.warning + open.info, bySeverity: open, acknowledged, at: now() };
+}
+
+function ack(id, username) {
+  const r = db.prepare('SELECT * FROM discovery_alerts WHERE id = ?').get(String(id));
+  if (!r) throw new svc.DiscoveryError('Alert not found', 404);
+  db.prepare('UPDATE discovery_alerts SET acked_at = ?, acked_by = ?, acked_count = count WHERE id = ? AND resolved_at IS NULL').run(now(), username || '', r.id);
+  return summary();
+}
+
+function ackAll(username) {
+  db.prepare('UPDATE discovery_alerts SET acked_at = ?, acked_by = ?, acked_count = count WHERE resolved_at IS NULL AND acked_at IS NULL').run(now(), username || '');
+  return summary();
+}
+
+// ------------------------------------------------------------------ sources
+/** a good read clears the target's alerts; a failed scheduled read raises one */
+function onJobs(jobIds) {
+  for (const id of jobIds) {
+    const j = db.prepare('SELECT j.*, t.name AS target_name, t.site_id FROM discovery_jobs j LEFT JOIN discovery_targets t ON t.id = j.target_id WHERE j.id = ?').get(id);
+    if (!j || j.kind !== 'facts') continue;
+    if (j.status === 'done') {
+      resolve(`read_failed:${j.target_id}`);
+      resolve(`stale:${j.target_id}`);
+    } else if (j.status === 'failed' && j.requested_by === 'schedule') {
+      const prev = db.prepare('SELECT count FROM discovery_alerts WHERE key = ? AND resolved_at IS NULL').get(`read_failed:${j.target_id}`);
+      raise(`read_failed:${j.target_id}`, {
+        kind: 'read_failed', severity: 'error', siteId: j.site_id, targetId: j.target_id,
+        title: `${j.target_name || 'A device'} could not be read`,
+        detail: j.error || 'failed', count: (prev?.count || 0) + 1
+      });
+    }
+  }
+}
+
+function checkStale() {
+  const { staleDays } = getAutomation();
+  const limit = now() - staleDays * DAY;
+  const targets = db.prepare('SELECT id, name, site_id, enabled, last_seen_at, created_at, last_error FROM discovery_targets').all();
+  const ids = new Set(targets.map((t) => t.id));
+  for (const t of targets) {
+    const since = t.last_seen_at || t.created_at;
+    if (t.enabled && since < limit) {
+      const days = Math.floor((now() - since) / DAY);
+      raise(`stale:${t.id}`, {
+        kind: 'stale', severity: 'warning', siteId: t.site_id, targetId: t.id,
+        title: t.last_seen_at ? `${t.name} not read for ${days} days` : `${t.name} never read (added ${days} days ago)`,
+        detail: t.last_error ? `Last error: ${t.last_error}` : `Stale after ${staleDays} days without a good read`,
+        count: 1
+      });
+    } else {
+      resolve(`stale:${t.id}`);
+    }
+  }
+  // targets that were deleted
+  for (const a of db.prepare("SELECT key, target_id FROM discovery_alerts WHERE resolved_at IS NULL AND target_id IS NOT NULL").all()) {
+    if (!ids.has(a.target_id)) resolve(a.key);
+  }
+}
+
+function checkNewDevices() {
+  const n = db.prepare("SELECT COUNT(*) AS c FROM discovery_candidates WHERE status = 'pending'").get().c;
+  if (n) raise('new_devices', { kind: 'new_devices', severity: 'info', title: `${n} new device(s) waiting in New devices`, detail: 'Found by neighbours or subnet sweeps; approve or ignore them in Device Discovery › New devices', count: n });
+  else resolve('new_devices');
+}
+
+/** old data goes; the newest runs, open alerts and anything running stay */
+function housekeeping() {
+  const { alertRetentionDays, historyDays } = getAutomation();
+  const t = now();
+  db.prepare('DELETE FROM discovery_alerts WHERE resolved_at IS NOT NULL AND resolved_at < ?').run(t - alertRetentionDays * DAY);
+  const old = t - historyDays * DAY;
+  db.prepare("DELETE FROM discovery_schedule_runs WHERE created_at < ? AND status IN ('done', 'failed', 'skipped')").run(old);
+  db.prepare("DELETE FROM discovery_device_syncs WHERE created_at < ? AND status IN ('done', 'failed')").run(old);
+  try {
+    require('./inventory.service').pruneRuns();
+  } catch (_) { /* ignore */ }
+  db.prepare(
+    `DELETE FROM discovery_jobs WHERE status IN ('done', 'failed', 'cancelled') AND created_at < ?
+       AND id NOT IN (SELECT job_id FROM discovery_run_jobs)
+       AND id NOT IN (SELECT job_id FROM discovery_results)
+       AND id NOT IN (SELECT j2.id FROM discovery_jobs j2
+                      WHERE j2.created_at = (SELECT MAX(j3.created_at) FROM discovery_jobs j3 WHERE j3.target_id = j2.target_id))`
+  ).run(old);
+}
+
+let timers = [];
+function start() {
+  if (timers.length) return;
+  svc.onJobsFinished(onJobs);
+  const safe = (fn) => () => { try { fn(); } catch (err) { console.error('[Discovery] alerts:', err.message); } };
+  const checks = safe(() => { checkStale(); checkNewDevices(); });
+  timers.push(setTimeout(checks, 20 * 1000));
+  timers.push(setInterval(checks, Number(process.env.TOPOFORGE_ALERT_CHECK_MS) || 5 * 60 * 1000));
+  timers.push(setTimeout(safe(housekeeping), 60 * 1000));
+  timers.push(setInterval(safe(housekeeping), 6 * 3600 * 1000));
+  for (const x of timers) x.unref?.();
+}
+
+module.exports = { raise, resolve, list, summary, ack, ackAll, onJobs, checkStale, checkNewDevices, housekeeping, start };
diff --git a/backend/modules/discovery/autoapply.service.js b/backend/modules/discovery/autoapply.service.js
new file mode 100644
index 0000000..99da397
--- /dev/null
+++ b/backend/modules/discovery/autoapply.service.js
@@ -0,0 +1,92 @@
+/**
+ * Phase 6: write only the "Automatic" changes of a finished run to NetBox.
+ * Used by "Read device now" (8.4.0) and by the site schedules.
+ *
+ *  - nothing is written when an apply is running or a change set is open (draft / applying): a new
+ *    change set would replace it, or race with it; the result says why
+ *  - one NetBox step at a time across the whole backend
+ *  - a run with more changes than fit in one set: the next set is made only while the previous one
+ *    still applied something (at most MAX_SETS); the last set stays in Changes for review
+ */
+const { db } = require('./discovery.db');
+
+const MAX_SETS = 10;
+let chain = Promise.resolve();
+
+/** run fn alone (one NetBox write step at a time) */
+function inNetboxStep(fn) {
+  const p = chain.catch(() => {}).then(fn);
+  chain = p.catch(() => {});
+  return p;
+}
+
+/**
+ * Sets an earlier scheduled run of the same site left behind (pending changes, nobody decided anything
+ * in them yet): the new run proposes the same changes again from fresh data, so they go.
+ */
+function retireScheduleSets(runId, changesets) {
+  const run = db.prepare('SELECT scope, scope_id FROM discovery_runs WHERE id = ?').get(runId);
+  if (!run || run.scope !== 'site') return;
+  const old = db
+    .prepare(
+      `SELECT c.id FROM discovery_changesets c JOIN discovery_runs r ON r.id = c.run_id
+       WHERE c.created_by = 'schedule' AND c.status IN ('draft', 'partial') AND c.run_id != ? AND r.scope = 'site' AND r.scope_id = ?
+         AND NOT EXISTS (SELECT 1 FROM discovery_changes x WHERE x.changeset_id = c.id AND COALESCE(x.decided_by, '') NOT IN ('', 'policy:auto'))`
+    )
+    .all(runId, run.scope_id);
+  for (const { id } of old) {
+    try { changesets.discard(id); } catch (_) { /* being applied: leave it */ }
+  }
+}
+
+/**
+ * @returns {{ applied, failed, toReview, warn, changesetId, sets }}
+ */
+async function applyAutomatic(runId, user = {}, { onStep = () => {} } = {}) {
+  const changesets = require('./changeset.service');
+  const applyJobs = require('./applyjobs.service');
+  const { writeEnabled } = changesets.getPolicies();
+  if (applyJobs.runningJob()) return { applied: 0, failed: 0, toReview: 0, warn: 'An apply is running in Changes: nothing written to NetBox' };
+  if (user.username === 'schedule') retireScheduleSets(runId, changesets);
+  const open = db.prepare("SELECT id FROM discovery_changesets WHERE status IN ('draft', 'applying')").get();
+  if (open) return { applied: 0, failed: 0, toReview: 0, warn: 'A change set is open in Changes (review or discard it first): nothing written to NetBox' };
+
+  const out = { applied: 0, failed: 0, toReview: 0, warn: '', changesetId: null, sets: 0 };
+  for (let n = 1; n <= MAX_SETS; n++) {
+    onStep('Comparing with NetBox…');
+    const cs = await changesets.createChangeset(runId, user.username);
+    out.sets = n;
+    out.changesetId = cs.id;
+    const approved = cs.changes.filter((c) => c.status === 'approved').length;
+    const pending = cs.changes.filter((c) => c.status === 'pending').length;
+    out.toReview = pending;
+    if (!cs.changes.length) {
+      changesets.discard(cs.id);
+      out.changesetId = null;
+      return out;
+    }
+    if (!approved) return out;
+    if (!writeEnabled) {
+      out.toReview = pending + approved;
+      out.warn = 'Writing to NetBox is off (Changes tab): nothing written';
+      return out;
+    }
+    onStep(`Writing ${approved} automatic change(s) to NetBox…`);
+    const res = await changesets.applyChangeset(cs.id, user, {
+      onProgress: ({ done, total }) => onStep(`Writing to NetBox ${done}/${total}…`)
+    });
+    const applied = res.changes.filter((c) => c.status === 'applied').length;
+    out.applied += applied;
+    out.failed += res.changes.filter((c) => ['failed', 'stale'].includes(c.status)).length;
+    if (res.stoppedBy) {
+      out.warn = `NetBox: ${res.stoppedBy}`;
+      return out;
+    }
+    // more changes than fit in one set: make the next one (its pending changes come again with it)
+    if (!(cs.truncated > 0) || !applied || n === MAX_SETS) return out;
+    changesets.discard(cs.id);
+  }
+  return out;
+}
+
+module.exports = { inNetboxStep, applyAutomatic };
diff --git a/backend/modules/discovery/automation.settings.js b/backend/modules/discovery/automation.settings.js
new file mode 100644
index 0000000..ff1f4e3
--- /dev/null
+++ b/backend/modules/discovery/automation.settings.js
@@ -0,0 +1,36 @@
+/**
+ * Phase 6: automation settings (Device Discovery › Schedules).
+ *   staleDays           a target not read successfully for this long raises a "stale" alert
+ *   alertRetentionDays  resolved alerts are deleted after this long
+ *   historyDays         runs, jobs, schedule history and device reads older than this are deleted
+ *                       (the 30 newest runs are always kept)
+ */
+const { getSetting, setSetting } = require('../../services/settings.service');
+const { DiscoveryError } = require('./discovery.service');
+
+const LIMITS = { staleDays: [1, 365, 30], alertRetentionDays: [7, 730, 90], historyDays: [7, 365, 30] };
+
+function getAutomation() {
+  let raw = {};
+  try { raw = JSON.parse(getSetting('discovery_automation', '{}')) || {}; } catch (_) { raw = {}; }
+  const out = {};
+  for (const [k, [min, max, def]] of Object.entries(LIMITS)) {
+    const n = Number(raw[k]);
+    out[k] = Number.isInteger(n) && n >= min && n <= max ? n : def;
+  }
+  return out;
+}
+
+function updateAutomation(body = {}) {
+  const cur = getAutomation();
+  for (const [k, [min, max]] of Object.entries(LIMITS)) {
+    if (body[k] === undefined) continue;
+    const n = Number(body[k]);
+    if (!Number.isInteger(n) || n < min || n > max) throw new DiscoveryError(`${k} must be a whole number from ${min} to ${max}`);
+    cur[k] = n;
+  }
+  setSetting('discovery_automation', JSON.stringify(cur));
+  return getAutomation();
+}
+
+module.exports = { getAutomation, updateAutomation, LIMITS };
diff --git a/backend/modules/discovery/devicesync.service.js b/backend/modules/discovery/devicesync.service.js
index 747f4e1..336b1c1 100644
--- a/backend/modules/discovery/devicesync.service.js
+++ b/backend/modules/discovery/devicesync.service.js
@@ -14,13 +14,13 @@ const { db } = require('./discovery.db');
 const svc = require('./discovery.service');
 const inventory = require('./inventory.service');
 const { DiscoveryError } = svc;
+const { inNetboxStep, applyAutomatic } = require('./autoapply.service');
 
 const now = () => Date.now();
 const KEEP = 50;
 const READ_TIMEOUT_MS = Number(process.env.TOPOFORGE_DEVICE_READ_TIMEOUT_MS) || 15 * 60 * 1000;
 const POLL_MS = Number(process.env.TOPOFORGE_DEVICE_READ_POLL_MS) || 1000;
 const ACTIVE = ['reading', 'applying', 'refreshing'];
-let netboxStep = Promise.resolve(); // one NetBox step at a time: change sets of two reads must not replace each other
 
 const host = (ip) => String(ip || '').split('/')[0].trim();
 
@@ -120,38 +120,11 @@ async function waitForRun(runId) {
   }
 }
 
-function inNetboxStep(fn) {
-  const p = netboxStep.catch(() => {}).then(fn);
-  netboxStep = p.catch(() => {});
-  return p;
-}
-
 async function writeToNetbox(id, row, user) {
-  const changesets = require('./changeset.service');
-  const applyJobs = require('./applyjobs.service');
-  const { writeEnabled } = changesets.getPolicies();
-  if (applyJobs.runningJob()) return { warn: 'An apply is running in Changes: nothing written to NetBox for this read' };
-  const open = db.prepare("SELECT id FROM discovery_changesets WHERE status IN ('draft', 'applying')").get();
-  if (open) return { warn: 'A change set is open in Changes (review or discard it first): nothing written to NetBox for this read' };
-
   set(id, { status: 'applying', step_message: 'Comparing with NetBox…' });
-  const cs = await changesets.createChangeset(row.run_id, user.username);
-  const approved = cs.changes.filter((c) => c.status === 'approved').length;
-  const pending = cs.changes.filter((c) => c.status === 'pending').length;
-  set(id, { changeset_id: cs.id });
-  if (!cs.changes.length) {
-    changesets.discard(cs.id);
-    return { applied: 0, toReview: 0, changesetId: null };
-  }
-  if (!approved) return { applied: 0, toReview: pending };
-  if (!writeEnabled) return { applied: 0, toReview: pending + approved, warn: 'Writing to NetBox is off (Changes tab): nothing written' };
-  set(id, { step_message: `Writing ${approved} automatic change(s) to NetBox…` });
-  const res = await changesets.applyChangeset(cs.id, user, {
-    onProgress: ({ done, total }) => set(id, { step_message: `Writing to NetBox ${done}/${total}…` })
-  });
-  const applied = res.changes.filter((c) => c.status === 'applied').length;
-  const failed = res.changes.filter((c) => ['failed', 'stale'].includes(c.status)).length;
-  return { applied, failed, toReview: pending, warn: res.stoppedBy ? `NetBox: ${res.stoppedBy}` : '' };
+  const out = await applyAutomatic(row.run_id, user, { onStep: (m) => set(id, { step_message: m }) });
+  if (out.changesetId) set(id, { changeset_id: out.changesetId });
+  return out;
 }
 
 async function runSync(id, user) {
diff --git a/backend/modules/discovery/discovery.db.js b/backend/modules/discovery/discovery.db.js
index 85e5a35..f0dfbd0 100644
--- a/backend/modules/discovery/discovery.db.js
+++ b/backend/modules/discovery/discovery.db.js
@@ -247,6 +247,69 @@ db.prepare(
   "UPDATE discovery_device_syncs SET status = 'failed', error = 'TopoForge restarted during the read', finished_at = ? WHERE status IN ('reading', 'applying', 'refreshing')"
 ).run(Date.now());
 
+// Phase 6: site schedules, their runs, and alerts
+db.exec(`
+  CREATE TABLE IF NOT EXISTS discovery_schedules (
+    site_id TEXT PRIMARY KEY,
+    enabled INTEGER NOT NULL DEFAULT 0,
+    mode TEXT NOT NULL DEFAULT 'daily' CHECK (mode IN ('daily', 'weekly', 'interval')),
+    time TEXT NOT NULL DEFAULT '02:00',      -- HH:MM, server time zone
+    weekdays TEXT NOT NULL DEFAULT '[]',      -- JSON [0..6], 0 = Sunday
+    interval_hours INTEGER NOT NULL DEFAULT 24,
+    write_auto INTEGER NOT NULL DEFAULT 1,    -- write the "Automatic" changes to NetBox after the run
+    next_run_at INTEGER,
+    last_run_at INTEGER,
+    updated_by TEXT DEFAULT '',
+    created_at INTEGER NOT NULL,
+    updated_at INTEGER NOT NULL
+  );
+
+  CREATE TABLE IF NOT EXISTS discovery_schedule_runs (
+    id TEXT PRIMARY KEY,
+    site_id TEXT NOT NULL,
+    run_id TEXT,
+    changeset_id TEXT,
+    trigger TEXT NOT NULL DEFAULT 'schedule',   -- schedule | catch-up | manual
+    status TEXT NOT NULL CHECK (status IN ('reading', 'applying', 'refreshing', 'done', 'failed', 'skipped')),
+    step_message TEXT DEFAULT '',
+    targets INTEGER NOT NULL DEFAULT 0,
+    read_ok INTEGER NOT NULL DEFAULT 0,
+    read_failed INTEGER NOT NULL DEFAULT 0,
+    applied INTEGER NOT NULL DEFAULT 0,
+    failed INTEGER NOT NULL DEFAULT 0,
+    to_review INTEGER NOT NULL DEFAULT 0,
+    warn TEXT DEFAULT '',
+    error TEXT DEFAULT '',
+    created_at INTEGER NOT NULL,
+    updated_at INTEGER NOT NULL,
+    finished_at INTEGER
+  );
+  CREATE INDEX IF NOT EXISTS idx_discovery_schedule_runs_site ON discovery_schedule_runs(site_id, created_at);
+
+  CREATE TABLE IF NOT EXISTS discovery_alerts (
+    id TEXT PRIMARY KEY,
+    key TEXT NOT NULL,                          -- one open alert per key (kind:object)
+    kind TEXT NOT NULL,                         -- read_failed | stale | review | new_devices | schedule
+    severity TEXT NOT NULL CHECK (severity IN ('error', 'warning', 'info')),
+    site_id TEXT,
+    target_id TEXT,
+    title TEXT NOT NULL,
+    detail TEXT DEFAULT '',
+    count INTEGER NOT NULL DEFAULT 1,
+    first_at INTEGER NOT NULL,
+    last_at INTEGER NOT NULL,
+    acked_at INTEGER,
+    acked_by TEXT DEFAULT '',
+    acked_count INTEGER,
+    resolved_at INTEGER
+  );
+  CREATE INDEX IF NOT EXISTS idx_discovery_alerts_key ON discovery_alerts(key, resolved_at);
+  CREATE INDEX IF NOT EXISTS idx_discovery_alerts_last ON discovery_alerts(last_at);
+`);
+db.prepare(
+  "UPDATE discovery_schedule_runs SET status = 'failed', error = 'TopoForge restarted during the scheduled run', finished_at = ? WHERE status IN ('reading', 'applying', 'refreshing')"
+).run(Date.now());
+
 // a crash or restart during apply leaves 'applying': nothing is running any more
 db.prepare("UPDATE discovery_changesets SET status = 'partial' WHERE status = 'applying'").run();
 
diff --git a/backend/modules/discovery/discovery.routes.js b/backend/modules/discovery/discovery.routes.js
index b26956f..734484f 100644
--- a/backend/modules/discovery/discovery.routes.js
+++ b/backend/modules/discovery/discovery.routes.js
@@ -9,6 +9,13 @@ const newdev = require('./newdevices.service');
 const applyJobs = require('./applyjobs.service');
 const credrules = require('./credrules.service');
 const devicesync = require('./devicesync.service');
+const schedules = require('./schedule.service');
+const alerts = require('./alerts.service');
+const automation = require('./automation.settings');
+
+// Phase 6: the schedule clock and the alert checks run in the backend
+schedules.start();
+alerts.start();
 
 // ------------------------------------------------------------------ admin API (/api/discovery)
 const router = express.Router();
@@ -110,10 +117,32 @@ router.get('/activity', wrap(() => {
     sweeps: newdev.listSweeps(5).filter((s) => recent(s.status, s.finishedAt || s.createdAt)),
     deviceReads: devicesync.list(10).filter((d) => recent(['reading', 'applying', 'refreshing'].includes(d.status) ? 'running' : d.status, d.finishedAt || d.updatedAt)),
     siteSyncs: require('../../services/siteSync.service').recentForActivity(),
+    scheduleRuns: schedules.recentRuns(),
     at: Date.now()
   };
 }));
 
+// ---- Phase 6: schedules, alerts, automation settings
+router.get('/schedules', wrap(() => schedules.list()));
+router.put('/schedules/:siteId', wrap((req) => schedules.update(req.params.siteId, req.body || {}, req.user?.username)));
+router.post('/schedules/:siteId/run', wrap((req) => schedules.runSite(req.params.siteId, 'manual', req.user?.username)));
+router.get('/schedules/:siteId/history', wrap((req) => schedules.history(req.params.siteId, req.query.limit)));
+router.get('/automation', wrap(() => automation.getAutomation()));
+router.put('/automation', wrap((req) => {
+  const out = automation.updateAutomation(req.body || {});
+  alerts.checkStale();
+  return out;
+}));
+router.get('/alerts', wrap((req) => alerts.list({ status: req.query.status || 'active', limit: req.query.limit })));
+router.get('/alerts/summary', wrap(() => alerts.summary()));
+router.post('/alerts/ack-all', wrap((req) => alerts.ackAll(req.user?.username)));
+router.post('/alerts/check', wrap(() => {
+  alerts.checkStale();
+  alerts.checkNewDevices();
+  return alerts.summary();
+}));
+router.post('/alerts/:id/ack', wrap((req) => alerts.ack(req.params.id, req.user?.username)));
+
 // 8.4.0: "Read device now" from the topology
 router.post('/device-reads', wrap((req) => devicesync.start(req.body?.nodeId, { username: req.user?.username, role: req.user?.role, ip: req.ip })));
 router.get('/device-reads', wrap((req) => devicesync.list(req.query.limit)));
diff --git a/backend/modules/discovery/discovery.service.js b/backend/modules/discovery/discovery.service.js
index 45e1f15..6928d3f 100644
--- a/backend/modules/discovery/discovery.service.js
+++ b/backend/modules/discovery/discovery.service.js
@@ -308,16 +308,19 @@ function importTargetsFromSite(siteId, defaults = {}) {
 
 // ---------------------------------------------------------------- jobs
 // Phase 1 registers a hook to close inventory runs when their last job ends (avoids a require cycle)
-let jobsFinishedHook = null;
+// Phase 6: several listeners (inventory runs, alerts)
+const jobsFinishedHooks = [];
 function onJobsFinished(fn) {
-  jobsFinishedHook = fn;
+  jobsFinishedHooks.push(fn);
 }
 function notifyFinished(jobIds) {
-  if (!jobsFinishedHook || !jobIds.length) return;
-  try {
-    jobsFinishedHook(jobIds);
-  } catch (err) {
-    console.error('[Discovery] job-finished hook failed:', err.message);
+  if (!jobIds.length) return;
+  for (const hook of jobsFinishedHooks) {
+    try {
+      hook(jobIds);
+    } catch (err) {
+      console.error('[Discovery] job-finished hook failed:', err.message);
+    }
   }
 }
 
diff --git a/backend/modules/discovery/inventory.service.js b/backend/modules/discovery/inventory.service.js
index ec50fd1..2443059 100644
--- a/backend/modules/discovery/inventory.service.js
+++ b/backend/modules/discovery/inventory.service.js
@@ -71,8 +71,19 @@ function onJobFinished(jobId) {
   for (const r of db.prepare('SELECT run_id FROM discovery_run_jobs WHERE job_id = ?').all(jobId)) finishRunIfComplete(r.run_id);
 }
 
+// Phase 6: with schedules there are many more runs: keep the newest RUNS_KEEP, everything newer than
+// the history setting (at most RUNS_MAX), anything running, and runs a change set still works on
+const RUNS_MAX = 2000;
 function pruneRuns() {
-  const old = db.prepare('SELECT id FROM discovery_runs ORDER BY created_at DESC LIMIT -1 OFFSET ?').all(RUNS_KEEP);
+  const { historyDays } = require('./automation.settings').getAutomation();
+  const since = now() - historyDays * 24 * 3600 * 1000;
+  const old = db
+    .prepare(
+      `SELECT id FROM (SELECT id, created_at, status, ROW_NUMBER() OVER (ORDER BY created_at DESC) AS n FROM discovery_runs)
+       WHERE n > ? AND (created_at < ? OR n > ?) AND status != 'running'
+         AND id NOT IN (SELECT run_id FROM discovery_changesets WHERE status IN ('draft', 'applying', 'partial') AND run_id IS NOT NULL)`
+    )
+    .all(RUNS_KEEP, since, RUNS_MAX);
   const del = db.transaction((ids) => {
     for (const { id } of ids) {
       db.prepare('DELETE FROM discovery_run_jobs WHERE run_id = ?').run(id);
@@ -483,4 +494,4 @@ function reportToCsv(report) {
 
 svc.onJobsFinished((jobIds) => jobIds.forEach(onJobFinished));
 
-module.exports = { startRun, getRun, listRuns, cancelRun, buildReport, reportToCsv, onJobFinished, finishRunIfComplete, csvCell };
+module.exports = { startRun, getRun, listRuns, cancelRun, buildReport, reportToCsv, onJobFinished, finishRunIfComplete, csvCell, pruneRuns };
diff --git a/backend/modules/discovery/schedule.calc.js b/backend/modules/discovery/schedule.calc.js
new file mode 100644
index 0000000..d3545eb
--- /dev/null
+++ b/backend/modules/discovery/schedule.calc.js
@@ -0,0 +1,67 @@
+/**
+ * Phase 6: when a site's schedule runs next. Pure functions (no DB), in the server's local time zone.
+ *
+ * schedule = { mode: 'daily' | 'weekly' | 'interval', time: 'HH:MM', weekdays: [0..6] (0 = Sunday),
+ *              intervalHours: 1..168 }
+ */
+const MODES = ['daily', 'weekly', 'interval'];
+const H = 3600 * 1000;
+
+function parseTime(t) {
+  const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || '').trim());
+  if (!m) return null;
+  const h = Number(m[1]), mi = Number(m[2]);
+  if (h > 23 || mi > 59) return null;
+  return { h, mi };
+}
+
+/** normalized copy, or throws a message for the user */
+function normalize(input = {}) {
+  const mode = MODES.includes(input.mode) ? input.mode : 'daily';
+  const out = { mode, time: '02:00', weekdays: [], intervalHours: 24 };
+  if (mode !== 'interval') {
+    const t = parseTime(input.time ?? '02:00');
+    if (!t) throw new Error('Time must be HH:MM (00:00 to 23:59)');
+    out.time = `${String(t.h).padStart(2, '0')}:${String(t.mi).padStart(2, '0')}`;
+  }
+  if (mode === 'weekly') {
+    const days = [...new Set((Array.isArray(input.weekdays) ? input.weekdays : []).map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort();
+    if (!days.length) throw new Error('Pick at least one day of the week');
+    out.weekdays = days;
+  }
+  if (mode === 'interval') {
+    const n = Number(input.intervalHours);
+    if (!Number.isInteger(n) || n < 1 || n > 168) throw new Error('Interval must be 1 to 168 hours');
+    out.intervalHours = n;
+  }
+  return out;
+}
+
+/**
+ * next run strictly after `from` (ms)
+ * interval: lastRunAt + N hours, never in the past (a missed run happens once, at `from`)
+ */
+function nextRun(s, from = Date.now(), lastRunAt = null) {
+  if (s.mode === 'interval') {
+    const due = (lastRunAt || from) + s.intervalHours * H;
+    return due > from ? due : from + 60 * 1000;
+  }
+  const t = parseTime(s.time) || { h: 2, mi: 0 };
+  const d = new Date(from);
+  for (let i = 0; i <= 8; i++) {
+    const c = new Date(d.getFullYear(), d.getMonth(), d.getDate() + i, t.h, t.mi, 0, 0);
+    if (c.getTime() <= from) continue;
+    if (s.mode === 'weekly' && !s.weekdays.includes(c.getDay())) continue;
+    return c.getTime();
+  }
+  return from + 24 * H; // not reached with a valid schedule
+}
+
+const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
+function describe(s) {
+  if (s.mode === 'interval') return `every ${s.intervalHours} h`;
+  if (s.mode === 'weekly') return `${s.weekdays.map((d) => DAY[d]).join(', ')} at ${s.time}`;
+  return `daily at ${s.time}`;
+}
+
+module.exports = { normalize, nextRun, describe, parseTime, MODES };
diff --git a/backend/modules/discovery/schedule.calc.test.js b/backend/modules/discovery/schedule.calc.test.js
new file mode 100644
index 0000000..b947088
--- /dev/null
+++ b/backend/modules/discovery/schedule.calc.test.js
@@ -0,0 +1,28 @@
+// Phase 6: schedule times (server local time; this test pins Asia/Tehran, which has no DST since 2022)
+process.env.TZ = 'Asia/Tehran';
+const { normalize, nextRun, describe } = require('./schedule.calc');
+let pass = 0, fail = 0;
+const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  PASS ${n}`); } else { fail++; console.log(`  FAIL ${n} ${JSON.stringify(x)}`); } };
+const at = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi).getTime();
+const fmt = (ts) => { const d = new Date(ts); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; };
+const daily = normalize({ mode: 'daily', time: '2:30' });
+ok('time normalized', daily.time === '02:30');
+ok('daily: later today', fmt(nextRun(daily, at(2026, 12, 30, 1, 0))) === '2026-12-30 2:30');
+ok('daily: tomorrow when passed', fmt(nextRun(daily, at(2026, 12, 30, 2, 30))) === '2026-12-31 2:30');
+ok('daily: across month/year', fmt(nextRun(daily, at(2026, 12, 31, 3, 0))) === '2027-1-1 2:30');
+const wk = normalize({ mode: 'weekly', time: '23:00', weekdays: [6, 3, 3] }); // Sat, Wed
+ok('weekly: days deduped/sorted', JSON.stringify(wk.weekdays) === '[3,6]');
+// 2026-12-30 is a Wednesday
+ok('weekly: same day later', fmt(nextRun(wk, at(2026, 12, 30, 10, 0))) === '2026-12-30 23:00');
+ok('weekly: next listed day', fmt(nextRun(wk, at(2026, 12, 30, 23, 0))) === '2027-1-2 23:00');
+const iv = normalize({ mode: 'interval', intervalHours: 6 });
+ok('interval from last run', nextRun(iv, at(2026, 12, 30, 10, 0), at(2026, 12, 30, 8, 0)) === at(2026, 12, 30, 14, 0));
+ok('interval: missed -> once, soon', nextRun(iv, at(2026, 12, 30, 20, 0), at(2026, 12, 30, 8, 0)) === at(2026, 12, 30, 20, 1));
+ok('interval: never ran -> from now', nextRun(iv, at(2026, 12, 30, 10, 0), null) === at(2026, 12, 30, 16, 0));
+const bad = (fn) => { try { fn(); return false; } catch (_) { return true; } };
+ok('bad time refused', bad(() => normalize({ mode: 'daily', time: '25:00' })));
+ok('weekly without days refused', bad(() => normalize({ mode: 'weekly', time: '01:00', weekdays: [] })));
+ok('interval out of range refused', bad(() => normalize({ mode: 'interval', intervalHours: 0 })) && bad(() => normalize({ mode: 'interval', intervalHours: 200 })));
+ok('describe', describe(wk) === 'Wed, Sat at 23:00' && describe(iv) === 'every 6 h' && describe(daily) === 'daily at 02:30');
+console.log(`${pass} passed, ${fail} failed`);
+process.exit(fail ? 1 : 0);
diff --git a/backend/modules/discovery/schedule.service.js b/backend/modules/discovery/schedule.service.js
new file mode 100644
index 0000000..d73834a
--- /dev/null
+++ b/backend/modules/discovery/schedule.service.js
@@ -0,0 +1,272 @@
+/**
+ * Phase 6: reading each site on a schedule.
+ *
+ *   per site: daily / weekly / every N hours (server time zone), on or off
+ *   a run = an inventory run of the site's targets (requested by "schedule"), then
+ *     - with "write automatic changes": the "Automatic" changes go to NetBox (same rules as
+ *       "Read device now"), the rest stays in Changes for review
+ *     - the site is updated from NetBox, so the topology shows the result
+ *   alerts: devices that could not be read, a schedule that could not run or write, changes to review
+ *
+ * A run missed while TopoForge was down (up to 12 hours late) happens once at start; older ones are
+ * skipped and the next run is planned. One scheduled run per site at a time.
+ */
+const crypto = require('crypto');
+const { db } = require('./discovery.db');
+const svc = require('./discovery.service');
+const inventory = require('./inventory.service');
+const calc = require('./schedule.calc');
+const alerts = require('./alerts.service');
+const { inNetboxStep, applyAutomatic } = require('./autoapply.service');
+const { DiscoveryError } = svc;
+
+const now = () => Date.now();
+const TICK_MS = Number(process.env.TOPOFORGE_SCHEDULE_TICK_MS) || 30 * 1000;
+const CATCH_UP_MS = 12 * 3600 * 1000;
+const READ_TIMEOUT_MS = Number(process.env.TOPOFORGE_SCHEDULE_READ_TIMEOUT_MS) || 3 * 3600 * 1000;
+const POLL_MS = Number(process.env.TOPOFORGE_DEVICE_READ_POLL_MS) || 2000;
+const ACTIVE = ['reading', 'applying', 'refreshing'];
+const USER = { username: 'schedule', role: 'admin', ip: '' };
+const P = (s, d) => { try { return JSON.parse(s); } catch (_) { return d; } };
+
+const scheduleOf = (r) => ({ mode: r.mode, time: r.time, weekdays: P(r.weekdays, []), intervalHours: r.interval_hours });
+
+function runToPublic(r) {
+  return r && {
+    id: r.id,
+    siteId: r.site_id,
+    runId: r.run_id,
+    changesetId: r.changeset_id,
+    trigger: r.trigger,
+    status: r.status,
+    message: r.step_message,
+    targets: r.targets,
+    readOk: r.read_ok,
+    readFailed: r.read_failed,
+    applied: r.applied,
+    failed: r.failed,
+    toReview: r.to_review,
+    warn: r.warn,
+    error: r.error,
+    createdAt: r.created_at,
+    finishedAt: r.finished_at
+  };
+}
+
+function lastRun(siteId) {
+  return runToPublic(db.prepare('SELECT * FROM discovery_schedule_runs WHERE site_id = ? ORDER BY created_at DESC LIMIT 1').get(siteId));
+}
+
+function toPublic(site, r) {
+  const targets = db.prepare('SELECT COUNT(*) AS c, SUM(enabled AND (credential_id IS NOT NULL OR snmp_credential_id IS NOT NULL)) AS ready FROM discovery_targets WHERE site_id = ?').get(site.id);
+  const s = r ? scheduleOf(r) : { mode: 'daily', time: '02:00', weekdays: [], intervalHours: 24 };
+  return {
+    siteId: site.id,
+    siteName: site.name,
+    enabled: Boolean(r?.enabled),
+    ...s,
+    writeAuto: r ? Boolean(r.write_auto) : true,
+    description: calc.describe(s),
+    nextRunAt: r?.enabled ? r.next_run_at : null,
+    lastRunAt: r?.last_run_at || null,
+    updatedBy: r?.updated_by || '',
+    targets: targets.c || 0,
+    readyTargets: targets.ready || 0,
+    last: lastRun(site.id)
+  };
+}
+
+function list() {
+  const sites = db.prepare('SELECT id, name FROM sites ORDER BY name COLLATE NOCASE').all();
+  const rows = new Map(db.prepare('SELECT * FROM discovery_schedules').all().map((r) => [r.site_id, r]));
+  return {
+    schedules: sites.map((s) => toPublic(s, rows.get(s.id))),
+    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'server time',
+    serverTime: now()
+  };
+}
+
+function update(siteId, body = {}, username = '') {
+  const site = db.prepare('SELECT id, name FROM sites WHERE id = ?').get(String(siteId));
+  if (!site) throw new DiscoveryError('Site not found', 404);
+  const cur = db.prepare('SELECT * FROM discovery_schedules WHERE site_id = ?').get(site.id);
+  let s;
+  try {
+    s = calc.normalize({ ...(cur ? scheduleOf(cur) : {}), ...body });
+  } catch (err) {
+    throw new DiscoveryError(err.message);
+  }
+  const enabled = body.enabled !== undefined ? Boolean(body.enabled) : Boolean(cur?.enabled);
+  const writeAuto = body.writeAuto !== undefined ? Boolean(body.writeAuto) : cur ? Boolean(cur.write_auto) : true;
+  const t = now();
+  const next = enabled ? calc.nextRun(s, t, cur?.last_run_at || null) : null;
+  db.prepare(
+    `INSERT INTO discovery_schedules (site_id, enabled, mode, time, weekdays, interval_hours, write_auto, next_run_at, last_run_at, updated_by, created_at, updated_at)
+     VALUES (@site, @en, @mode, @time, @wd, @ih, @wa, @next, NULL, @by, @t, @t)
+     ON CONFLICT(site_id) DO UPDATE SET enabled = @en, mode = @mode, time = @time, weekdays = @wd, interval_hours = @ih,
+       write_auto = @wa, next_run_at = @next, updated_by = @by, updated_at = @t`
+  ).run({ site: site.id, en: enabled ? 1 : 0, mode: s.mode, time: s.time, wd: JSON.stringify(s.weekdays), ih: s.intervalHours, wa: writeAuto ? 1 : 0, next, by: username || '', t });
+  if (!enabled) alerts.resolve(`schedule:${site.id}`);
+  return toPublic(site, db.prepare('SELECT * FROM discovery_schedules WHERE site_id = ?').get(site.id));
+}
+
+function history(siteId, limit = 20) {
+  return db.prepare('SELECT * FROM discovery_schedule_runs WHERE site_id = ? ORDER BY created_at DESC LIMIT ?').all(String(siteId), Math.min(100, Number(limit) || 20)).map(runToPublic);
+}
+
+/** running scheduled runs (activity bar) and the ones that finished in the last 15 minutes */
+function recentRuns() {
+  const since = now() - 15 * 60 * 1000;
+  return db
+    .prepare(
+      `SELECT r.*, s.name AS site_name FROM discovery_schedule_runs r LEFT JOIN sites s ON s.id = r.site_id
+       WHERE r.status IN ('reading', 'applying', 'refreshing') OR COALESCE(r.finished_at, r.created_at) >= ?
+       ORDER BY r.created_at DESC LIMIT 10`
+    )
+    .all(since)
+    .map((r) => ({ ...runToPublic(r), siteName: r.site_name || r.site_id }));
+}
+
+// ------------------------------------------------------------------ running
+const setRun = (id, fields) => {
+  const keys = Object.keys(fields);
+  db.prepare(`UPDATE discovery_schedule_runs SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => fields[k]), now(), id);
+};
+
+/** start the scheduled run of a site now (the schedule, a catch-up, or "Run now") */
+function runSite(siteId, trigger = 'schedule', username = '') {
+  const site = db.prepare('SELECT id, name, netboxSiteId, netboxSiteSlug FROM sites WHERE id = ?').get(String(siteId));
+  if (!site) throw new DiscoveryError('Site not found', 404);
+  const active = db.prepare(`SELECT * FROM discovery_schedule_runs WHERE site_id = ? AND status IN (${ACTIVE.map(() => '?').join(',')})`).get(site.id, ...ACTIVE);
+  if (active) {
+    if (trigger === 'manual') throw new DiscoveryError(`A scheduled run of ${site.name} is still going`, 409);
+    return runToPublic(active);
+  }
+  const sched = db.prepare('SELECT * FROM discovery_schedules WHERE site_id = ?').get(site.id);
+  const writeAuto = sched ? Boolean(sched.write_auto) : true;
+  const id = crypto.randomUUID();
+  const t = now();
+  db.prepare(
+    `INSERT INTO discovery_schedule_runs (id, site_id, trigger, status, step_message, created_at, updated_at) VALUES (?, ?, ?, 'reading', 'Starting…', ?, ?)`
+  ).run(id, site.id, trigger === 'manual' ? `manual:${username}` : trigger, t, t);
+  if (sched) db.prepare('UPDATE discovery_schedules SET last_run_at = ? WHERE site_id = ?').run(t, site.id);
+
+  let run;
+  try {
+    if (!svc.collectorsOnline().length) throw new DiscoveryError('No collector is online: start topoforge-collector', 409);
+    run = inventory.startRun({ scope: 'site', siteId: site.id }, USER.username);
+  } catch (err) {
+    setRun(id, { status: 'skipped', error: err.message, step_message: '', finished_at: now() });
+    alerts.raise(`schedule:${site.id}`, { kind: 'schedule', severity: 'warning', siteId: site.id, title: `Scheduled read of ${site.name} did not run`, detail: err.message });
+    if (trigger === 'manual') throw err;
+    return runToPublic(db.prepare('SELECT * FROM discovery_schedule_runs WHERE id = ?').get(id));
+  }
+  setRun(id, { run_id: run.id, targets: run.total, step_message: `Reading ${run.total} device(s)…` });
+  setImmediate(() => pipeline(id, site, run.id, writeAuto).catch((err) => {
+    console.error('[Discovery] scheduled run', err);
+    setRun(id, { status: 'failed', error: err.message, step_message: '', finished_at: now() });
+    alerts.raise(`schedule:${site.id}`, { kind: 'schedule', severity: 'warning', siteId: site.id, title: `Scheduled read of ${site.name} failed`, detail: err.message });
+  }));
+  return runToPublic(db.prepare('SELECT * FROM discovery_schedule_runs WHERE id = ?').get(id));
+}
+
+const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
+
+async function pipeline(id, site, runId, writeAuto) {
+  // 1. read
+  const until = now() + READ_TIMEOUT_MS;
+  let run;
+  for (;;) {
+    run = inventory.getRun(runId);
+    const p = run.progress || {};
+    setRun(id, { read_ok: p.done || 0, read_failed: p.failed || 0, step_message: `Reading ${(p.done || 0) + (p.failed || 0)}/${run.total}…` });
+    if (run.status !== 'running') break;
+    if (now() > until) {
+      try { inventory.cancelRun(runId); } catch (_) { /* ignore */ }
+      throw new Error(`The read did not finish within ${Math.round(READ_TIMEOUT_MS / 3600000)} hours`);
+    }
+    await sleep(POLL_MS);
+  }
+  const p = run.progress || {};
+  setRun(id, { read_ok: p.done || 0, read_failed: p.failed || 0 });
+  if (!p.done) {
+    setRun(id, { status: 'failed', error: p.cancelled ? 'The read was cancelled' : 'No device could be read', step_message: '', finished_at: now() });
+    alerts.raise(`schedule:${site.id}`, { kind: 'schedule', severity: 'warning', siteId: site.id, title: `Scheduled read of ${site.name}: no device could be read`, detail: 'See the devices in Alerts or Inventory' });
+    return;
+  }
+
+  // 2. NetBox
+  let out = { applied: 0, failed: 0, toReview: 0, warn: '' };
+  if (writeAuto) {
+    setRun(id, { status: 'applying', step_message: 'Comparing with NetBox…' });
+    try {
+      out = await inNetboxStep(() => applyAutomatic(runId, USER, { onStep: (m) => setRun(id, { step_message: m }) }));
+    } catch (err) {
+      out = { applied: 0, failed: 0, toReview: 0, warn: `NetBox changes: ${err.message}` };
+    }
+    setRun(id, { applied: out.applied || 0, failed: out.failed || 0, to_review: out.toReview || 0, warn: out.warn || '', changeset_id: out.changesetId || null });
+  }
+
+  // 3. topology
+  let refreshWarn = '';
+  if (site.netboxSiteId || site.netboxSiteSlug) {
+    setRun(id, { status: 'refreshing', step_message: 'Updating the topology from NetBox…' });
+    try {
+      await require('../../routes/netbox.routes').performSiteNetboxSync(site.id, { trigger: 'schedule', by: 'schedule', device: '' });
+    } catch (err) {
+      refreshWarn = `Topology not updated: ${err.message}`;
+    }
+  }
+  const warn = [out.warn, refreshWarn].filter(Boolean).join(' · ');
+  setRun(id, { status: 'done', warn, step_message: '', finished_at: now() });
+
+  // alerts
+  if (warn) alerts.raise(`schedule:${site.id}`, { kind: 'schedule', severity: 'warning', siteId: site.id, title: `Scheduled read of ${site.name}: not everything was done`, detail: warn });
+  else alerts.resolve(`schedule:${site.id}`);
+  if (writeAuto) {
+    if (out.toReview) {
+      alerts.raise(`review:${site.id}`, { kind: 'review', severity: 'info', siteId: site.id, title: `${out.toReview} change(s) for ${site.name} wait for review`, detail: 'Device Discovery › Changes: approve or reject them', count: out.toReview });
+    } else if (!out.warn) {
+      alerts.resolve(`review:${site.id}`);
+    }
+  }
+}
+
+// ------------------------------------------------------------------ the clock
+let timer = null;
+function tick({ startup = false } = {}) {
+  const t = now();
+  const due = db.prepare('SELECT * FROM discovery_schedules WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?').all(t);
+  for (const r of due) {
+    const s = scheduleOf(r);
+    const late = t - r.next_run_at;
+    const next = calc.nextRun(s, t, s.mode === 'interval' ? t : r.last_run_at);
+    db.prepare('UPDATE discovery_schedules SET next_run_at = ? WHERE site_id = ?').run(next, r.site_id);
+    if (late > CATCH_UP_MS) {
+      // TopoForge was down far past this run: do not read everything at once at start
+      const site = db.prepare('SELECT name FROM sites WHERE id = ?').get(r.site_id);
+      if (!site) continue;
+      db.prepare(
+        `INSERT INTO discovery_schedule_runs (id, site_id, trigger, status, error, created_at, updated_at, finished_at) VALUES (?, ?, 'schedule', 'skipped', ?, ?, ?, ?)`
+      ).run(crypto.randomUUID(), r.site_id, `Missed (TopoForge was not running at ${new Date(r.next_run_at).toLocaleString()})`, t, t, t);
+      continue;
+    }
+    try {
+      runSite(r.site_id, startup && late > 2 * TICK_MS ? 'catch-up' : 'schedule');
+    } catch (err) {
+      console.error('[Discovery] schedule', r.site_id, err.message);
+    }
+  }
+}
+
+function start() {
+  if (timer) return;
+  // schedules of deleted sites
+  db.prepare('DELETE FROM discovery_schedules WHERE site_id NOT IN (SELECT id FROM sites)').run();
+  const first = setTimeout(() => { try { tick({ startup: true }); } catch (err) { console.error('[Discovery] schedule tick', err); } }, 15 * 1000);
+  first.unref?.();
+  timer = setInterval(() => { try { tick(); } catch (err) { console.error('[Discovery] schedule tick', err); } }, TICK_MS);
+  timer.unref?.();
+}
+
+module.exports = { list, update, history, runSite, recentRuns, tick, start };
diff --git a/backend/services/siteSync.service.js b/backend/services/siteSync.service.js
index a6e286d..86d8b8d 100644
--- a/backend/services/siteSync.service.js
+++ b/backend/services/siteSync.service.js
@@ -15,7 +15,7 @@ db.exec(`
     lastOkAt INTEGER,        -- last attempt that worked
     ok INTEGER,
     error TEXT DEFAULT '',
-    trigger TEXT DEFAULT '', -- auto | manual | device | read
+    trigger TEXT DEFAULT '', -- auto | manual | device | read | schedule
     byUser TEXT DEFAULT '',
     device TEXT DEFAULT '',  -- device name for device-started syncs
     durationMs INTEGER,
@@ -96,8 +96,8 @@ function recentForActivity() {
   return db
     .prepare(
       `SELECT s.*, sites.name AS siteName FROM site_sync_status s LEFT JOIN sites ON sites.id = s.siteId
-       WHERE (s.runningSince IS NOT NULL AND s.trigger NOT IN ('auto', 'read'))
-          OR (s.lastAt >= ? AND (s.trigger NOT IN ('auto', 'read') OR s.ok = 0))`
+       WHERE (s.runningSince IS NOT NULL AND s.trigger NOT IN ('auto', 'read', 'schedule'))
+          OR (s.lastAt >= ? AND (s.trigger NOT IN ('auto', 'read', 'schedule') OR s.ok = 0))`
     )
     .all(since)
     .map((r) => ({ ...toPublic(r), siteName: r.siteName || r.siteId }));
diff --git a/frontend/src/App.jsx b/frontend/src/App.jsx
index 91277bf..b7cbd3e 100644
--- a/frontend/src/App.jsx
+++ b/frontend/src/App.jsx
@@ -1886,6 +1886,10 @@ export default function App() {
           await topology.syncActiveSiteWithNetbox();
           undoRedo.clearSiteHistory(activeSiteId);
         }}
+        onOpenAlerts={() => {
+          setDiscoveryTab((t) => ({ tab: 'alerts', key: t.key + 1 }));
+          setDiscoveryModalOpen(true);
+        }}
         onCopyDeepLink={handleCopyDeepLink}
         onOpenQuickSearch={() => setShowQuickSearch(true)}
         onOpenMultiSiteOverview={() => setShowMultiSiteOverview(true)}
diff --git a/frontend/src/components/canvas/SiteSyncStatus.jsx b/frontend/src/components/canvas/SiteSyncStatus.jsx
index d786eea..e96d21f 100644
--- a/frontend/src/components/canvas/SiteSyncStatus.jsx
+++ b/frontend/src/components/canvas/SiteSyncStatus.jsx
@@ -21,6 +21,7 @@ const how = (st) => {
     case 'manual': return st.by ? `Sync by ${st.by}` : 'Sync';
     case 'device': return `Refresh of ${st.device || 'a device'}${st.by ? ` by ${st.by}` : ''}`;
     case 'read': return `after reading ${st.device || 'a device'}`;
+    case 'schedule': return 'after the scheduled read';
     default: return '';
   }
 };
diff --git a/frontend/src/components/layout/ActivityBar.jsx b/frontend/src/components/layout/ActivityBar.jsx
index 32a6e83..21c6cc6 100644
--- a/frontend/src/components/layout/ActivityBar.jsx
+++ b/frontend/src/components/layout/ActivityBar.jsx
@@ -1,5 +1,5 @@
 import React, { useEffect, useMemo, useRef, useState } from 'react';
-import { Activity, Loader2, CheckCircle2, AlertTriangle, X, ChevronDown, ChevronUp, Upload, ClipboardList, Radar, ScanLine, RefreshCw } from 'lucide-react';
+import { Activity, Loader2, CheckCircle2, AlertTriangle, X, ChevronDown, ChevronUp, Upload, ClipboardList, Radar, ScanLine, RefreshCw, CalendarClock } from 'lucide-react';
 import { apiFetch } from '../../api/client';
 import { summaryText } from '../canvas/SiteSyncStatus';
 
@@ -82,6 +82,25 @@ function toItems(a) {
       at: d.finishedAt || d.updatedAt
     });
   }
+  for (const s of a.scheduleRuns || []) {
+    const active = ['reading', 'applying', 'refreshing'].includes(s.status);
+    const parts = [`${s.readOk}/${s.targets} read`];
+    if (s.readFailed) parts.push(`${s.readFailed} failed`);
+    if (s.applied) parts.push(`${s.applied} written to NetBox`);
+    if (s.toReview) parts.push(`${s.toReview} to review`);
+    items.push({
+      id: `sched:${s.id}`,
+      tab: 'schedules',
+      icon: CalendarClock,
+      active,
+      ok: s.status === 'done' && !s.warn && !s.readFailed,
+      title: `Scheduled read · ${s.siteName}`,
+      detail: active ? s.message : ['failed', 'skipped'].includes(s.status) ? s.error : [parts.join(' · '), s.warn].filter(Boolean).join(' · '),
+      warn: ['failed', 'skipped'].includes(s.status) || Boolean(s.warn) || s.readFailed > 0,
+      pct: active && s.targets && s.status === 'reading' ? Math.round(((s.readOk + s.readFailed) / s.targets) * 100) : null,
+      at: s.finishedAt || s.createdAt
+    });
+  }
   for (const s of a.siteSyncs || []) {
     items.push({
       id: `site:${s.siteId}:${s.lastAt || s.runningSince}`,
@@ -104,10 +123,12 @@ function finishedNow(prev, next) {
   if (!prev) return false;
   const wasActive = new Set([
     ...(prev.deviceReads || []).filter((d) => ['reading', 'applying', 'refreshing'].includes(d.status)).map((d) => `r:${d.id}`),
-    ...(prev.siteSyncs || []).filter((s) => s.running).map((s) => `s:${s.siteId}`)
+    ...(prev.siteSyncs || []).filter((s) => s.running).map((s) => `s:${s.siteId}`),
+    ...(prev.scheduleRuns || []).filter((s) => ['reading', 'applying', 'refreshing'].includes(s.status)).map((s) => `c:${s.id}`)
   ]);
   if (!wasActive.size) return false;
   return (next.deviceReads || []).some((d) => wasActive.has(`r:${d.id}`) && !['reading', 'applying', 'refreshing'].includes(d.status))
+    || (next.scheduleRuns || []).some((s) => wasActive.has(`c:${s.id}`) && !['reading', 'applying', 'refreshing'].includes(s.status))
     || (next.siteSyncs || []).some((s) => wasActive.has(`s:${s.siteId}`) && !s.running)
     || [...wasActive].some((k) => k.startsWith('s:') && !(next.siteSyncs || []).some((s) => `s:${s.siteId}` === k));
 }
diff --git a/frontend/src/components/layout/AlertsBell.jsx b/frontend/src/components/layout/AlertsBell.jsx
new file mode 100644
index 0000000..2da4691
--- /dev/null
+++ b/frontend/src/components/layout/AlertsBell.jsx
@@ -0,0 +1,50 @@
+import React, { useEffect, useRef, useState } from 'react';
+import { Bell } from 'lucide-react';
+import { apiFetch } from '../../api/client';
+
+// Phase 6: open Device Discovery alerts, in the top bar (admins)
+export default function AlertsBell({ onOpen }) {
+  const [sum, setSum] = useState(null);
+  const timer = useRef(null);
+  useEffect(() => {
+    let alive = true;
+    const load = async () => {
+      try {
+        const r = await apiFetch('/discovery/alerts/summary');
+        if (r.ok && alive) setSum(await r.json());
+      } catch (_) {
+        /* offline */
+      }
+    };
+    load();
+    timer.current = setInterval(load, 30000);
+    const now = () => load();
+    window.addEventListener('topoforge:alerts', now);
+    window.addEventListener('topoforge:topology-changed', now);
+    return () => {
+      alive = false;
+      clearInterval(timer.current);
+      window.removeEventListener('topoforge:alerts', now);
+      window.removeEventListener('topoforge:topology-changed', now);
+    };
+  }, []);
+  const n = sum?.open || 0;
+  const s = sum?.bySeverity || {};
+  const tone = s.error ? 'bg-red-500 text-white' : s.warning ? 'bg-amber-400 text-black' : 'bg-sky-500 text-white';
+  return (
+    <button
+      type="button"
+      onClick={onOpen}
+      className="relative flex items-center px-2 py-1.5 bg-[#1e1e1e] hover:bg-neutral-800 border border-neutral-800 rounded-lg text-neutral-300 hover:text-white transition-colors"
+      title={n ? `${n} open alert(s): ${s.error || 0} error, ${s.warning || 0} warning, ${s.info || 0} info` : 'Device Discovery alerts: none open'}
+      data-testid="alerts-bell"
+    >
+      <Bell className={`w-3.5 h-3.5 ${n ? '' : 'text-neutral-500'}`} />
+      {n > 0 && (
+        <span className={`absolute -top-1.5 -right-1.5 min-w-[16px] h-4 px-1 rounded-full text-[10px] font-bold leading-4 text-center ${tone}`} data-testid="alerts-count">
+          {n > 99 ? '99+' : n}
+        </span>
+      )}
+    </button>
+  );
+}
diff --git a/frontend/src/components/layout/Navbar.jsx b/frontend/src/components/layout/Navbar.jsx
index ec96802..68ac26b 100644
--- a/frontend/src/components/layout/Navbar.jsx
+++ b/frontend/src/components/layout/Navbar.jsx
@@ -1,4 +1,5 @@
 import React, { useState, useRef, useEffect } from 'react';
+import AlertsBell from './AlertsBell';
 import {
   Network,
   PanelLeft,
@@ -47,6 +48,7 @@ export default function Navbar({
   netboxSyncing,
   onOpenNetbox,
   onSyncNetbox,
+  onOpenAlerts,
   zabbixData,
   onOpenZabbix,
   onCopyDeepLink,
@@ -244,6 +246,9 @@ export default function Navbar({
 
       {/* Right: Quick Search, NetBox & Share, Unified Export/Import & User Profile */}
       <div className="flex items-center gap-2 shrink-0">
+        {/* Phase 6: Device Discovery alerts */}
+        {isAdmin && onOpenAlerts && <AlertsBell onOpen={onOpenAlerts} />}
+
         {/* Quick Search (Ctrl+K) */}
         <button
           onClick={onOpenQuickSearch}
diff --git a/frontend/src/components/modals/AlertsTab.jsx b/frontend/src/components/modals/AlertsTab.jsx
new file mode 100644
index 0000000..55b6393
--- /dev/null
+++ b/frontend/src/components/modals/AlertsTab.jsx
@@ -0,0 +1,121 @@
+import React, { useCallback, useEffect, useState } from 'react';
+import { Bell, AlertTriangle, AlertOctagon, Info, Check, CheckCheck, Loader2, RefreshCw } from 'lucide-react';
+import { apiFetch } from '../../api/client';
+
+// Phase 6: alerts of Device Discovery (in TopoForge only)
+
+const btn = 'flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-40';
+const btnGrey = `${btn} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`;
+const inputCls = 'px-2 py-1 rounded-lg bg-[#1b1b1e] border border-neutral-700 text-xs text-neutral-100 focus:outline-none focus:border-violet-500';
+
+async function api(path, options = {}) {
+  const resp = await apiFetch(`/discovery${path}`, { ...options, body: options.body ? JSON.stringify(options.body) : undefined });
+  const data = await resp.json().catch(() => ({}));
+  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
+  return data;
+}
+
+export const pokeAlerts = () => window.dispatchEvent(new Event('topoforge:alerts'));
+
+const SEV = {
+  error: { Icon: AlertOctagon, cls: 'text-red-400', row: 'border-l-red-500' },
+  warning: { Icon: AlertTriangle, cls: 'text-amber-300', row: 'border-l-amber-400' },
+  info: { Icon: Info, cls: 'text-sky-300', row: 'border-l-sky-400' }
+};
+// where to go to act on an alert
+const TAB = { read_failed: 'targets', stale: 'targets', schedule: 'schedules', review: 'changes', new_devices: 'newdevices' };
+const KIND = { read_failed: 'Read failed', stale: 'Stale', schedule: 'Schedule', review: 'To review', new_devices: 'New devices' };
+const when = (ts) => (ts ? new Date(ts).toLocaleString() : '-');
+
+export default function AlertsTab({ onToast, onGo }) {
+  const [status, setStatus] = useState('active');
+  const [rows, setRows] = useState(null);
+  const [busy, setBusy] = useState(false);
+
+  const load = useCallback(() => api(`/alerts?status=${status}`).then(setRows).catch((err) => onToast?.(err.message, 'error')), [status, onToast]);
+  useEffect(() => {
+    setRows(null);
+    load();
+    const t = setInterval(load, 10000);
+    return () => clearInterval(t);
+  }, [load]);
+
+  const act = async (fn) => {
+    setBusy(true);
+    try {
+      await fn();
+      pokeAlerts();
+      await load();
+    } catch (err) {
+      onToast?.(err.message, 'error');
+    } finally {
+      setBusy(false);
+    }
+  };
+  const openCount = (rows || []).filter((r) => r.status === 'open').length;
+
+  return (
+    <div className="text-xs" data-testid="alerts-tab">
+      <div className="flex flex-wrap items-center gap-2 mb-3">
+        <Bell className="w-4 h-4 text-violet-300" />
+        <select className={inputCls} value={status} onChange={(e) => setStatus(e.target.value)} data-testid="alerts-filter">
+          <option value="active">Active (open + acknowledged)</option>
+          <option value="open">Open</option>
+          <option value="acknowledged">Acknowledged</option>
+          <option value="resolved">Resolved</option>
+          <option value="all">All</option>
+        </select>
+        <button type="button" className={btnGrey} disabled={busy} onClick={() => act(() => api('/alerts/check', { method: 'POST' }))} title="Check stale devices and the new-devices inbox now">
+          <RefreshCw className="w-3.5 h-3.5" />Check now
+        </button>
+        <button type="button" className={`${btnGrey} ml-auto`} disabled={busy || !openCount} onClick={() => act(() => api('/alerts/ack-all', { method: 'POST' }))} data-testid="alerts-ack-all">
+          <CheckCheck className="w-3.5 h-3.5" />Acknowledge all
+        </button>
+      </div>
+      <p className="text-neutral-500 mb-3">
+        Alerts close by themselves when the cause is gone (the device is read again, the inbox is empty, nothing waits for review).
+        Acknowledge hides an alert from the counter until there is more of it.
+      </p>
+      {!rows ? (
+        <Loader2 className="w-4 h-4 animate-spin text-neutral-500" />
+      ) : !rows.length ? (
+        <div className="text-neutral-500 py-6 text-center" data-testid="alerts-empty">No alerts</div>
+      ) : (
+        <div className="space-y-1.5">
+          {rows.map((a) => {
+            const s = SEV[a.severity] || SEV.info;
+            return (
+              <div key={a.id} className={`flex items-start gap-2.5 px-3 py-2 rounded-lg bg-[#1b1b1e] border border-neutral-800 border-l-2 ${s.row} ${a.status !== 'open' ? 'opacity-60' : ''}`} data-testid="alert-row">
+                <s.Icon className={`w-4 h-4 mt-0.5 shrink-0 ${s.cls}`} />
+                <div className="flex-1 min-w-0">
+                  <div className="flex flex-wrap items-center gap-x-2">
+                    <span className="text-neutral-100 font-medium">{a.title}</span>
+                    <span className="text-[10px] uppercase tracking-wider text-neutral-500">{KIND[a.kind] || a.kind}</span>
+                    {a.siteName && <span className="text-[10px] text-neutral-400">{a.siteName}</span>}
+                    {a.count > 1 && a.kind === 'read_failed' && <span className="text-[10px] text-red-300">{a.count}×</span>}
+                  </div>
+                  {a.detail && <div className="text-neutral-400 break-words">{a.detail}</div>}
+                  <div className="text-[10px] text-neutral-600 mt-0.5">
+                    since {when(a.firstAt)}{a.lastAt !== a.firstAt ? ` · last ${when(a.lastAt)}` : ''}
+                    {a.ackedAt ? ` · acknowledged by ${a.ackedBy || '?'}` : ''}
+                    {a.resolvedAt ? ` · resolved ${when(a.resolvedAt)}` : ''}
+                  </div>
+                </div>
+                <div className="flex gap-1.5 shrink-0">
+                  {TAB[a.kind] && onGo && (
+                    <button type="button" className={btnGrey} onClick={() => onGo(TAB[a.kind])}>Open</button>
+                  )}
+                  {a.status === 'open' && (
+                    <button type="button" className={btnGrey} disabled={busy} onClick={() => act(() => api(`/alerts/${a.id}/ack`, { method: 'POST' }))} data-testid="alert-ack">
+                      <Check className="w-3.5 h-3.5" />Acknowledge
+                    </button>
+                  )}
+                </div>
+              </div>
+            );
+          })}
+        </div>
+      )}
+    </div>
+  );
+}
diff --git a/frontend/src/components/modals/DiscoveryModal.jsx b/frontend/src/components/modals/DiscoveryModal.jsx
index 4142430..1e997a3 100644
--- a/frontend/src/components/modals/DiscoveryModal.jsx
+++ b/frontend/src/components/modals/DiscoveryModal.jsx
@@ -22,12 +22,16 @@ import {
   Check,
   Wand2,
   ChevronDown,
-  ChevronRight
+  ChevronRight,
+  CalendarClock,
+  Bell
 } from 'lucide-react';
 import { apiFetch } from '../../api/client';
 import InventoryTab from './InventoryTab';
 import ChangesTab from './ChangesTab';
 import NewDevicesTab from './NewDevicesTab';
+import SchedulesTab from './SchedulesTab';
+import AlertsTab from './AlertsTab';
 
 const KIND_LABELS = { ssh: 'SSH', snmp_v2c: 'SNMP v2c', snmp_v3: 'SNMP v3', api_token: 'API token' };
 const DRIVER_LABELS = {
@@ -741,6 +745,7 @@ export default function DiscoveryModal({ isOpen, onClose, activeSite, onToast, i
   const [credentials, setCredentials] = useState([]);
   const [targets, setTargets] = useState([]);
   const [status, setStatus] = useState(null);
+  const [alertSum, setAlertSum] = useState(null);
 
   const reload = useCallback(async () => {
     try {
@@ -756,8 +761,17 @@ export default function DiscoveryModal({ isOpen, onClose, activeSite, onToast, i
   useEffect(() => {
     if (!isOpen) return undefined;
     reload();
-    const id = setInterval(() => api('/status').then(setStatus).catch(() => {}), 10000);
-    return () => clearInterval(id);
+    const sum = () => api('/alerts/summary').then(setAlertSum).catch(() => {});
+    sum();
+    const id = setInterval(() => {
+      api('/status').then(setStatus).catch(() => {});
+      sum();
+    }, 10000);
+    window.addEventListener('topoforge:alerts', sum);
+    return () => {
+      clearInterval(id);
+      window.removeEventListener('topoforge:alerts', sum);
+    };
   }, [isOpen, reload]);
 
   if (!isOpen) return null;
@@ -794,7 +808,9 @@ export default function DiscoveryModal({ isOpen, onClose, activeSite, onToast, i
             ['credentials', `Credentials (${credentials.length})`, KeyRound],
             ['inventory', 'Inventory', ClipboardList],
             ['changes', 'Changes', GitPullRequestArrow],
-            ['newdevices', 'New devices', PackagePlus]
+            ['newdevices', 'New devices', PackagePlus],
+            ['schedules', 'Schedules', CalendarClock],
+            ['alerts', `Alerts${alertSum?.open ? ` (${alertSum.open})` : ''}`, Bell]
           ].map(([key, label, Icon]) => (
             <button
               key={key}
@@ -826,6 +842,8 @@ export default function DiscoveryModal({ isOpen, onClose, activeSite, onToast, i
             />
           )}
           {tab === 'changes' && <ChangesTab onToast={onToast} focusId={focusChangeset} />}
+          {tab === 'schedules' && <SchedulesTab onToast={onToast} />}
+          {tab === 'alerts' && <AlertsTab onToast={onToast} onGo={setTab} />}
           {tab === 'newdevices' && (
             <NewDevicesTab
               credentials={credentials}
diff --git a/frontend/src/components/modals/SchedulesTab.jsx b/frontend/src/components/modals/SchedulesTab.jsx
new file mode 100644
index 0000000..3a0505a
--- /dev/null
+++ b/frontend/src/components/modals/SchedulesTab.jsx
@@ -0,0 +1,282 @@
+import React, { useCallback, useEffect, useState } from 'react';
+import { CalendarClock, Play, Save, Loader2, CheckCircle2, AlertTriangle, Clock, ChevronDown, ChevronRight, Settings2 } from 'lucide-react';
+import { apiFetch } from '../../api/client';
+
+// Phase 6: read each site on a schedule; automation settings (stale, retention)
+
+const inputCls = 'px-2 py-1 rounded-lg bg-[#1b1b1e] border border-neutral-700 text-xs text-neutral-100 focus:outline-none focus:border-violet-500 disabled:opacity-40';
+const btn = 'flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-40';
+const btnGrey = `${btn} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`;
+const btnViolet = `${btn} bg-violet-600 hover:bg-violet-500 text-white`;
+const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
+const ACTIVE = ['reading', 'applying', 'refreshing'];
+
+async function api(path, options = {}) {
+  const resp = await apiFetch(`/discovery${path}`, { ...options, body: options.body ? JSON.stringify(options.body) : undefined });
+  const data = await resp.json().catch(() => ({}));
+  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
+  return data;
+}
+
+const when = (ts) => (ts ? new Date(ts).toLocaleString() : '-');
+
+function lastText(l) {
+  if (!l) return null;
+  if (ACTIVE.includes(l.status)) return l.message || l.status;
+  if (l.status === 'skipped' || l.status === 'failed') return l.error || l.status;
+  const parts = [`${l.readOk}/${l.targets} read`];
+  if (l.readFailed) parts.push(`${l.readFailed} failed`);
+  if (l.applied) parts.push(`${l.applied} written`);
+  if (l.toReview) parts.push(`${l.toReview} to review`);
+  return [parts.join(' · '), l.warn].filter(Boolean).join(' · ');
+}
+
+function LastBadge({ l }) {
+  if (!l) return <span className="text-neutral-600">never</span>;
+  const active = ACTIVE.includes(l.status);
+  const bad = ['failed', 'skipped'].includes(l.status);
+  const warn = !bad && (l.warn || l.readFailed);
+  return (
+    <div className="min-w-0" data-testid="schedule-last">
+      <div className="flex items-center gap-1">
+        {active ? <Loader2 className="w-3 h-3 animate-spin text-violet-300" /> : bad ? <AlertTriangle className="w-3 h-3 text-red-400" /> : warn ? <AlertTriangle className="w-3 h-3 text-amber-300" /> : <CheckCircle2 className="w-3 h-3 text-emerald-400" />}
+        <span className="text-neutral-300">{active ? 'running' : l.status}</span>
+        <span className="text-neutral-500">· {when(l.finishedAt || l.createdAt)}</span>
+      </div>
+      <div className={`truncate ${bad ? 'text-red-300' : warn ? 'text-amber-200' : 'text-neutral-500'}`} title={lastText(l)}>{lastText(l)}</div>
+    </div>
+  );
+}
+
+function Row({ s, onSaved, onToast }) {
+  const [d, setD] = useState(s);
+  const [busy, setBusy] = useState(false);
+  const [open, setOpen] = useState(false);
+  const [hist, setHist] = useState(null);
+  // the list refreshes every few seconds: only take over saved values when they really changed
+  const saved = JSON.stringify([s.enabled, s.mode, s.time, s.weekdays, s.intervalHours, s.writeAuto]);
+  useEffect(() => setD(s), [saved]); // eslint-disable-line react-hooks/exhaustive-deps
+  const dirty = ['enabled', 'mode', 'time', 'intervalHours', 'writeAuto'].some((k) => d[k] !== s[k]) || JSON.stringify(d.weekdays) !== JSON.stringify(s.weekdays);
+  const running = s.last && ACTIVE.includes(s.last.status);
+
+  const save = async (patch = {}) => {
+    setBusy(true);
+    try {
+      const body = { ...d, ...patch };
+      await api(`/schedules/${s.siteId}`, { method: 'PUT', body: { enabled: body.enabled, mode: body.mode, time: body.time, weekdays: body.weekdays, intervalHours: Number(body.intervalHours), writeAuto: body.writeAuto } });
+      onToast?.(`Schedule of ${s.siteName} saved`);
+      onSaved();
+    } catch (err) {
+      onToast?.(err.message, 'error');
+    } finally {
+      setBusy(false);
+    }
+  };
+  const runNow = async () => {
+    setBusy(true);
+    try {
+      await api(`/schedules/${s.siteId}/run`, { method: 'POST' });
+      window.dispatchEvent(new Event('topoforge:activity'));
+      onToast?.(`Reading ${s.siteName} now… progress in Activity`);
+      onSaved();
+    } catch (err) {
+      onToast?.(err.message, 'error');
+    } finally {
+      setBusy(false);
+    }
+  };
+  const toggleHist = async () => {
+    const next = !open;
+    setOpen(next);
+    if (next) setHist(await api(`/schedules/${s.siteId}/history?limit=15`).catch(() => []));
+  };
+
+  return (
+    <>
+      <tr className="border-t border-neutral-800 align-top" data-testid="schedule-row">
+        <td className="py-2 pr-2">
+          <button type="button" onClick={toggleHist} className="flex items-center gap-1 text-neutral-100 font-medium">
+            {open ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
+            {s.siteName}
+          </button>
+          <div className="text-[10px] text-neutral-500 pl-4">{s.readyTargets}/{s.targets} target(s) ready</div>
+        </td>
+        <td className="py-2 pr-2">
+          <label className="flex items-center gap-1.5 text-neutral-300">
+            <input type="checkbox" checked={d.enabled} disabled={busy} onChange={(e) => setD({ ...d, enabled: e.target.checked })} data-testid="schedule-enabled" />
+            On
+          </label>
+        </td>
+        <td className="py-2 pr-2">
+          <div className="flex flex-wrap items-center gap-1.5">
+            <select className={inputCls} value={d.mode} disabled={busy} onChange={(e) => setD({ ...d, mode: e.target.value, weekdays: e.target.value === 'weekly' && !d.weekdays.length ? [6] : d.weekdays })} data-testid="schedule-mode">
+              <option value="daily">Daily</option>
+              <option value="weekly">Weekly</option>
+              <option value="interval">Every N hours</option>
+            </select>
+            {d.mode !== 'interval' && (
+              <input type="time" className={`${inputCls} w-[92px]`} value={d.time} disabled={busy} onChange={(e) => setD({ ...d, time: e.target.value })} data-testid="schedule-time" />
+            )}
+            {d.mode === 'interval' && (
+              <label className="flex items-center gap-1 text-neutral-400">
+                every
+                <input type="number" min={1} max={168} className={`${inputCls} w-16`} value={d.intervalHours} disabled={busy} onChange={(e) => setD({ ...d, intervalHours: Number(e.target.value) })} data-testid="schedule-interval" />
+                h
+              </label>
+            )}
+          </div>
+          {d.mode === 'weekly' && (
+            <div className="flex gap-1 mt-1.5">
+              {DAYS.map((n, i) => {
+                const on = d.weekdays.includes(i);
+                return (
+                  <button
+                    key={n}
+                    type="button"
+                    disabled={busy}
+                    onClick={() => setD({ ...d, weekdays: on ? d.weekdays.filter((x) => x !== i) : [...d.weekdays, i].sort() })}
+                    className={`px-1.5 py-0.5 rounded text-[10px] border ${on ? 'bg-violet-600/30 border-violet-500/60 text-white' : 'border-neutral-700 text-neutral-500 hover:text-neutral-300'}`}
+                  >
+                    {n}
+                  </button>
+                );
+              })}
+            </div>
+          )}
+        </td>
+        <td className="py-2 pr-2">
+          <label className="flex items-center gap-1.5 text-neutral-300" title="After the read, write the changes whose policy is Automatic to NetBox. The rest waits in Changes.">
+            <input type="checkbox" checked={d.writeAuto} disabled={busy} onChange={(e) => setD({ ...d, writeAuto: e.target.checked })} data-testid="schedule-write" />
+            Write automatic changes
+          </label>
+        </td>
+        <td className="py-2 pr-2 text-neutral-300 whitespace-nowrap" data-testid="schedule-next">
+          {s.enabled && s.nextRunAt ? (
+            <span className="flex items-center gap-1"><Clock className="w-3 h-3 text-neutral-500" />{when(s.nextRunAt)}</span>
+          ) : (
+            <span className="text-neutral-600">off</span>
+          )}
+        </td>
+        <td className="py-2 pr-2 max-w-[260px]"><LastBadge l={s.last} /></td>
+        <td className="py-2 text-right whitespace-nowrap">
+          <div className="flex justify-end gap-1.5">
+            <button type="button" className={btnViolet} disabled={busy || !dirty} onClick={() => save()} data-testid="schedule-save"><Save className="w-3.5 h-3.5" />Save</button>
+            <button type="button" className={btnGrey} disabled={busy || running || !s.readyTargets} onClick={runNow} title={s.readyTargets ? 'Read this site now, the same way as the schedule' : 'No target with a credential in this site'} data-testid="schedule-run">
+              {running ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}Run now
+            </button>
+          </div>
+        </td>
+      </tr>
+      {open && (
+        <tr>
+          <td colSpan={7} className="pb-3 pl-4">
+            <div className="rounded-lg border border-neutral-800 bg-[#1b1b1e] p-2">
+              {!hist ? <Loader2 className="w-3.5 h-3.5 animate-spin text-neutral-500" /> : !hist.length ? <span className="text-neutral-500">No scheduled run yet</span> : (
+                <table className="w-full text-[11px]">
+                  <tbody>
+                    {hist.map((h) => (
+                      <tr key={h.id} className="border-t border-neutral-800/60 first:border-0">
+                        <td className="py-1 pr-3 text-neutral-400 whitespace-nowrap">{when(h.createdAt)}</td>
+                        <td className="py-1 pr-3 text-neutral-500">{h.trigger.startsWith('manual:') ? `Run now (${h.trigger.slice(7)})` : h.trigger}</td>
+                        <td className="py-1 pr-3 text-neutral-300">{h.status}</td>
+                        <td className="py-1 text-neutral-400">{lastText(h)}</td>
+                      </tr>
+                    ))}
+                  </tbody>
+                </table>
+              )}
+            </div>
+          </td>
+        </tr>
+      )}
+    </>
+  );
+}
+
+function AutomationSettings({ onToast }) {
+  const [cfg, setCfg] = useState(null);
+  const [d, setD] = useState(null);
+  const [busy, setBusy] = useState(false);
+  useEffect(() => {
+    api('/automation').then((c) => { setCfg(c); setD(c); }).catch(() => {});
+  }, []);
+  if (!d) return null;
+  const dirty = JSON.stringify(d) !== JSON.stringify(cfg);
+  const save = async () => {
+    setBusy(true);
+    try {
+      const c = await api('/automation', { method: 'PUT', body: { staleDays: Number(d.staleDays), alertRetentionDays: Number(d.alertRetentionDays), historyDays: Number(d.historyDays) } });
+      setCfg(c);
+      setD(c);
+      onToast?.('Automation settings saved');
+    } catch (err) {
+      onToast?.(err.message, 'error');
+    } finally {
+      setBusy(false);
+    }
+  };
+  const field = (k, label, min, max, hint) => (
+    <label className="flex flex-col gap-1 text-neutral-300" title={hint}>
+      <span>{label}</span>
+      <span className="flex items-center gap-1.5">
+        <input type="number" min={min} max={max} className={`${inputCls} w-20`} value={d[k]} disabled={busy} onChange={(e) => setD({ ...d, [k]: e.target.value })} data-testid={`auto-${k}`} />
+        <span className="text-neutral-500">days</span>
+      </span>
+    </label>
+  );
+  return (
+    <div className="rounded-xl border border-neutral-800 bg-[#1e1e22] p-3 mt-4" data-testid="automation-settings">
+      <div className="flex items-center gap-2 text-neutral-200 font-medium mb-2"><Settings2 className="w-3.5 h-3.5 text-violet-300" />Alerts and history</div>
+      <div className="flex flex-wrap items-end gap-5">
+        {field('staleDays', 'Device is stale after', 1, 365, 'A target that has not been read successfully for this long raises an alert')}
+        {field('alertRetentionDays', 'Keep resolved alerts', 7, 730, 'Resolved alerts are deleted after this long')}
+        {field('historyDays', 'Keep runs and history', 7, 365, 'Inventory runs, jobs and schedule history older than this are deleted; the 30 newest runs always stay')}
+        <button type="button" className={btnViolet} disabled={busy || !dirty} onClick={save}><Save className="w-3.5 h-3.5" />Save</button>
+      </div>
+    </div>
+  );
+}
+
+export default function SchedulesTab({ onToast }) {
+  const [data, setData] = useState(null);
+  const load = useCallback(() => api('/schedules').then(setData).catch((err) => onToast?.(err.message, 'error')), [onToast]);
+  useEffect(() => {
+    load();
+    const t = setInterval(load, 5000);
+    return () => clearInterval(t);
+  }, [load]);
+
+  if (!data) return <Loader2 className="w-4 h-4 animate-spin text-neutral-500" />;
+  return (
+    <div className="text-xs" data-testid="schedules-tab">
+      <div className="flex items-start gap-2 mb-3 text-neutral-400">
+        <CalendarClock className="w-4 h-4 text-violet-300 shrink-0 mt-0.5" />
+        <div>
+          Each site is read on its own schedule: the collector reads its targets, the <b className="text-neutral-200">Automatic</b> changes go to NetBox
+          (when <i>Write automatic changes</i> is on and writing to NetBox is allowed in Changes), the rest waits in Changes, and the topology is updated.
+          Devices that cannot be read and changes to review show up in <b className="text-neutral-200">Alerts</b>.
+          <div className="mt-1 text-neutral-500">Times are in the server's time zone: <b className="text-neutral-300" data-testid="server-tz">{data.timeZone}</b> (server time now {new Date(data.serverTime).toLocaleTimeString()}).</div>
+        </div>
+      </div>
+      <div className="overflow-x-auto">
+        <table className="w-full">
+          <thead>
+            <tr className="text-left text-[10px] uppercase tracking-wider text-neutral-500">
+              <th className="pb-1.5 pr-2 font-medium">Site</th>
+              <th className="pb-1.5 pr-2 font-medium">Schedule</th>
+              <th className="pb-1.5 pr-2 font-medium">When</th>
+              <th className="pb-1.5 pr-2 font-medium">NetBox</th>
+              <th className="pb-1.5 pr-2 font-medium">Next run</th>
+              <th className="pb-1.5 pr-2 font-medium">Last run</th>
+              <th className="pb-1.5" />
+            </tr>
+          </thead>
+          <tbody>
+            {data.schedules.map((s) => <Row key={s.siteId} s={s} onSaved={load} onToast={onToast} />)}
+          </tbody>
+        </table>
+      </div>
+      <AutomationSettings onToast={onToast} />
+    </div>
+  );
+}
PATCH_EOF

echo "==> Dry run..."
MODE=""
if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1 \
   && git apply --whitespace=nowarn --check "$PATCH_FILE" 2>/tmp/topoforge-phase6-apply.err; then
  MODE=git
elif command -v patch >/dev/null 2>&1 && patch -p1 --dry-run --forward --fuzz=3 < "$PATCH_FILE" >/tmp/topoforge-phase6-patch.out 2>&1 \
   && ! grep -qiE "FAILED|reject|malformed" /tmp/topoforge-phase6-patch.out; then
  # a file differs a little from the release (a local edit): patch with fuzz still finds every place
  MODE=patch
  grep -iE "fuzz|offset" /tmp/topoforge-phase6-patch.out | sed 's/^/    note: /' || true
else
  command -v patch >/dev/null 2>&1 || echo "    (install 'patch' for a tolerant retry: sudo apt install patch)" >&2
  echo "ERROR: the patch does not fit these files. Nothing was changed." >&2
  cat /tmp/topoforge-phase6-apply.err /tmp/topoforge-phase6-patch.out 2>/dev/null | grep -iE "error|FAILED|hunk" | head -20 >&2
  echo "Files changed here since the release (send me this output):" >&2
  git status --short -- backend frontend/src 2>/dev/null | head -30 >&2 || true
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
# window subtitle (left out of the patch: it may have been edited locally)
sed -i 's/>Credentials, targets, inventory, NetBox changes and new devices · Phase 5</>Credentials, targets, inventory, NetBox changes, new devices, schedules and alerts · Phase 6</' frontend/src/components/modals/DiscoveryModal.jsx || true

echo "==> Syntax check (backend)"
for f in backend/modules/discovery/*.js backend/routes/*.js backend/services/*.js; do node --check "$f"; done
echo "    OK"
echo "==> Self-tests"
node backend/modules/discovery/schedule.calc.test.js | tail -1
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
- Device Discovery Phase 6: a schedule per site (daily, weekly, every N hours). A scheduled run reads
  the site, writes the Automatic changes to NetBox, leaves the rest for review and updates the topology.
- Alerts inside TopoForge (Device Discovery > Alerts, bell in the top bar): devices that could not be
  read, stale devices (default 30 days), schedules that could not run or write, changes to review, new
  devices. They close by themselves when the cause is gone.
- Retention settings: resolved alerts, runs, jobs and history.

### Changed
- Inventory runs are kept by age (history setting) instead of only the 30 newest.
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
    Check the server time zone first: schedules use it (shown in the Schedules tab).
      timedatectl            # e.g. sudo timedatectl set-timezone Asia/Tehran, then restart topoforge

 2) Device Discovery > Schedules: per site turn it on, pick Daily / Weekly / Every N hours and the time,
    keep "Write automatic changes" on if the Automatic policies should go to NetBox, Save.
    "Run now" tries it at once (progress in Activity). Spread big sites over different times.

 3) Device Discovery > Schedules > Alerts and history: stale after (30 days), keep resolved alerts
    (90 days), keep runs and history (30 days).

 4) Commit and push
      git add -A
      git status --short | grep -Ei "\.db$|\.db-|\.sqlite|\.env$|patch-backup|dist/|wheels/|\.venv/" || echo clean
      git commit -m "Device Discovery Phase 6: site schedules, alerts, retention (9.0.0)"
      git tag -a v9.0.0 -m "TopoForge 9.0.0"
      git pull --rebase origin main && git push origin main --follow-tags

Rollback: copy the 11 files back from the backup folder, delete the 7 new files
(backend/modules/discovery/{alerts.service,autoapply.service,automation.settings,schedule.calc,
schedule.calc.test,schedule.service}.js, frontend/src/components/{layout/AlertsBell,modals/AlertsTab,
modals/SchedulesTab}.jsx), rebuild, restart topoforge. The three new tables can stay.
MSG
