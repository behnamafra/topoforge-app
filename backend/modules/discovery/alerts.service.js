/**
 * Phase 6: alerts inside TopoForge (Device Discovery › Alerts, bell in the top bar).
 *
 * One open alert per key; raising it again updates count/detail. Acknowledged alerts come back when
 * the count grows past what was acknowledged. Resolved alerts open a fresh one next time.
 *
 *   read_failed:<target>   a scheduled read failed               (error)     resolved by a good read
 *   stale:<target>         not read successfully for staleDays     (warning)   resolved by a good read
 *   schedule:<site>        a schedule could not run / write        (warning)   resolved by the next good run
 *   review:<site>          changes wait for a person after a run   (info)      resolved when a run leaves none
 *   new_devices            devices waiting in "New devices"         (info)      resolved when the inbox is empty
 */
const crypto = require('crypto');
const { db } = require('./discovery.db');
const svc = require('./discovery.service');
const { getAutomation } = require('./automation.settings');

const now = () => Date.now();
const DAY = 24 * 3600 * 1000;
const SEVERITIES = ['error', 'warning', 'info'];

function raise(key, { kind, severity = 'warning', siteId = null, targetId = null, title, detail = '', count = 1 }) {
  const t = now();
  const cur = db.prepare('SELECT * FROM discovery_alerts WHERE key = ? AND resolved_at IS NULL').get(key);
  if (!cur) {
    db.prepare(
      `INSERT INTO discovery_alerts (id, key, kind, severity, site_id, target_id, title, detail, count, first_at, last_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(crypto.randomUUID(), key, kind, SEVERITIES.includes(severity) ? severity : 'warning', siteId, targetId, String(title).slice(0, 300), String(detail || '').slice(0, 1000), count, t, t);
    return;
  }
  // acknowledged, but there is more now: show it again
  const reopen = cur.acked_at && count > (cur.acked_count ?? cur.count);
  db.prepare(
    `UPDATE discovery_alerts SET severity = ?, site_id = COALESCE(?, site_id), target_id = COALESCE(?, target_id), title = ?, detail = ?, count = ?, last_at = ?
       ${reopen ? ', acked_at = NULL, acked_by = \'\', acked_count = NULL' : ''} WHERE id = ?`
  ).run(severity, siteId, targetId, String(title).slice(0, 300), String(detail || '').slice(0, 1000), count, t, cur.id);
}

function resolve(key) {
  return db.prepare('UPDATE discovery_alerts SET resolved_at = ? WHERE key = ? AND resolved_at IS NULL').run(now(), key).changes;
}

const toPublic = (r) => ({
  id: r.id,
  key: r.key,
  kind: r.kind,
  severity: r.severity,
  siteId: r.site_id,
  siteName: r.site_name || null,
  targetId: r.target_id,
  targetName: r.target_name || null,
  title: r.title,
  detail: r.detail,
  count: r.count,
  firstAt: r.first_at,
  lastAt: r.last_at,
  ackedAt: r.acked_at,
  ackedBy: r.acked_by,
  resolvedAt: r.resolved_at,
  status: r.resolved_at ? 'resolved' : r.acked_at ? 'acknowledged' : 'open'
});

function list({ status = 'active', limit = 200 } = {}) {
  const where = {
    open: 'a.resolved_at IS NULL AND a.acked_at IS NULL',
    active: 'a.resolved_at IS NULL',
    acknowledged: 'a.resolved_at IS NULL AND a.acked_at IS NOT NULL',
    resolved: 'a.resolved_at IS NOT NULL',
    all: '1 = 1'
  }[status];
  if (!where) throw new svc.DiscoveryError('status must be open, active, acknowledged, resolved or all');
  return db
    .prepare(
      `SELECT a.*, s.name AS site_name, t.name AS target_name FROM discovery_alerts a
       LEFT JOIN sites s ON s.id = a.site_id LEFT JOIN discovery_targets t ON t.id = a.target_id
       WHERE ${where}
       ORDER BY a.resolved_at IS NOT NULL, a.acked_at IS NOT NULL,
         CASE a.severity WHEN 'error' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, a.last_at DESC
       LIMIT ?`
    )
    .all(Math.min(1000, Math.max(1, Number(limit) || 200)))
    .map(toPublic);
}

function summary() {
  const rows = db.prepare('SELECT severity, acked_at IS NOT NULL AS acked, COUNT(*) AS c FROM discovery_alerts WHERE resolved_at IS NULL GROUP BY severity, acked').all();
  const open = { error: 0, warning: 0, info: 0 };
  let acknowledged = 0;
  for (const r of rows) {
    if (r.acked) acknowledged += r.c;
    else open[r.severity] = (open[r.severity] || 0) + r.c;
  }
  return { open: open.error + open.warning + open.info, bySeverity: open, acknowledged, at: now() };
}

function ack(id, username) {
  const r = db.prepare('SELECT * FROM discovery_alerts WHERE id = ?').get(String(id));
  if (!r) throw new svc.DiscoveryError('Alert not found', 404);
  db.prepare('UPDATE discovery_alerts SET acked_at = ?, acked_by = ?, acked_count = count WHERE id = ? AND resolved_at IS NULL').run(now(), username || '', r.id);
  return summary();
}

function ackAll(username) {
  db.prepare('UPDATE discovery_alerts SET acked_at = ?, acked_by = ?, acked_count = count WHERE resolved_at IS NULL AND acked_at IS NULL').run(now(), username || '');
  return summary();
}

// ------------------------------------------------------------------ sources
/** a good read clears the target's alerts; a failed scheduled read raises one */
function onJobs(jobIds) {
  for (const id of jobIds) {
    const j = db.prepare('SELECT j.*, t.name AS target_name, t.site_id FROM discovery_jobs j LEFT JOIN discovery_targets t ON t.id = j.target_id WHERE j.id = ?').get(id);
    if (!j || j.kind !== 'facts') continue;
    if (j.status === 'done') {
      resolve(`read_failed:${j.target_id}`);
      resolve(`stale:${j.target_id}`);
    } else if (j.status === 'failed' && j.requested_by === 'schedule') {
      const prev = db.prepare('SELECT count FROM discovery_alerts WHERE key = ? AND resolved_at IS NULL').get(`read_failed:${j.target_id}`);
      raise(`read_failed:${j.target_id}`, {
        kind: 'read_failed', severity: 'error', siteId: j.site_id, targetId: j.target_id,
        title: `${j.target_name || 'A device'} could not be read`,
        detail: j.error || 'failed', count: (prev?.count || 0) + 1
      });
    }
  }
}

function checkStale() {
  const { staleDays } = getAutomation();
  const limit = now() - staleDays * DAY;
  const targets = db.prepare('SELECT id, name, site_id, enabled, last_seen_at, created_at, last_error FROM discovery_targets').all();
  const ids = new Set(targets.map((t) => t.id));
  for (const t of targets) {
    const since = t.last_seen_at || t.created_at;
    if (t.enabled && since < limit) {
      const days = Math.floor((now() - since) / DAY);
      raise(`stale:${t.id}`, {
        kind: 'stale', severity: 'warning', siteId: t.site_id, targetId: t.id,
        title: t.last_seen_at ? `${t.name} not read for ${days} days` : `${t.name} never read (added ${days} days ago)`,
        detail: t.last_error ? `Last error: ${t.last_error}` : `Stale after ${staleDays} days without a good read`,
        count: 1
      });
    } else {
      resolve(`stale:${t.id}`);
    }
  }
  // targets that were deleted
  for (const a of db.prepare("SELECT key, target_id FROM discovery_alerts WHERE resolved_at IS NULL AND target_id IS NOT NULL").all()) {
    if (!ids.has(a.target_id)) resolve(a.key);
  }
}

function checkNewDevices() {
  const n = db.prepare("SELECT COUNT(*) AS c FROM discovery_candidates WHERE status = 'pending'").get().c;
  if (n) raise('new_devices', { kind: 'new_devices', severity: 'info', title: `${n} new device(s) waiting in New devices`, detail: 'Found by neighbours or subnet sweeps; approve or ignore them in Device Discovery › New devices', count: n });
  else resolve('new_devices');
}

/** old data goes; the newest runs, open alerts and anything running stay */
function housekeeping() {
  const { alertRetentionDays, historyDays } = getAutomation();
  const t = now();
  db.prepare('DELETE FROM discovery_alerts WHERE resolved_at IS NOT NULL AND resolved_at < ?').run(t - alertRetentionDays * DAY);
  const old = t - historyDays * DAY;
  db.prepare("DELETE FROM discovery_schedule_runs WHERE created_at < ? AND status IN ('done', 'failed', 'skipped')").run(old);
  db.prepare("DELETE FROM discovery_device_syncs WHERE created_at < ? AND status IN ('done', 'failed')").run(old);
  try {
    require('./inventory.service').pruneRuns();
  } catch (_) { /* ignore */ }
  db.prepare(
    `DELETE FROM discovery_jobs WHERE status IN ('done', 'failed', 'cancelled') AND created_at < ?
       AND id NOT IN (SELECT job_id FROM discovery_run_jobs)
       AND id NOT IN (SELECT job_id FROM discovery_results)
       AND id NOT IN (SELECT j2.id FROM discovery_jobs j2
                      WHERE j2.created_at = (SELECT MAX(j3.created_at) FROM discovery_jobs j3 WHERE j3.target_id = j2.target_id))`
  ).run(old);
}

let timers = [];
function start() {
  if (timers.length) return;
  svc.onJobsFinished(onJobs);
  const safe = (fn) => () => { try { fn(); } catch (err) { console.error('[Discovery] alerts:', err.message); } };
  const checks = safe(() => { checkStale(); checkNewDevices(); });
  timers.push(setTimeout(checks, 20 * 1000));
  timers.push(setInterval(checks, Number(process.env.TOPOFORGE_ALERT_CHECK_MS) || 5 * 60 * 1000));
  timers.push(setTimeout(safe(housekeeping), 60 * 1000));
  timers.push(setInterval(safe(housekeeping), 6 * 3600 * 1000));
  for (const x of timers) x.unref?.();
}

module.exports = { raise, resolve, list, summary, ack, ackAll, onJobs, checkStale, checkNewDevices, housekeeping, start };
