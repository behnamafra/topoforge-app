/**
 * 8.4.0: when each site's topology was last updated from NetBox, how, and what changed.
 *
 * One row per site. Written by every site sync (automatic loop, "Sync" in the top bar, "Refresh from
 * NetBox" on a device, the refresh after "Read device now"). A failed sync keeps the time of the last
 * good one, so the page can say "last update failed … · last good update …".
 */
const { db } = require('../db/database');

db.exec(`
  CREATE TABLE IF NOT EXISTS site_sync_status (
    siteId TEXT PRIMARY KEY,
    runningSince INTEGER,
    lastAt INTEGER,          -- last attempt (finished)
    lastOkAt INTEGER,        -- last attempt that worked
    ok INTEGER,
    error TEXT DEFAULT '',
    trigger TEXT DEFAULT '', -- auto | manual | device | read | schedule
    byUser TEXT DEFAULT '',
    device TEXT DEFAULT '',  -- device name for device-started syncs
    durationMs INTEGER,
    summary TEXT DEFAULT '{}'
  );
`);

const SKIP = new Set(['x', 'y', 'updatedAt', 'missingSince']);
const fingerprint = (row) => JSON.stringify(Object.keys(row).filter((k) => !SKIP.has(k)).sort().map((k) => [k, row[k]]));

/** rows of a site before a sync, to tell what the sync changed */
function snapshot(siteId) {
  const nodes = new Map(db.prepare('SELECT * FROM nodes WHERE siteId = ?').all(siteId).map((n) => [n.id, fingerprint(n)]));
  const links = new Map(db.prepare('SELECT * FROM links WHERE siteId = ?').all(siteId).map((l) => [l.id, fingerprint(l)]));
  return { nodes, links };
}

function diff(before, siteId) {
  const after = snapshot(siteId);
  const count = (a, b) => {
    let added = 0, updated = 0, removed = 0;
    for (const [id, fp] of b) {
      if (!a.has(id)) added++;
      else if (a.get(id) !== fp) updated++;
    }
    for (const id of a.keys()) if (!b.has(id)) removed++;
    return { added, updated, removed, total: b.size };
  };
  return { nodes: count(before.nodes, after.nodes), links: count(before.links, after.links) };
}

function markRunning(siteId, { trigger = '', by = '', device = '' } = {}) {
  db.prepare(
    `INSERT INTO site_sync_status (siteId, runningSince, trigger, byUser, device) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(siteId) DO UPDATE SET runningSince = excluded.runningSince, trigger = excluded.trigger,
       byUser = excluded.byUser, device = excluded.device`
  ).run(siteId, Date.now(), trigger, by, device);
}

function record(siteId, { ok, error = '', trigger = '', by = '', device = '', startedAt, summary = {} }) {
  const t = Date.now();
  db.prepare(
    `INSERT INTO site_sync_status (siteId, runningSince, lastAt, lastOkAt, ok, error, trigger, byUser, device, durationMs, summary)
     VALUES (@siteId, NULL, @t, @okAt, @ok, @error, @trigger, @by, @device, @dur, @summary)
     ON CONFLICT(siteId) DO UPDATE SET runningSince = NULL, lastAt = @t, lastOkAt = COALESCE(@okAt, lastOkAt), ok = @ok,
       error = @error, trigger = @trigger, byUser = @by, device = @device, durationMs = @dur,
       summary = CASE WHEN @ok = 1 THEN @summary ELSE summary END`
  ).run({ siteId, t, okAt: ok ? t : null, ok: ok ? 1 : 0, error: String(error || '').slice(0, 500), trigger, by, device, dur: t - (startedAt || t), summary: JSON.stringify(summary) });
}

const toPublic = (r) => r && {
  siteId: r.siteId,
  running: Boolean(r.runningSince),
  runningSince: r.runningSince || null,
  lastAt: r.lastAt || null,
  lastOkAt: r.lastOkAt || null,
  ok: r.ok === null || r.ok === undefined ? null : Boolean(r.ok),
  error: r.error || '',
  trigger: r.trigger || '',
  by: r.byUser || '',
  device: r.device || '',
  durationMs: r.durationMs ?? null,
  summary: (() => { try { return JSON.parse(r.summary || '{}'); } catch (_) { return {}; } })()
};

function getStatus(siteId) {
  return toPublic(db.prepare('SELECT * FROM site_sync_status WHERE siteId = ?').get(String(siteId))) || { siteId: String(siteId), running: false, lastAt: null, lastOkAt: null, ok: null, error: '', summary: {} };
}

function listStatus() {
  return db.prepare('SELECT * FROM site_sync_status').all().map(toPublic);
}

/** manual and device-started syncs of the last 15 minutes, plus failed automatic ones (activity bar);
 *  the refresh after "Read device now" is shown by the read itself */
function recentForActivity() {
  const since = Date.now() - 15 * 60 * 1000;
  return db
    .prepare(
      `SELECT s.*, sites.name AS siteName FROM site_sync_status s LEFT JOIN sites ON sites.id = s.siteId
       WHERE (s.runningSince IS NOT NULL AND s.trigger NOT IN ('auto', 'read', 'schedule'))
          OR (s.lastAt >= ? AND (s.trigger NOT IN ('auto', 'read', 'schedule') OR s.ok = 0))`
    )
    .all(since)
    .map((r) => ({ ...toPublic(r), siteName: r.siteName || r.siteId }));
}

/** a sync for a site that no longer exists must not leave a row behind */
function forget(siteId) {
  db.prepare('DELETE FROM site_sync_status WHERE siteId = ?').run(String(siteId));
}

module.exports = { snapshot, diff, markRunning, record, getStatus, listStatus, recentForActivity, forget };
