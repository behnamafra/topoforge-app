/**
 * Phase 6: write only the "Automatic" changes of a finished run to NetBox.
 * Used by "Read device now" (8.4.0) and by the site schedules.
 *
 *  - nothing is written when an apply is running or a change set is open (draft / applying): a new
 *    change set would replace it, or race with it; the result says why
 *  - one NetBox step at a time across the whole backend
 *  - a run with more changes than fit in one set: the next set is made only while the previous one
 *    still applied something (at most MAX_SETS); the last set stays in Changes for review
 */
const { db } = require('./discovery.db');

const MAX_SETS = 10;
let chain = Promise.resolve();

/** run fn alone (one NetBox write step at a time) */
function inNetboxStep(fn) {
  const p = chain.catch(() => {}).then(fn);
  chain = p.catch(() => {});
  return p;
}

/**
 * Sets an earlier scheduled run of the same site left behind (pending changes, nobody decided anything
 * in them yet): the new run proposes the same changes again from fresh data, so they go.
 */
function retireScheduleSets(runId, changesets) {
  const run = db.prepare('SELECT scope, scope_id FROM discovery_runs WHERE id = ?').get(runId);
  if (!run || run.scope !== 'site') return;
  const old = db
    .prepare(
      `SELECT c.id FROM discovery_changesets c JOIN discovery_runs r ON r.id = c.run_id
       WHERE c.created_by = 'schedule' AND c.status IN ('draft', 'partial') AND c.run_id != ? AND r.scope = 'site' AND r.scope_id = ?
         AND NOT EXISTS (SELECT 1 FROM discovery_changes x WHERE x.changeset_id = c.id AND COALESCE(x.decided_by, '') NOT IN ('', 'policy:auto'))`
    )
    .all(runId, run.scope_id);
  for (const { id } of old) {
    try { changesets.discard(id); } catch (_) { /* being applied: leave it */ }
  }
}

/**
 * @returns {{ applied, failed, toReview, warn, changesetId, sets }}
 */
async function applyAutomatic(runId, user = {}, { onStep = () => {} } = {}) {
  const changesets = require('./changeset.service');
  const applyJobs = require('./applyjobs.service');
  const { writeEnabled } = changesets.getPolicies();
  if (applyJobs.runningJob()) return { applied: 0, failed: 0, toReview: 0, warn: 'An apply is running in Changes: nothing written to NetBox' };
  if (user.username === 'schedule') retireScheduleSets(runId, changesets);
  const open = db.prepare("SELECT id FROM discovery_changesets WHERE status IN ('draft', 'applying')").get();
  if (open) return { applied: 0, failed: 0, toReview: 0, warn: 'A change set is open in Changes (review or discard it first): nothing written to NetBox' };

  const out = { applied: 0, failed: 0, toReview: 0, warn: '', changesetId: null, sets: 0 };
  for (let n = 1; n <= MAX_SETS; n++) {
    onStep('Comparing with NetBox…');
    const cs = await changesets.createChangeset(runId, user.username);
    out.sets = n;
    out.changesetId = cs.id;
    const approved = cs.changes.filter((c) => c.status === 'approved').length;
    const pending = cs.changes.filter((c) => c.status === 'pending').length;
    out.toReview = pending;
    if (!cs.changes.length) {
      changesets.discard(cs.id);
      out.changesetId = null;
      return out;
    }
    if (!approved) return out;
    if (!writeEnabled) {
      out.toReview = pending + approved;
      out.warn = 'Writing to NetBox is off (Changes tab): nothing written';
      return out;
    }
    onStep(`Writing ${approved} automatic change(s) to NetBox…`);
    const res = await changesets.applyChangeset(cs.id, user, {
      onProgress: ({ done, total }) => onStep(`Writing to NetBox ${done}/${total}…`)
    });
    const applied = res.changes.filter((c) => c.status === 'applied').length;
    out.applied += applied;
    out.failed += res.changes.filter((c) => ['failed', 'stale'].includes(c.status)).length;
    if (res.stoppedBy) {
      out.warn = `NetBox: ${res.stoppedBy}`;
      return out;
    }
    // more changes than fit in one set: make the next one (its pending changes come again with it)
    if (!(cs.truncated > 0) || !applied || n === MAX_SETS) return out;
    changesets.discard(cs.id);
  }
  return out;
}

module.exports = { inNetboxStep, applyAutomatic };
