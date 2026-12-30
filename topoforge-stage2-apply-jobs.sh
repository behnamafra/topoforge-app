#!/usr/bin/env bash
# TopoForge 8.1.0 - Stage 2: Apply in the background (steps, retries, progress) + activity bar
#
#  Apply      "Apply" now runs as a job in the backend, not inside one long browser request:
#               - changes go to NetBox one by one, paced (60 ms between writes)
#               - NetBox busy or gone for a moment (429, 502, 503, 504, timeout): wait and retry the same
#                 change, 2 s, 4 s, 8 s, 16 s, 30 s, 30 s; only then stop. Every change reads NetBox first,
#                 so a retry never writes twice. A change still failing stays approved for the next Apply.
#               - "Then go on with the next sets of this run": after a set, compare with NetBox again, make
#                 the next set (500 changes at most), approve it the same way and go on until the run is
#                 done. Never automatic: cable replacement and target links found by name or IP; they are
#                 left for you and the job says how many.
#               - progress: this set, the whole run, time left, retries, current change; Stop button
#                 (stops after the current change; the rest stays approved)
#               - it keeps running when the window closes or the page reloads; a backend restart marks it
#                 "stopped" and Apply goes on from where it was
#  Activity   A panel at the bottom right (admins) shows inventory runs, applies and sweeps with progress;
#             finished ones stay 15 minutes. Click one to open Device Discovery on that tab.
#  API        POST /api/discovery/changesets/:id/apply-job {continueSets}, GET /api/discovery/apply-jobs[/:id],
#             POST /api/discovery/apply-jobs/:id/cancel, GET /api/discovery/activity. The old synchronous
#             POST .../apply stays (3 short retries).
#  Version    backend + frontend 8.1.0 + CHANGELOG.md. New table discovery_apply_jobs (created on start).
#             No new packages; the collector does not change.
#
# Requires: topoforge-stage1-fixes.sh (8.0.1) applied.
# Usage:    cd ~/topoforge-app && bash topoforge-stage2-apply-jobs.sh
set -euo pipefail
cd "${1:-$(pwd)}"
NEW_VERSION="8.1.0"

[[ -f backend/server.js && -d frontend/src && -d collector/topoforge_collector ]] || { echo "ERROR: run from topoforge-app root." >&2; exit 1; }
[[ -f backend/modules/discovery/vlan.range.test.js ]] \
  || { echo "ERROR: apply topoforge-stage1-fixes.sh (8.0.1) first." >&2; exit 1; }
if [[ -f backend/modules/discovery/applyjobs.service.js ]]; then echo "Already applied (applyjobs.service.js exists)."; exit 0; fi

BACKUP_DIR=".patch-backup-stage2-$(date +%Y%m%d-%H%M%S)"
FILES=(backend/modules/discovery/changeset.plan.js
       backend/modules/discovery/changeset.service.js
       backend/modules/discovery/discovery.db.js
       backend/modules/discovery/discovery.routes.js
       frontend/src/App.jsx
       frontend/src/components/modals/ChangesTab.jsx
       frontend/src/components/modals/DiscoveryModal.jsx
       frontend/src/components/modals/InventoryTab.jsx
       frontend/src/components/modals/NewDevicesTab.jsx)
PATCH_FILE="$(mktemp)"
trap 'rm -f -- "$PATCH_FILE"' EXIT
cat > "$PATCH_FILE" <<'PATCH_EOF'
diff --git a/backend/modules/discovery/applyjobs.service.js b/backend/modules/discovery/applyjobs.service.js
new file mode 100644
index 0000000..56af8cd
--- /dev/null
+++ b/backend/modules/discovery/applyjobs.service.js
@@ -0,0 +1,179 @@
+/**
+ * 8.1.0: Apply as a background job.
+ *
+ * One job at a time. It applies the approved changes of a set in order, paced, with retries when
+ * NetBox is busy (429/502/503/504, timeouts), and reports progress after every change. With
+ * "continue with the next sets" it then compares the run with NetBox again, creates the next set of
+ * the same run, approves its changes (never the kinds that always need a person) and goes on, until
+ * nothing is left, a person must decide, Apply is stopped, or NetBox stays unreachable.
+ * The job lives in the backend: closing the window or reloading the page does not stop it.
+ */
+const crypto = require('crypto');
+const { db } = require('./discovery.db');
+const { DiscoveryError } = require('./discovery.service');
+const { KINDS, NEVER_AUTO } = require('./changeset.plan');
+
+/** changes a person always decides on: cable replacement, and target links found by name or IP (not serial) */
+const needsPerson = (c) => NEVER_AUTO.has(KINDS[c.kind]?.policy) || (c.kind === 'target.link' && c.proposed?.by && c.proposed.by !== 'serial');
+const kindLabel = (k) => KINDS[k]?.label || k;
+
+const now = () => Date.now();
+const KEEP = 30;
+const PACE_MS = Number(process.env.TOPOFORGE_APPLY_PACE_MS || 60); // between two NetBox writes
+const RETRIES = 6; // 2 + 4 + 8 + 16 + 30 + 30 s, about 1.5 minutes of NetBox being busy
+const MAX_SETS = 200;
+const cancelFlags = new Set();
+
+const toPublic = (r) => r && {
+  id: r.id,
+  changesetId: r.changeset_id,
+  firstChangesetId: r.first_changeset_id,
+  runId: r.run_id,
+  status: r.status,
+  continueSets: Boolean(r.continue_sets),
+  setsDone: r.sets_done,
+  setNumber: r.set_number,
+  setTotal: r.set_total,
+  setDone: r.set_done,
+  applied: r.applied,
+  failed: r.failed,
+  stale: r.stale,
+  retries: r.retries,
+  remainingAfter: r.remaining_after,
+  toReview: r.to_review,
+  message: r.message,
+  stoppedBy: r.stopped_by,
+  createdBy: r.created_by,
+  createdAt: r.created_at,
+  updatedAt: r.updated_at,
+  finishedAt: r.finished_at
+};
+
+function getJob(id) {
+  const r = db.prepare('SELECT * FROM discovery_apply_jobs WHERE id = ?').get(String(id));
+  if (!r) throw new DiscoveryError('Apply job not found', 404);
+  return toPublic(r);
+}
+
+function listJobs(limit = 10) {
+  return db.prepare('SELECT * FROM discovery_apply_jobs ORDER BY created_at DESC LIMIT ?').all(Math.min(50, Number(limit) || 10)).map(toPublic);
+}
+
+function runningJob() {
+  return toPublic(db.prepare("SELECT * FROM discovery_apply_jobs WHERE status = 'running' ORDER BY created_at DESC LIMIT 1").get());
+}
+
+const set = (id, fields) => {
+  const keys = Object.keys(fields);
+  db.prepare(`UPDATE discovery_apply_jobs SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => fields[k]), now(), id);
+};
+const bump = db.prepare(
+  'UPDATE discovery_apply_jobs SET set_done = ?, applied = applied + ?, failed = failed + ?, stale = stale + ?, message = ?, updated_at = ? WHERE id = ?'
+);
+
+function startJob(changesetId, { continueSets = false } = {}, user = {}) {
+  const cs = require('./changeset.service');
+  if (runningJob()) throw new DiscoveryError('Another apply is running; wait for it or stop it first', 409);
+  const row = db.prepare('SELECT * FROM discovery_changesets WHERE id = ?').get(String(changesetId));
+  if (!row) throw new DiscoveryError('Change set not found', 404);
+  if (!['draft', 'partial'].includes(row.status)) throw new DiscoveryError(`Change set is ${row.status}`, 409);
+  const approved = db.prepare("SELECT kind FROM discovery_changes WHERE changeset_id = ? AND status = 'approved'").all(row.id);
+  if (!approved.length) throw new DiscoveryError('No approved changes to apply');
+  if (!cs.getPolicies().writeEnabled && !approved.some((c) => c.kind === 'target.link')) {
+    throw new DiscoveryError('Writing to NetBox is turned off. Turn on "Allow writing to NetBox" in the Changes tab first.', 409);
+  }
+  const id = crypto.randomUUID();
+  const t = now();
+  db.prepare(
+    `INSERT INTO discovery_apply_jobs (id, changeset_id, first_changeset_id, run_id, status, continue_sets, set_total, remaining_after, message, created_by, created_at, updated_at)
+     VALUES (?, ?, ?, ?, 'running', ?, ?, ?, 'Starting…', ?, ?, ?)`
+  ).run(id, row.id, row.id, row.run_id, continueSets ? 1 : 0, approved.length, Number(row.truncated) || 0, user.username || '', t, t);
+  for (const old of db.prepare('SELECT id FROM discovery_apply_jobs ORDER BY created_at DESC LIMIT -1 OFFSET ?').all(KEEP)) {
+    db.prepare("DELETE FROM discovery_apply_jobs WHERE id = ? AND status != 'running'").run(old.id);
+  }
+  setImmediate(() => runJob(id, user).catch((err) => {
+    console.error('[Discovery] apply job', err);
+    set(id, { status: 'failed', message: `Apply job crashed: ${err.message}`, stopped_by: err.message, finished_at: now() });
+  }));
+  return getJob(id);
+}
+
+function cancelJob(id) {
+  const j = getJob(id);
+  if (j.status !== 'running') throw new DiscoveryError(`Apply job is ${j.status}`, 409);
+  cancelFlags.add(j.id);
+  set(j.id, { message: 'Stopping after the current change…' });
+  return getJob(j.id);
+}
+
+async function runJob(id, user) {
+  const cs = require('./changeset.service'); // lazy: changeset.service is loaded after this module
+  let job = getJob(id);
+  let setId = job.changesetId;
+  const label = (c) => `${c.netbox_name || c.target_name || ''} · ${kindLabel(c.kind)}`.replace(/^ · /, '');
+  try {
+    for (let n = 1; n <= MAX_SETS; n++) {
+      const approvedNow = db.prepare("SELECT COUNT(*) AS c FROM discovery_changes WHERE changeset_id = ? AND status = 'approved'").get(setId).c;
+      set(id, { changeset_id: setId, set_number: n, set_total: approvedNow, set_done: 0, message: `Set ${n}: applying ${approvedNow} change(s)…` });
+      let applied = 0;
+      const result = await cs.applyChangeset(setId, user, {
+        retries: RETRIES,
+        retryBaseMs: Number(process.env.TOPOFORGE_APPLY_RETRY_MS) || 2000,
+        paceMs: PACE_MS,
+        isCancelled: () => cancelFlags.has(id),
+        onProgress: ({ done, total, change, status }) => {
+          if (status === 'applied') applied++;
+          bump.run(done, status === 'applied' ? 1 : 0, status === 'failed' ? 1 : 0, status === 'stale' ? 1 : 0,
+            `Set ${n}: ${done}/${total} · ${label(change)}`.slice(0, 300), now(), id);
+        },
+        onRetry: ({ attempt, max, waitMs, error }) => {
+          db.prepare('UPDATE discovery_apply_jobs SET retries = retries + 1, message = ?, updated_at = ? WHERE id = ?')
+            .run(`NetBox is busy (${String(error).slice(0, 80)}); retry ${attempt}/${max} in ${Math.round(waitMs / 1000)} s`, now(), id);
+        }
+      });
+      set(id, { sets_done: n, remaining_after: Number(result.truncated) || 0 });
+      if (result.cancelled) {
+        set(id, { status: 'cancelled', message: `Stopped by ${user.username || 'admin'}; the changes not applied yet stay approved`, finished_at: now() });
+        return;
+      }
+      if (result.stoppedBy) {
+        set(id, { status: 'stopped', stopped_by: result.stoppedBy, message: 'Stopped on a NetBox error; press Apply to go on (approved changes are kept)', finished_at: now() });
+        return;
+      }
+      job = getJob(id);
+      if (!job.continueSets || !result.truncated) {
+        set(id, { status: 'done', message: result.truncated ? `Done. ${result.truncated} more change(s) of this run: Create change set for the next set` : 'Done', finished_at: now() });
+        return;
+      }
+      if (!applied) {
+        set(id, { status: 'done', message: 'Nothing in this set could be applied, so the next sets were not started; check the failed changes', finished_at: now() });
+        return;
+      }
+      // next set of the same run: compare with NetBox again (what was applied drops out), then approve
+      set(id, { message: `Set ${n} done. Comparing with NetBox and preparing set ${n + 1}…` });
+      const next = await cs.createChangeset(job.runId, user.username);
+      const pending = next.changes.filter((c) => c.status === 'pending');
+      const auto = pending.filter((c) => !needsPerson(c)).map((c) => c.id);
+      if (auto.length) cs.decide(next.id, { ids: auto, decision: 'approve' }, user.username);
+      const review = pending.length - auto.length;
+      const approved = next.changes.filter((c) => c.status === 'approved').length + auto.length;
+      set(id, { changeset_id: next.id, to_review: review, remaining_after: Number(next.truncated) || 0 });
+      if (!approved) {
+        set(id, {
+          status: 'done',
+          message: next.changes.length ? `All automatic changes are in NetBox; ${review} change(s) in the last set need your review` : 'All changes of this run are in NetBox',
+          finished_at: now()
+        });
+        return;
+      }
+      setId = next.id;
+    }
+    set(id, { status: 'done', message: `Stopped after ${MAX_SETS} sets`, finished_at: now() });
+  } catch (err) {
+    set(id, { status: 'failed', stopped_by: err.message, message: `Apply stopped: ${err.message}`, finished_at: now() });
+  } finally {
+    cancelFlags.delete(id);
+  }
+}
+
+module.exports = { startJob, cancelJob, getJob, listJobs, runningJob, needsPerson };
diff --git a/backend/modules/discovery/changeset.plan.js b/backend/modules/discovery/changeset.plan.js
index 9a732e3..570cb6c 100644
--- a/backend/modules/discovery/changeset.plan.js
+++ b/backend/modules/discovery/changeset.plan.js
@@ -45,7 +45,7 @@ const DEFAULT_POLICIES = {
 };
 // Deleting a cable is never automatic
 const NEVER_AUTO = new Set(['cable_replace']);
-const MAX_CHANGES = 500;
+const MAX_CHANGES = Number(process.env.TOPOFORGE_CHANGESET_MAX) || 500; // changes per set (env for tests and very large networks)
 
 function normalizePolicies(input = {}) {
   const out = { ...DEFAULT_POLICIES };
diff --git a/backend/modules/discovery/changeset.service.js b/backend/modules/discovery/changeset.service.js
index 08046c5..a5e49ff 100644
--- a/backend/modules/discovery/changeset.service.js
+++ b/backend/modules/discovery/changeset.service.js
@@ -570,7 +570,25 @@ async function applyOne(c, ctx = new Map()) {
 
 const applying = new Set();
 
-async function applyChangeset(id, user = {}) {
+// NetBox busy or out of reach for a moment: wait and try the same change again
+const TRANSIENT_STATUS = new Set([429, 502, 503, 504]);
+const isTransient = (err) =>
+  TRANSIENT_STATUS.has(err.statusCode) || (!err.statusCode && /Connection to NetBox failed|timed out|socket hang up|ECONNRESET/i.test(err.message || ''));
+const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
+
+/**
+ * Apply the approved changes of one set, in order.
+ * opts.retries / opts.retryBaseMs  transient NetBox errors (429/502/503/504, timeouts) are retried with
+ *                                  back-off (2 s, 4 s, 8 s, … at most 30 s) before Apply stops
+ * opts.paceMs                      pause between two changes, so NetBox is not flooded
+ * opts.onProgress(info)            after every change: { done, total, change, status, result }
+ * opts.onRetry(info)               before every retry: { attempt, max, waitMs, error, change }
+ * opts.isCancelled()               checked between changes: true = stop, the rest stays approved
+ */
+async function applyChangeset(id, user = {}, opts = {}) {
+  const retries = opts.retries ?? 3;
+  const retryBaseMs = opts.retryBaseMs ?? 2000;
+  const paceMs = opts.paceMs ?? 0;
   const writeEnabled = getPolicies().writeEnabled;
   const set = db.prepare('SELECT * FROM discovery_changesets WHERE id = ?').get(id);
   if (!set) throw new DiscoveryError('Change set not found', 404);
@@ -588,12 +606,41 @@ async function applyChangeset(id, user = {}) {
   db.prepare("UPDATE discovery_changesets SET status = 'applying' WHERE id = ?").run(id);
   const mark = db.prepare('UPDATE discovery_changes SET status = ?, result = ?, applied_at = ? WHERE id = ?');
   let stoppedBy = null;
+  let cancelled = false;
   let serverErrors = 0; // NetBox 500s in a row
   const ctx = new Map();
+  const progress = (c, status, result, done) => {
+    try {
+      opts.onProgress?.({ done, total: todo.length, change: c, status, result });
+    } catch (_) {
+      /* a progress hook never breaks the apply */
+    }
+  };
   try {
-    for (const c of todo) {
+    for (const [index, c] of todo.entries()) {
+      if (opts.isCancelled?.()) {
+        cancelled = true;
+        break;
+      }
+      if (paceMs && index) await sleep(paceMs);
       try {
-        const result = await applyOne(c, ctx);
+        let result;
+        for (let attempt = 0; ; attempt++) {
+          try {
+            result = await applyOne(c, ctx); // every create/update reads NetBox first, so a retry never writes twice
+            break;
+          } catch (err) {
+            if (!isTransient(err) || attempt >= retries || opts.isCancelled?.()) throw err;
+            const waitMs = Math.min(30000, retryBaseMs * 2 ** attempt);
+            try {
+              opts.onRetry?.({ attempt: attempt + 1, max: retries, waitMs, error: err.message, change: c });
+            } catch (_) {
+              /* ignore */
+            }
+            // wait in small steps, so Stop does not have to sit out a long back-off
+            for (let waited = 0; waited < waitMs && !opts.isCancelled?.(); waited += 250) await sleep(Math.min(250, waitMs - waited));
+          }
+        }
         serverErrors = 0;
         mark.run('applied', result, now(), c.id);
         recordAuditLog({
@@ -605,18 +652,31 @@ async function applyChangeset(id, user = {}) {
           targetName: c.netbox_name || c.target_name,
           details: `${KINDS[c.kind]?.label || c.kind}: ${result}`
         });
+        progress(c, 'applied', result, index + 1);
       } catch (err) {
         if (err instanceof Stale) {
           mark.run('stale', `Not applied: ${err.message}`, null, c.id);
+          progress(c, 'stale', err.message, index + 1);
         } else if (err instanceof Blocked || (err.statusCode >= 400 && err.statusCode < 500 && ![401, 403, 404, 429].includes(err.statusCode))) {
           // a refused value (e.g. NetBox validation 400) fails this change only; the rest go on
           mark.run('failed', err.message, null, c.id);
+          progress(c, 'failed', err.message, index + 1);
         } else if (err.statusCode === 500 && ++serverErrors < 5) {
           // NetBox 500 = its own error on this object (often a uniqueness clash): fail this change, go on;
           // five in a row means NetBox itself is broken and we stop
           mark.run('failed', err.message, null, c.id);
+          progress(c, 'failed', err.message, index + 1);
+        } else if (isTransient(err) && opts.isCancelled?.()) {
+          // stopped by a person while NetBox was busy: not a failure, this change and the rest stay approved
+          cancelled = true;
+          break;
+        } else if (isTransient(err)) {
+          // still busy after every retry: stop here; this change and the rest stay approved for a later Apply
+          mark.run('approved', `Not applied yet: ${err.message} (still failing after ${retries} retries)`, null, c.id);
+          stoppedBy = err.message;
+          break;
         } else {
-          // NetBox or network error: stop here, the rest stays approved for a later retry
+          // other NetBox error (401/403/404, five 500s): stop here, the rest stays approved
           mark.run('failed', err.message, null, c.id);
           stoppedBy = err.message;
           break;
@@ -629,7 +689,7 @@ async function applyChangeset(id, user = {}) {
     const open = db.prepare("SELECT COUNT(*) AS c FROM discovery_changes WHERE changeset_id = ? AND status IN ('pending', 'approved', 'failed', 'stale')").get(id).c;
     db.prepare('UPDATE discovery_changesets SET status = ?, applied_by = ?, applied_at = ? WHERE id = ?').run(open ? 'partial' : 'applied', user.username || '', now(), id);
   }
-  return { ...getChangeset(id), stoppedBy, heldBack };
+  return { ...getChangeset(id), stoppedBy, heldBack, cancelled };
 }
 
 module.exports = { getPolicies, updatePolicies, createChangeset, getChangeset, listChangesets, decide, discard, applyChangeset, applyOne, Stale, Blocked, createDevice, ensureDeviceType };
diff --git a/backend/modules/discovery/discovery.db.js b/backend/modules/discovery/discovery.db.js
index dedb454..150894c 100644
--- a/backend/modules/discovery/discovery.db.js
+++ b/backend/modules/discovery/discovery.db.js
@@ -187,6 +187,38 @@ try {
 }
 db.prepare("UPDATE discovery_sweeps SET status = 'queued', lease_owner = '', lease_until = NULL WHERE status = 'running'").run();
 
+// 8.1.0: Apply as a background job (progress, retries, next sets of the same run)
+db.exec(`
+  CREATE TABLE IF NOT EXISTS discovery_apply_jobs (
+    id TEXT PRIMARY KEY,
+    changeset_id TEXT NOT NULL,          -- the set being applied now
+    first_changeset_id TEXT NOT NULL,
+    run_id TEXT,
+    status TEXT NOT NULL CHECK (status IN ('running', 'done', 'stopped', 'cancelled', 'failed')),
+    continue_sets INTEGER NOT NULL DEFAULT 0,
+    sets_done INTEGER NOT NULL DEFAULT 0,
+    set_number INTEGER NOT NULL DEFAULT 1,
+    set_total INTEGER NOT NULL DEFAULT 0,
+    set_done INTEGER NOT NULL DEFAULT 0,
+    applied INTEGER NOT NULL DEFAULT 0,
+    failed INTEGER NOT NULL DEFAULT 0,
+    stale INTEGER NOT NULL DEFAULT 0,
+    retries INTEGER NOT NULL DEFAULT 0,
+    remaining_after INTEGER NOT NULL DEFAULT 0, -- changes of the run not in any set yet
+    to_review INTEGER NOT NULL DEFAULT 0,       -- changes left for a person (never automatic)
+    message TEXT DEFAULT '',
+    stopped_by TEXT DEFAULT '',
+    created_by TEXT DEFAULT '',
+    created_at INTEGER NOT NULL,
+    updated_at INTEGER NOT NULL,
+    finished_at INTEGER
+  );
+  CREATE INDEX IF NOT EXISTS idx_discovery_apply_jobs_created ON discovery_apply_jobs(created_at);
+`);
+db.prepare(
+  "UPDATE discovery_apply_jobs SET status = 'stopped', message = 'TopoForge restarted during the apply; press Apply to go on (approved changes are kept)', finished_at = ? WHERE status = 'running'"
+).run(Date.now());
+
 // a crash or restart during apply leaves 'applying': nothing is running any more
 db.prepare("UPDATE discovery_changesets SET status = 'partial' WHERE status = 'applying'").run();
 
diff --git a/backend/modules/discovery/discovery.routes.js b/backend/modules/discovery/discovery.routes.js
index 2dfda18..2b165c0 100644
--- a/backend/modules/discovery/discovery.routes.js
+++ b/backend/modules/discovery/discovery.routes.js
@@ -6,6 +6,7 @@ const svc = require('./discovery.service');
 const inventory = require('./inventory.service');
 const { searchNetboxDevices } = require('./netboxLookup');
 const newdev = require('./newdevices.service');
+const applyJobs = require('./applyjobs.service');
 
 // ------------------------------------------------------------------ admin API (/api/discovery)
 const router = express.Router();
@@ -77,6 +78,26 @@ router.post('/changesets', wrapAsync((req) => changesets.createChangeset(String(
 router.get('/changesets/:id', wrap((req) => changesets.getChangeset(req.params.id)));
 router.post('/changesets/:id/decide', wrap((req) => changesets.decide(req.params.id, req.body || {}, req.user?.username)));
 router.post('/changesets/:id/discard', wrap((req) => changesets.discard(req.params.id)));
+// 8.1.0: Apply in the background (progress, retries, next sets of the run)
+router.post('/changesets/:id/apply-job', wrap((req) =>
+  applyJobs.startJob(req.params.id, { continueSets: Boolean(req.body?.continueSets) }, { username: req.user?.username, role: req.user?.role, ip: req.ip })
+));
+router.get('/apply-jobs', wrap((req) => applyJobs.listJobs(req.query.limit)));
+router.get('/apply-jobs/:id', wrap((req) => applyJobs.getJob(req.params.id)));
+router.post('/apply-jobs/:id/cancel', wrap((req) => applyJobs.cancelJob(req.params.id)));
+
+// 8.1.0: everything running (or finished in the last 15 minutes), for the activity bar
+router.get('/activity', wrap(() => {
+  const since = Date.now() - 15 * 60 * 1000;
+  const recent = (status, at) => ['running', 'queued'].includes(status) || (at || 0) >= since;
+  return {
+    applies: applyJobs.listJobs(5).filter((j) => recent(j.status, j.finishedAt || j.updatedAt)),
+    runs: inventory.listRuns(5).filter((r) => recent(r.status, r.finishedAt || r.createdAt)),
+    sweeps: newdev.listSweeps(5).filter((s) => recent(s.status, s.finishedAt || s.createdAt)),
+    at: Date.now()
+  };
+}));
+
 router.post('/changesets/:id/apply', wrapAsync((req) =>
   changesets.applyChangeset(req.params.id, { username: req.user?.username, role: req.user?.role, ip: req.ip })
 ));
diff --git a/frontend/src/App.jsx b/frontend/src/App.jsx
index 4f38c83..5e82319 100644
--- a/frontend/src/App.jsx
+++ b/frontend/src/App.jsx
@@ -20,6 +20,7 @@ import WebSshModal from './components/modals/WebSshModal';
 import AuditLogModal from './components/modals/AuditLogModal';
 import ZabbixModal from './components/modals/ZabbixModal';
 import DiscoveryModal from './components/modals/DiscoveryModal';
+import ActivityBar from './components/layout/ActivityBar';
 import WebSshSettingsModal from './components/modals/WebSshSettingsModal';
 import { exportSiteAsJson, exportSiteAsSvg, exportSiteAsPng } from './utils/exportDiagram';
 import { GRID_SIZE, snapValueToGrid, computeSmartSnap, computeAlignedUpdates } from './utils/alignment';
@@ -1288,6 +1289,7 @@ export default function App() {
   const [auditLogOpen, setAuditLogOpen] = useState(false);
   const [zabbixModalOpen, setZabbixModalOpen] = useState(false);
   const [discoveryModalOpen, setDiscoveryModalOpen] = useState(false);
+  const [discoveryTab, setDiscoveryTab] = useState({ tab: null, key: 0 });
   const [webSshSettingsOpen, setWebSshSettingsOpen] = useState(false);
   const [webSshAllowed, setWebSshAllowed] = useState(false);
   const [zabbixData, setZabbixData] = useState(null);
@@ -2369,9 +2371,19 @@ export default function App() {
           isOpen={discoveryModalOpen}
           activeSite={activeSite}
           onToast={showToast}
+          initialTab={discoveryTab.tab}
+          initialTabKey={discoveryTab.key}
           onClose={() => setDiscoveryModalOpen(false)}
         />
       )}
+      {isAdmin && (
+        <ActivityBar
+          onOpen={(tab) => {
+            setDiscoveryTab((t) => ({ tab, key: t.key + 1 }));
+            setDiscoveryModalOpen(true);
+          }}
+        />
+      )}
 
       <AuditLogModal
         isOpen={auditLogOpen}
diff --git a/frontend/src/components/layout/ActivityBar.jsx b/frontend/src/components/layout/ActivityBar.jsx
new file mode 100644
index 0000000..c9ea2b3
--- /dev/null
+++ b/frontend/src/components/layout/ActivityBar.jsx
@@ -0,0 +1,166 @@
+import React, { useEffect, useMemo, useRef, useState } from 'react';
+import { Activity, Loader2, CheckCircle2, AlertTriangle, X, ChevronDown, ChevronUp, Upload, ClipboardList, Radar } from 'lucide-react';
+import { apiFetch } from '../../api/client';
+
+// 8.1.0: what is running in Device Discovery (inventory runs, applies to NetBox, subnet sweeps),
+// shown at the bottom of the page whatever window is open. Finished items stay 15 minutes.
+
+const ACTIVE = new Set(['running', 'queued']);
+const fmtAgo = (ts) => {
+  const s = Math.round((Date.now() - (ts || 0)) / 1000);
+  return s < 60 ? `${s}s ago` : `${Math.round(s / 60)}m ago`;
+};
+
+function toItems(a) {
+  const items = [];
+  for (const j of a.applies || []) {
+    const active = j.status === 'running';
+    items.push({
+      id: `apply:${j.id}`,
+      tab: 'changes',
+      icon: Upload,
+      active,
+      ok: j.status === 'done' && !j.failed,
+      title: active ? `Apply · set ${j.setNumber} · ${j.setDone}/${j.setTotal}` : `Apply ${j.status}`,
+      detail: active ? j.message : `${j.applied} applied${j.failed ? ` · ${j.failed} failed` : ''}${j.stoppedBy ? ' · stopped' : ''}`,
+      warn: /NetBox is busy/.test(j.message || '') || ['stopped', 'failed'].includes(j.status) || j.failed > 0,
+      pct: active && j.setTotal ? Math.round((j.setDone / j.setTotal) * 100) : null,
+      at: j.finishedAt || j.updatedAt
+    });
+  }
+  for (const r of a.runs || []) {
+    const p = r.progress || {};
+    const finished = (p.done || 0) + (p.failed || 0) + (p.cancelled || 0);
+    const active = r.status === 'running';
+    items.push({
+      id: `run:${r.id}`,
+      tab: 'inventory',
+      icon: ClipboardList,
+      active,
+      ok: r.status === 'done' && !p.failed,
+      title: `Inventory · ${r.scopeLabel || r.scope}`,
+      detail: active ? `${finished}/${r.total} devices` : `${r.status}${p.failed ? ` · ${p.failed} failed` : ''}`,
+      warn: p.failed > 0,
+      pct: active && r.total ? Math.round((finished / r.total) * 100) : null,
+      at: r.finishedAt || r.createdAt
+    });
+  }
+  for (const s of a.sweeps || []) {
+    const active = ACTIVE.has(s.status);
+    items.push({
+      id: `sweep:${s.id}`,
+      tab: 'newdevices',
+      icon: Radar,
+      active,
+      ok: s.status === 'done',
+      title: `${s.candidateId ? 'Probe' : 'Sweep'} · ${s.cidr}`,
+      detail: active ? s.status : s.status === 'done' ? `${s.alive} answered · ${s.added} new` : s.error || s.status,
+      warn: ['failed'].includes(s.status),
+      pct: null,
+      at: s.finishedAt || s.createdAt
+    });
+  }
+  return items.sort((x, y) => Number(y.active) - Number(x.active) || (y.at || 0) - (x.at || 0));
+}
+
+/** call after starting a run, an apply or a sweep */
+export const pokeActivity = () => window.dispatchEvent(new Event('topoforge:activity'));
+
+export default function ActivityBar({ onOpen }) {
+  const [data, setData] = useState(null);
+  const [open, setOpen] = useState(true);
+  const [dismissed, setDismissed] = useState(() => {
+    try {
+      return new Set(JSON.parse(sessionStorage.getItem('topoforge_activity_dismissed') || '[]'));
+    } catch (_) {
+      return new Set();
+    }
+  });
+  const timer = useRef(null);
+  const latest = useRef(null);
+
+  const items = useMemo(() => (data ? toItems(data).filter((i) => i.active || !dismissed.has(i.id)) : []), [data, dismissed]);
+  const activeCount = items.filter((i) => i.active).length;
+
+  // fast while something runs, slow otherwise
+  useEffect(() => {
+    let alive = true;
+    const tick = async () => {
+      try {
+        const r = await apiFetch('/discovery/activity');
+        if (r.ok && alive) {
+          const d = await r.json();
+          latest.current = d;
+          setData(d);
+        }
+      } catch (_) {
+        /* offline: try again later */
+      }
+      if (!alive) return;
+      const busy = latest.current ? toItems(latest.current).some((i) => i.active) : false;
+      timer.current = setTimeout(tick, busy ? 2000 : 10000);
+    };
+    tick();
+    // something was just started somewhere: look now instead of at the next slow tick
+    const poke = () => {
+      clearTimeout(timer.current);
+      tick();
+    };
+    window.addEventListener('topoforge:activity', poke);
+    return () => {
+      alive = false;
+      clearTimeout(timer.current);
+      window.removeEventListener('topoforge:activity', poke);
+    };
+  }, []);
+
+  if (!items.length) return null;
+  const dismiss = (id) => {
+    const next = new Set(dismissed);
+    next.add(id);
+    setDismissed(next);
+    try {
+      sessionStorage.setItem('topoforge_activity_dismissed', JSON.stringify([...next].slice(-100)));
+    } catch (_) {
+      /* ignore */
+    }
+  };
+
+  return (
+    <div className="fixed bottom-4 right-4 z-[150] w-[340px] max-w-[calc(100vw-2rem)] rounded-xl border border-neutral-700 bg-[#1b1b1e]/95 backdrop-blur-md shadow-2xl text-xs" data-testid="activity-bar">
+      <button type="button" onClick={() => setOpen(!open)} className="w-full flex items-center gap-2 px-3 py-2 text-neutral-200">
+        {activeCount ? <Loader2 className="w-3.5 h-3.5 animate-spin text-violet-300" /> : <Activity className="w-3.5 h-3.5 text-neutral-400" />}
+        <span className="font-medium">Activity</span>
+        <span className="text-neutral-500">{activeCount ? `${activeCount} running` : `${items.length} recent`}</span>
+        <span className="ml-auto text-neutral-500">{open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}</span>
+      </button>
+      {open && (
+        <div className="border-t border-neutral-800 max-h-64 overflow-y-auto">
+          {items.slice(0, 8).map((i) => {
+            const Icon = i.icon;
+            return (
+              <div key={i.id} className="flex items-start gap-2 px-3 py-2 border-b border-neutral-800/60 last:border-0 hover:bg-neutral-800/40" data-testid="activity-item">
+                <Icon className="w-3.5 h-3.5 mt-0.5 text-neutral-400 shrink-0" />
+                <button type="button" className="flex-1 min-w-0 text-left" onClick={() => onOpen?.(i.tab)} title="Open in Device Discovery">
+                  <div className="flex items-center gap-1.5">
+                    <span className="text-neutral-100 truncate">{i.title}</span>
+                    {i.active ? <Loader2 className="w-3 h-3 animate-spin text-violet-300 shrink-0" />
+                      : i.warn ? <AlertTriangle className="w-3 h-3 text-amber-300 shrink-0" />
+                      : i.ok ? <CheckCircle2 className="w-3 h-3 text-emerald-300 shrink-0" /> : null}
+                  </div>
+                  <div className={`truncate ${i.warn && i.active ? 'text-amber-200' : 'text-neutral-500'}`}>{i.detail}{!i.active ? ` · ${fmtAgo(i.at)}` : ''}</div>
+                  {i.pct !== null && (
+                    <div className="mt-1 h-1 rounded bg-neutral-800 overflow-hidden"><div className="h-full bg-violet-400 transition-all" style={{ width: `${i.pct}%` }} /></div>
+                  )}
+                </button>
+                {!i.active && (
+                  <button type="button" title="Hide" onClick={() => dismiss(i.id)} className="p-0.5 text-neutral-600 hover:text-neutral-300"><X className="w-3 h-3" /></button>
+                )}
+              </div>
+            );
+          })}
+        </div>
+      )}
+    </div>
+  );
+}
diff --git a/frontend/src/components/modals/ChangesTab.jsx b/frontend/src/components/modals/ChangesTab.jsx
index 498b331..215e202 100644
--- a/frontend/src/components/modals/ChangesTab.jsx
+++ b/frontend/src/components/modals/ChangesTab.jsx
@@ -1,6 +1,7 @@
 import React, { useCallback, useEffect, useMemo, useState } from 'react';
 import { Loader2, Check, X, Upload, Trash2, ShieldAlert, Settings2, ChevronDown, ChevronRight, RotateCcw, CheckCircle2, AlertTriangle, Info } from 'lucide-react';
 import { apiFetch } from '../../api/client';
+import { pokeActivity } from '../layout/ActivityBar';
 
 // Phase 2: review and apply change sets built from an inventory run. Writes to NetBox only
 // after approval, only while "Allow writing to NetBox" is on, and never deletes anything.
@@ -146,6 +147,53 @@ function PolicyPanel({ onToast }) {
   );
 }
 
+const fmtDur = (ms) => {
+  const s = Math.max(0, Math.round(ms / 1000));
+  if (s < 60) return `${s} s`;
+  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
+  return `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`;
+};
+
+/** progress of a background apply: this set, the whole run, time left, retries, Stop */
+function ApplyProgress({ job, onStop }) {
+  const doneAll = job.applied + job.failed + job.stale;
+  const leftSet = Math.max(0, job.setTotal - job.setDone);
+  const leftAll = leftSet + (job.continueSets ? job.remainingAfter : 0);
+  const elapsed = Date.now() - job.createdAt;
+  const eta = doneAll > 3 ? (elapsed / doneAll) * leftAll : null;
+  const pctSet = job.setTotal ? Math.round((job.setDone / job.setTotal) * 100) : 0;
+  const pctAll = doneAll + leftAll ? Math.round((doneAll / (doneAll + leftAll)) * 100) : 0;
+  const busyNow = /NetBox is busy/.test(job.message || '');
+  return (
+    <div data-testid="apply-progress" className="rounded-lg border border-violet-500/40 bg-violet-500/10 px-3 py-2.5 text-xs text-violet-100 space-y-2">
+      <div className="flex items-center gap-2">
+        <Loader2 className="w-4 h-4 animate-spin text-violet-300" />
+        <b>Applying to NetBox</b>
+        <span className="text-violet-200/80">set {job.setNumber} · {job.setDone}/{job.setTotal}</span>
+        <span className="ml-auto text-violet-200/80">
+          {job.applied} applied{job.failed ? ` · ${job.failed} failed` : ''}{job.stale ? ` · ${job.stale} stale` : ''}{job.retries ? ` · ${job.retries} retr${job.retries === 1 ? 'y' : 'ies'}` : ''}
+        </span>
+        <button type="button" onClick={onStop} className={`${btn} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`} title="Stop after the current change; the rest stays approved">
+          <X className="w-3.5 h-3.5" /> Stop
+        </button>
+      </div>
+      <div className="space-y-1">
+        <div className="h-1.5 rounded bg-neutral-800 overflow-hidden"><div className="h-full bg-violet-400 transition-all" style={{ width: `${pctSet}%` }} /></div>
+        {job.continueSets && job.remainingAfter > 0 && (
+          <div className="h-1 rounded bg-neutral-800 overflow-hidden" title="The whole run"><div className="h-full bg-emerald-400/80 transition-all" style={{ width: `${pctAll}%` }} /></div>
+        )}
+      </div>
+      <div className="flex items-center gap-3 text-[11px]">
+        <span className={busyNow ? 'text-amber-200' : 'text-violet-200/80'}>{job.message}</span>
+        <span className="ml-auto text-violet-200/70">
+          {leftAll} left{job.continueSets && job.remainingAfter > 0 ? ` (${job.remainingAfter} in later sets)` : ''}{eta !== null ? ` · about ${fmtDur(eta)}` : ''}
+        </span>
+      </div>
+      <div className="text-[10px] text-violet-200/60">Runs on the server: you can close this window; the activity bar at the bottom shows it.</div>
+    </div>
+  );
+}
+
 export default function ChangesTab({ onToast, focusId }) {
   const [sets, setSets] = useState([]);
   const [setId, setSetId] = useState(focusId || '');
@@ -157,6 +205,10 @@ export default function ChangesTab({ onToast, focusId }) {
   const [policyKey, setPolicyKey] = useState(0); // remounts the policy panel after the switch changes here
   const [confirmWrite, setConfirmWrite] = useState(false);
   const [lastApply, setLastApply] = useState(null);
+  const [job, setJob] = useState(null); // background apply (8.1.0)
+  const [continueSets, setContinueSets] = useState(true);
+  const jobRunning = job?.status === 'running';
+  const rowsAt = React.useRef(0);
 
   const loadList = useCallback(async () => {
     try {
@@ -175,6 +227,49 @@ export default function ChangesTab({ onToast, focusId }) {
     if (focusId) setSetId(focusId);
   }, [focusId]);
 
+  // an apply started earlier (another tab, before a reload) keeps running: pick it up
+  useEffect(() => {
+    api('/apply-jobs?limit=1').then((list) => {
+      if (list[0]?.status === 'running') {
+        setJob(list[0]);
+        setSetId(list[0].changesetId);
+      }
+    }).catch(() => {});
+  }, []);
+
+  // follow the running apply
+  useEffect(() => {
+    if (!jobRunning) return undefined;
+    const t = setInterval(async () => {
+      try {
+        const j = await api(`/apply-jobs/${job.id}`);
+        setJob(j);
+        // the rows' statuses, every few seconds while it runs
+        if (j.status === 'running' && Date.now() - (rowsAt.current || 0) > 3000 && j.changesetId === setId) {
+          rowsAt.current = Date.now();
+          api(`/changesets/${j.changesetId}`).then(setCs).catch(() => {});
+        }
+        if (j.changesetId !== setId) {
+          setSetId(j.changesetId);
+          loadList();
+        }
+        if (j.status !== 'running') {
+          const fresh = await api(`/changesets/${j.changesetId}`);
+          setCs(fresh);
+          loadList();
+          setLastApply({
+            applied: j.applied, stale: j.stale, failed: j.failed, stoppedBy: j.stoppedBy || null,
+            heldBack: 0, sets: j.setsDone, remaining: j.remainingAfter, review: j.toReview, message: j.message, at: Date.now()
+          });
+          onToast?.(j.status === 'done' ? `Apply finished: ${j.applied} applied${j.failed ? ` · ${j.failed} failed` : ''}` : j.message, j.status === 'done' && !j.failed ? 'success' : 'error');
+        }
+      } catch (_) {
+        /* next tick */
+      }
+    }, 1000);
+    return () => clearInterval(t);
+  }, [jobRunning, job?.id, setId, loadList, onToast]);
+
   const load = useCallback(async (id) => {
     if (!id) return setCs(null);
     try {
@@ -187,9 +282,9 @@ export default function ChangesTab({ onToast, focusId }) {
     setSel({});
     setConfirm(false);
     setConfirmWrite(false);
-    setLastApply(null);
+    if (!jobRunning) setLastApply(null);
     load(setId);
-  }, [setId, load]);
+  }, [setId, load]); // eslint-disable-line react-hooks/exhaustive-deps
 
   const editable = cs && ['draft', 'partial'].includes(cs.status);
   const selected = useMemo(() => Object.keys(sel).filter((k) => sel[k]), [sel]);
@@ -220,21 +315,24 @@ export default function ChangesTab({ onToast, focusId }) {
       onToast?.(e.message, 'error');
     }
   };
+  // Apply runs in the backend: it goes on when this window closes, NetBox busy = wait and retry
   const apply = async () => {
-    setBusy(true);
     setConfirm(false);
+    setLastApply(null);
     try {
-      const r = await api(`/changesets/${cs.id}/apply`, { method: 'POST' });
-      setCs(r);
-      setLastApply({ applied: r.counts.applied || 0, stale: r.counts.stale || 0, failed: r.counts.failed || 0, stoppedBy: r.stoppedBy || null, heldBack: r.heldBack || 0, at: Date.now() });
-      const msg = `${r.counts.applied} applied${r.counts.stale ? ` · ${r.counts.stale} stale` : ''}${r.counts.failed ? ` · ${r.counts.failed} failed` : ''}`;
-      onToast?.(r.stoppedBy ? `Stopped on a NetBox error: ${r.stoppedBy}` : msg, r.stoppedBy || r.counts.failed ? 'error' : 'success');
-      loadList();
+      const j = await api(`/changesets/${cs.id}/apply-job`, { method: 'POST', body: { continueSets: Boolean(cs.truncated) && continueSets } });
+      setJob(j);
+      pokeActivity();
     } catch (e) {
       onToast?.(e.message, 'error');
       load(cs.id);
-    } finally {
-      setBusy(false);
+    }
+  };
+  const stopJob = async () => {
+    try {
+      setJob(await api(`/apply-jobs/${job.id}/cancel`, { method: 'POST' }));
+    } catch (e) {
+      onToast?.(e.message, 'error');
     }
   };
   const discard = async () => {
@@ -274,7 +372,7 @@ export default function ChangesTab({ onToast, focusId }) {
               <button type="button" className={btnGrey} onClick={discard}><Trash2 className="w-3.5 h-3.5" /> Discard</button>
               <button
                 type="button"
-                disabled={busy || !canApply}
+                disabled={busy || jobRunning || !canApply}
                 title={writeEnabled ? 'Write the approved changes to NetBox' : approvedLinks ? 'Writing to NetBox is off: only target links are applied' : 'Turn on “Allow writing to NetBox” first'}
                 onClick={() => setConfirm(true)}
                 className={`${btn} bg-violet-600 hover:bg-violet-500 text-white disabled:opacity-40`}
@@ -292,11 +390,19 @@ export default function ChangesTab({ onToast, focusId }) {
           {writeEnabled
             ? <>This writes {approvedCount} change(s) to NetBox. Each value is checked again before it is written.</>
             : <>This links {approvedLinks} target(s) to their NetBox device (TopoForge only). The other {approvedCount - approvedLinks} approved change(s) wait until writing to NetBox is on.</>}
+          {writeEnabled && cs?.truncated > 0 && (
+            <label className="flex items-center gap-1.5 text-[11px] text-amber-100 ml-2">
+              <input type="checkbox" checked={continueSets} onChange={(e) => setContinueSets(e.target.checked)} />
+              Then go on with the next sets of this run ({cs.truncated} more change(s)), approving them the same way
+            </label>
+          )}
           <button type="button" className={`${btn} bg-amber-500 text-black hover:bg-amber-400 ml-auto`} onClick={apply}>{writeEnabled ? 'Write to NetBox' : 'Link targets'}</button>
           <button type="button" className={btnGrey} onClick={() => setConfirm(false)}>Cancel</button>
         </div>
       )}
-      {cs && editable && approvedCount > 0 && !confirm && !busy && (
+      {job && jobRunning && <ApplyProgress job={job} onStop={stopJob} />}
+
+      {cs && editable && approvedCount > 0 && !confirm && !busy && !jobRunning && (
         <div data-testid="approved-waiting" className={`rounded-lg border px-3 py-2.5 text-xs ${writeEnabled ? 'border-violet-500/40 bg-violet-500/10 text-violet-100' : 'border-amber-500/40 bg-amber-500/10 text-amber-100'}`}>
           <div className="flex items-start gap-2">
             <Info className={`w-4 h-4 mt-0.5 shrink-0 ${writeEnabled ? 'text-violet-300' : 'text-amber-300'}`} />
@@ -342,7 +448,9 @@ export default function ChangesTab({ onToast, focusId }) {
                 {lastApply.stale > 0 && <> · {lastApply.stale} stale (NetBox changed since the run; nothing written)</>}
                 {lastApply.failed > 0 && <> · {lastApply.failed} failed</>}
                 {lastApply.heldBack > 0 && <> · {lastApply.heldBack} still approved, waiting for writing to NetBox</>}
+                {lastApply.sets > 1 && <> · {lastApply.sets} sets</>}
               </div>
+              {lastApply.message && lastApply.message !== 'Done' && <div>{lastApply.message}</div>}
               {lastApply.stoppedBy && <div>Stopped on a NetBox error: <span className="font-mono">{lastApply.stoppedBy}</span>{/40[13]/.test(lastApply.stoppedBy) ? ' — the NetBox token probably lacks write permission for this object.' : ''}</div>}
               {(lastApply.failed > 0 || lastApply.stale > 0) && <div>The reason for each change is in its Status column below.</div>}
               <div className="text-[11px] opacity-80">
diff --git a/frontend/src/components/modals/DiscoveryModal.jsx b/frontend/src/components/modals/DiscoveryModal.jsx
index 6f157cd..c969815 100644
--- a/frontend/src/components/modals/DiscoveryModal.jsx
+++ b/frontend/src/components/modals/DiscoveryModal.jsx
@@ -581,8 +581,12 @@ function TargetsTab({ targets, credentials, activeSite, reload, onToast }) {
 }
 
 // ------------------------------------------------------------------ modal
-export default function DiscoveryModal({ isOpen, onClose, activeSite, onToast }) {
+export default function DiscoveryModal({ isOpen, onClose, activeSite, onToast, initialTab, initialTabKey }) {
   const [tab, setTab] = useState('targets');
+  // opened from the activity bar: go to that tab
+  useEffect(() => {
+    if (isOpen && initialTab) setTab(initialTab);
+  }, [isOpen, initialTab, initialTabKey]);
   const [focusChangeset, setFocusChangeset] = useState('');
   const [credentials, setCredentials] = useState([]);
   const [targets, setTargets] = useState([]);
diff --git a/frontend/src/components/modals/InventoryTab.jsx b/frontend/src/components/modals/InventoryTab.jsx
index 41852ad..9e6ca28 100644
--- a/frontend/src/components/modals/InventoryTab.jsx
+++ b/frontend/src/components/modals/InventoryTab.jsx
@@ -15,6 +15,7 @@ import {
   RotateCw
 } from 'lucide-react';
 import { apiFetch } from '../../api/client';
+import { pokeActivity } from '../layout/ActivityBar';
 
 // Phase 1: read-only inventory runs and the drift report. Nothing here writes to NetBox.
 const STATUS = {
@@ -324,6 +325,7 @@ export default function InventoryTab({ activeSite, targets, status, onToast, onC
     setBusy(true);
     try {
       const r = await api('/runs', { method: 'POST', body });
+      pokeActivity();
       onToast?.(`New run started for ${r.total} target(s): the devices are read again`, 'success');
       await loadRuns(true);
       setRunId(r.id);
@@ -349,6 +351,7 @@ export default function InventoryTab({ activeSite, targets, status, onToast, onC
     setBusy(true);
     try {
       const r = await api('/runs', { method: 'POST', body });
+      pokeActivity();
       onToast?.(`Inventory run started for ${r.total} target(s)${r.skipped ? ` · ${r.skipped} skipped (disabled or no credential)` : ''}`, 'success');
       await loadRuns(true);
       setRunId(r.id);
diff --git a/frontend/src/components/modals/NewDevicesTab.jsx b/frontend/src/components/modals/NewDevicesTab.jsx
index 3f57ed1..8bcbdd8 100644
--- a/frontend/src/components/modals/NewDevicesTab.jsx
+++ b/frontend/src/components/modals/NewDevicesTab.jsx
@@ -4,6 +4,7 @@ import {
   CheckCircle2, AlertTriangle, PackagePlus, RefreshCw, Network
 } from 'lucide-react';
 import { apiFetch } from '../../api/client';
+import { pokeActivity } from '../layout/ActivityBar';
 
 // Phase 5: devices that are not in NetBox yet (LLDP/CDP neighbours, subnet sweeps, unknown targets).
 // Nothing is created in NetBox until a row is approved here.
@@ -99,6 +100,7 @@ function ScopePanel({ sites, credentials, status, onToast, onSweepDone }) {
   const startSweep = async (cidr) => {
     try {
       const s = await api('/newdevices/sweeps', { method: 'POST', body: { cidr } });
+      pokeActivity();
       onToast?.(s.warning || `Sweep of ${s.cidr} queued`, s.warning ? 'error' : 'success');
       setSweeps(await api('/newdevices/sweeps'));
       setSweepCidr('');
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
- Device Discovery: Apply runs as a background job with progress (set, whole run, time left), Stop,
  and automatic retries when NetBox is busy (429/502/503/504, timeouts). Optionally it goes on with the
  next sets of the same run until all changes are in NetBox (cable replacement and name/IP target
  links are always left for a person). It keeps running when the window closes.
- Activity panel at the bottom of the page: inventory runs, applies and sweeps with progress.

### Changed
- A change that is still failing because NetBox is busy stays approved, so the next Apply retries it.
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

 1) Deploy frontend and restart backend (new table and API routes)
      sudo cp -r frontend/dist/. /var/www/topoforge/
      sudo systemctl restart topoforge
    Hard-refresh the browser (Ctrl+Shift+R). The collector does not change.

 2) Changes > your set > Approve > Apply: tick "Then go on with the next sets of this run" if the set
    says "N more after this set" > Write to NetBox. Watch the progress there or in "Activity" at the
    bottom right; you can close the window.
    A set from before this update that stopped on a 502: just press Apply again.

 3) If NetBox stays busy (many retries): give NetBox more gunicorn workers / a longer nginx
    proxy_read_timeout, or slow Apply down between writes:
      sudo systemctl edit topoforge      # add:  [Service]
                                         #       Environment=TOPOFORGE_APPLY_PACE_MS=200
      sudo systemctl restart topoforge

 4) Commit and push
      git add -A
      git status --short | grep -Ei "\.db$|\.db-|\.sqlite|\.env$|patch-backup|dist/|wheels/|\.venv/" || echo clean
      git commit -m "Stage 2: background apply with retries and progress, activity panel (8.1.0)"
      git tag -a v8.1.0 -m "TopoForge 8.1.0"
      git pull --rebase origin main && git push origin main --follow-tags

Rollback: copy the 9 files back from the backup folder, delete backend/modules/discovery/applyjobs.service.js
and frontend/src/components/layout/ActivityBar.jsx, rebuild, restart topoforge.
MSG
