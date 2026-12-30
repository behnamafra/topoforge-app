/**
 * 8.1.0: Apply as a background job.
 *
 * One job at a time. It applies the approved changes of a set in order, paced, with retries when
 * NetBox is busy (429/502/503/504, timeouts), and reports progress after every change. With
 * "continue with the next sets" it then compares the run with NetBox again, creates the next set of
 * the same run, approves its changes (never the kinds that always need a person) and goes on, until
 * nothing is left, a person must decide, Apply is stopped, or NetBox stays unreachable.
 * The job lives in the backend: closing the window or reloading the page does not stop it.
 */
const crypto = require('crypto');
const { db } = require('./discovery.db');
const { DiscoveryError } = require('./discovery.service');
const { KINDS, NEVER_AUTO } = require('./changeset.plan');

/** changes a person always decides on: cable replacement, and target links found by name or IP (not serial) */
const needsPerson = (c) => NEVER_AUTO.has(KINDS[c.kind]?.policy) || (c.kind === 'target.link' && c.proposed?.by && c.proposed.by !== 'serial');
const kindLabel = (k) => KINDS[k]?.label || k;

const now = () => Date.now();
const KEEP = 30;
const PACE_MS = Number(process.env.TOPOFORGE_APPLY_PACE_MS || 60); // between two NetBox writes
const RETRIES = 6; // 2 + 4 + 8 + 16 + 30 + 30 s, about 1.5 minutes of NetBox being busy
const MAX_SETS = 200;
const cancelFlags = new Set();

const toPublic = (r) => r && {
  id: r.id,
  changesetId: r.changeset_id,
  firstChangesetId: r.first_changeset_id,
  runId: r.run_id,
  status: r.status,
  continueSets: Boolean(r.continue_sets),
  setsDone: r.sets_done,
  setNumber: r.set_number,
  setTotal: r.set_total,
  setDone: r.set_done,
  applied: r.applied,
  failed: r.failed,
  stale: r.stale,
  retries: r.retries,
  remainingAfter: r.remaining_after,
  toReview: r.to_review,
  message: r.message,
  stoppedBy: r.stopped_by,
  createdBy: r.created_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  finishedAt: r.finished_at
};

function getJob(id) {
  const r = db.prepare('SELECT * FROM discovery_apply_jobs WHERE id = ?').get(String(id));
  if (!r) throw new DiscoveryError('Apply job not found', 404);
  return toPublic(r);
}

function listJobs(limit = 10) {
  return db.prepare('SELECT * FROM discovery_apply_jobs ORDER BY created_at DESC LIMIT ?').all(Math.min(50, Number(limit) || 10)).map(toPublic);
}

function runningJob() {
  return toPublic(db.prepare("SELECT * FROM discovery_apply_jobs WHERE status = 'running' ORDER BY created_at DESC LIMIT 1").get());
}

const set = (id, fields) => {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE discovery_apply_jobs SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => fields[k]), now(), id);
};
const bump = db.prepare(
  'UPDATE discovery_apply_jobs SET set_done = ?, applied = applied + ?, failed = failed + ?, stale = stale + ?, message = ?, updated_at = ? WHERE id = ?'
);

function startJob(changesetId, { continueSets = false } = {}, user = {}) {
  const cs = require('./changeset.service');
  if (runningJob()) throw new DiscoveryError('Another apply is running; wait for it or stop it first', 409);
  const row = db.prepare('SELECT * FROM discovery_changesets WHERE id = ?').get(String(changesetId));
  if (!row) throw new DiscoveryError('Change set not found', 404);
  if (!['draft', 'partial'].includes(row.status)) throw new DiscoveryError(`Change set is ${row.status}`, 409);
  const approved = db.prepare("SELECT kind FROM discovery_changes WHERE changeset_id = ? AND status = 'approved'").all(row.id);
  if (!approved.length) throw new DiscoveryError('No approved changes to apply');
  if (!cs.getPolicies().writeEnabled && !approved.some((c) => c.kind === 'target.link')) {
    throw new DiscoveryError('Writing to NetBox is turned off. Turn on "Allow writing to NetBox" in the Changes tab first.', 409);
  }
  const id = crypto.randomUUID();
  const t = now();
  db.prepare(
    `INSERT INTO discovery_apply_jobs (id, changeset_id, first_changeset_id, run_id, status, continue_sets, set_total, remaining_after, message, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'running', ?, ?, ?, 'Starting…', ?, ?, ?)`
  ).run(id, row.id, row.id, row.run_id, continueSets ? 1 : 0, approved.length, Number(row.truncated) || 0, user.username || '', t, t);
  for (const old of db.prepare('SELECT id FROM discovery_apply_jobs ORDER BY created_at DESC LIMIT -1 OFFSET ?').all(KEEP)) {
    db.prepare("DELETE FROM discovery_apply_jobs WHERE id = ? AND status != 'running'").run(old.id);
  }
  setImmediate(() => runJob(id, user).catch((err) => {
    console.error('[Discovery] apply job', err);
    set(id, { status: 'failed', message: `Apply job crashed: ${err.message}`, stopped_by: err.message, finished_at: now() });
  }));
  return getJob(id);
}

function cancelJob(id) {
  const j = getJob(id);
  if (j.status !== 'running') throw new DiscoveryError(`Apply job is ${j.status}`, 409);
  cancelFlags.add(j.id);
  set(j.id, { message: 'Stopping after the current change…' });
  return getJob(j.id);
}

async function runJob(id, user) {
  const cs = require('./changeset.service'); // lazy: changeset.service is loaded after this module
  let job = getJob(id);
  let setId = job.changesetId;
  const label = (c) => `${c.netbox_name || c.target_name || ''} · ${kindLabel(c.kind)}`.replace(/^ · /, '');
  try {
    for (let n = 1; n <= MAX_SETS; n++) {
      const approvedNow = db.prepare("SELECT COUNT(*) AS c FROM discovery_changes WHERE changeset_id = ? AND status = 'approved'").get(setId).c;
      set(id, { changeset_id: setId, set_number: n, set_total: approvedNow, set_done: 0, message: `Set ${n}: applying ${approvedNow} change(s)…` });
      let applied = 0;
      const result = await cs.applyChangeset(setId, user, {
        retries: RETRIES,
        retryBaseMs: Number(process.env.TOPOFORGE_APPLY_RETRY_MS) || 2000,
        paceMs: PACE_MS,
        isCancelled: () => cancelFlags.has(id),
        onProgress: ({ done, total, change, status }) => {
          if (status === 'applied') applied++;
          bump.run(done, status === 'applied' ? 1 : 0, status === 'failed' ? 1 : 0, status === 'stale' ? 1 : 0,
            `Set ${n}: ${done}/${total} · ${label(change)}`.slice(0, 300), now(), id);
        },
        onRetry: ({ attempt, max, waitMs, error }) => {
          db.prepare('UPDATE discovery_apply_jobs SET retries = retries + 1, message = ?, updated_at = ? WHERE id = ?')
            .run(`NetBox is busy (${String(error).slice(0, 80)}); retry ${attempt}/${max} in ${Math.round(waitMs / 1000)} s`, now(), id);
        }
      });
      set(id, { sets_done: n, remaining_after: Number(result.truncated) || 0 });
      if (result.cancelled) {
        set(id, { status: 'cancelled', message: `Stopped by ${user.username || 'admin'}; the changes not applied yet stay approved`, finished_at: now() });
        return;
      }
      if (result.stoppedBy) {
        set(id, { status: 'stopped', stopped_by: result.stoppedBy, message: 'Stopped on a NetBox error; press Apply to go on (approved changes are kept)', finished_at: now() });
        return;
      }
      job = getJob(id);
      if (!job.continueSets || !result.truncated) {
        set(id, { status: 'done', message: result.truncated ? `Done. ${result.truncated} more change(s) of this run: Create change set for the next set` : 'Done', finished_at: now() });
        return;
      }
      if (!applied) {
        set(id, { status: 'done', message: 'Nothing in this set could be applied, so the next sets were not started; check the failed changes', finished_at: now() });
        return;
      }
      // next set of the same run: compare with NetBox again (what was applied drops out), then approve
      set(id, { message: `Set ${n} done. Comparing with NetBox and preparing set ${n + 1}…` });
      const next = await cs.createChangeset(job.runId, user.username);
      const pending = next.changes.filter((c) => c.status === 'pending');
      const auto = pending.filter((c) => !needsPerson(c)).map((c) => c.id);
      if (auto.length) cs.decide(next.id, { ids: auto, decision: 'approve' }, user.username);
      const review = pending.length - auto.length;
      const approved = next.changes.filter((c) => c.status === 'approved').length + auto.length;
      set(id, { changeset_id: next.id, to_review: review, remaining_after: Number(next.truncated) || 0 });
      if (!approved) {
        set(id, {
          status: 'done',
          message: next.changes.length ? `All automatic changes are in NetBox; ${review} change(s) in the last set need your review` : 'All changes of this run are in NetBox',
          finished_at: now()
        });
        return;
      }
      setId = next.id;
    }
    set(id, { status: 'done', message: `Stopped after ${MAX_SETS} sets`, finished_at: now() });
  } catch (err) {
    set(id, { status: 'failed', stopped_by: err.message, message: `Apply stopped: ${err.message}`, finished_at: now() });
  } finally {
    cancelFlags.delete(id);
  }
}

module.exports = { startJob, cancelJob, getJob, listJobs, runningJob, needsPerson };
