/**
 * Phase 6: reading each site on a schedule.
 *
 *   per site: daily / weekly / every N hours (server time zone), on or off
 *   a run = an inventory run of the site's targets (requested by "schedule"), then
 *     - with "write automatic changes": the "Automatic" changes go to NetBox (same rules as
 *       "Read device now"), the rest stays in Changes for review
 *     - the site is updated from NetBox, so the topology shows the result
 *   alerts: devices that could not be read, a schedule that could not run or write, changes to review
 *
 * A run missed while TopoForge was down (up to 12 hours late) happens once at start; older ones are
 * skipped and the next run is planned. One scheduled run per site at a time.
 */
const crypto = require('crypto');
const { db } = require('./discovery.db');
const svc = require('./discovery.service');
const inventory = require('./inventory.service');
const calc = require('./schedule.calc');
const alerts = require('./alerts.service');
const { inNetboxStep, applyAutomatic } = require('./autoapply.service');
const { DiscoveryError } = svc;

const now = () => Date.now();
const TICK_MS = Number(process.env.TOPOFORGE_SCHEDULE_TICK_MS) || 30 * 1000;
const CATCH_UP_MS = 12 * 3600 * 1000;
const READ_TIMEOUT_MS = Number(process.env.TOPOFORGE_SCHEDULE_READ_TIMEOUT_MS) || 3 * 3600 * 1000;
const POLL_MS = Number(process.env.TOPOFORGE_DEVICE_READ_POLL_MS) || 2000;
const ACTIVE = ['reading', 'applying', 'refreshing'];
const USER = { username: 'schedule', role: 'admin', ip: '' };
const P = (s, d) => { try { return JSON.parse(s); } catch (_) { return d; } };

const scheduleOf = (r) => ({ mode: r.mode, time: r.time, weekdays: P(r.weekdays, []), intervalHours: r.interval_hours });

function runToPublic(r) {
  return r && {
    id: r.id,
    siteId: r.site_id,
    runId: r.run_id,
    changesetId: r.changeset_id,
    trigger: r.trigger,
    status: r.status,
    message: r.step_message,
    targets: r.targets,
    readOk: r.read_ok,
    readFailed: r.read_failed,
    applied: r.applied,
    failed: r.failed,
    toReview: r.to_review,
    warn: r.warn,
    error: r.error,
    createdAt: r.created_at,
    finishedAt: r.finished_at
  };
}

function lastRun(siteId) {
  return runToPublic(db.prepare('SELECT * FROM discovery_schedule_runs WHERE site_id = ? ORDER BY created_at DESC LIMIT 1').get(siteId));
}

function toPublic(site, r) {
  const targets = db.prepare('SELECT COUNT(*) AS c, SUM(enabled AND (credential_id IS NOT NULL OR snmp_credential_id IS NOT NULL)) AS ready FROM discovery_targets WHERE site_id = ?').get(site.id);
  const s = r ? scheduleOf(r) : { mode: 'daily', time: '02:00', weekdays: [], intervalHours: 24 };
  return {
    siteId: site.id,
    siteName: site.name,
    enabled: Boolean(r?.enabled),
    ...s,
    writeAuto: r ? Boolean(r.write_auto) : true,
    backupConfigs: Boolean(r?.backup_configs), // 9.7.0
    description: calc.describe(s),
    nextRunAt: r?.enabled ? r.next_run_at : null,
    lastRunAt: r?.last_run_at || null,
    updatedBy: r?.updated_by || '',
    targets: targets.c || 0,
    readyTargets: targets.ready || 0,
    last: lastRun(site.id)
  };
}

function list() {
  // 9.4.0: custom sites have no NetBox site of their own: nothing to schedule
  const sites = db.prepare("SELECT id, name FROM sites WHERE COALESCE(kind, '') != 'custom' ORDER BY name COLLATE NOCASE").all();
  const rows = new Map(db.prepare('SELECT * FROM discovery_schedules').all().map((r) => [r.site_id, r]));
  return {
    schedules: sites.map((s) => toPublic(s, rows.get(s.id))),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'server time',
    serverTime: now()
  };
}

function update(siteId, body = {}, username = '') {
  const site = db.prepare("SELECT id, name FROM sites WHERE id = ? AND COALESCE(kind, '') != 'custom'").get(String(siteId));
  if (!site) throw new DiscoveryError('Site not found', 404);
  const cur = db.prepare('SELECT * FROM discovery_schedules WHERE site_id = ?').get(site.id);
  let s;
  try {
    s = calc.normalize({ ...(cur ? scheduleOf(cur) : {}), ...body });
  } catch (err) {
    throw new DiscoveryError(err.message);
  }
  const enabled = body.enabled !== undefined ? Boolean(body.enabled) : Boolean(cur?.enabled);
  const writeAuto = body.writeAuto !== undefined ? Boolean(body.writeAuto) : cur ? Boolean(cur.write_auto) : true;
  const backupConfigs = body.backupConfigs !== undefined ? Boolean(body.backupConfigs) : Boolean(cur?.backup_configs);
  const t = now();
  const next = enabled ? calc.nextRun(s, t, cur?.last_run_at || null) : null;
  db.prepare(
    `INSERT INTO discovery_schedules (site_id, enabled, mode, time, weekdays, interval_hours, write_auto, next_run_at, last_run_at, updated_by, created_at, updated_at)
     VALUES (@site, @en, @mode, @time, @wd, @ih, @wa, @next, NULL, @by, @t, @t)
     ON CONFLICT(site_id) DO UPDATE SET enabled = @en, mode = @mode, time = @time, weekdays = @wd, interval_hours = @ih,
       write_auto = @wa, next_run_at = @next, updated_by = @by, updated_at = @t`
  ).run({ site: site.id, en: enabled ? 1 : 0, mode: s.mode, time: s.time, wd: JSON.stringify(s.weekdays), ih: s.intervalHours, wa: writeAuto ? 1 : 0, next, by: username || '', t });
  db.prepare('UPDATE discovery_schedules SET backup_configs = ? WHERE site_id = ?').run(backupConfigs ? 1 : 0, site.id);
  if (!enabled) alerts.resolve(`schedule:${site.id}`);
  return toPublic(site, db.prepare('SELECT * FROM discovery_schedules WHERE site_id = ?').get(site.id));
}

function history(siteId, limit = 20) {
  return db.prepare('SELECT * FROM discovery_schedule_runs WHERE site_id = ? ORDER BY created_at DESC LIMIT ?').all(String(siteId), Math.min(100, Number(limit) || 20)).map(runToPublic);
}

/** running scheduled runs (activity bar) and the ones that finished in the last 15 minutes */
function recentRuns() {
  const since = now() - 15 * 60 * 1000;
  return db
    .prepare(
      `SELECT r.*, s.name AS site_name FROM discovery_schedule_runs r LEFT JOIN sites s ON s.id = r.site_id
       WHERE r.status IN ('reading', 'applying', 'refreshing') OR COALESCE(r.finished_at, r.created_at) >= ?
       ORDER BY r.created_at DESC LIMIT 10`
    )
    .all(since)
    .map((r) => ({ ...runToPublic(r), siteName: r.site_name || r.site_id }));
}

// ------------------------------------------------------------------ running
const setRun = (id, fields) => {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE discovery_schedule_runs SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => fields[k]), now(), id);
};

/** start the scheduled run of a site now (the schedule, a catch-up, or "Run now") */
function runSite(siteId, trigger = 'schedule', username = '') {
  const site = db.prepare('SELECT id, name, netboxSiteId, netboxSiteSlug FROM sites WHERE id = ?').get(String(siteId));
  if (!site) throw new DiscoveryError('Site not found', 404);
  const active = db.prepare(`SELECT * FROM discovery_schedule_runs WHERE site_id = ? AND status IN (${ACTIVE.map(() => '?').join(',')})`).get(site.id, ...ACTIVE);
  if (active) {
    if (trigger === 'manual') throw new DiscoveryError(`A scheduled run of ${site.name} is still going`, 409);
    return runToPublic(active);
  }
  const sched = db.prepare('SELECT * FROM discovery_schedules WHERE site_id = ?').get(site.id);
  const writeAuto = sched ? Boolean(sched.write_auto) : true;
  const id = crypto.randomUUID();
  const t = now();
  db.prepare(
    `INSERT INTO discovery_schedule_runs (id, site_id, trigger, status, step_message, created_at, updated_at) VALUES (?, ?, ?, 'reading', 'Starting…', ?, ?)`
  ).run(id, site.id, trigger === 'manual' ? `manual:${username}` : trigger, t, t);
  if (sched) db.prepare('UPDATE discovery_schedules SET last_run_at = ? WHERE site_id = ?').run(t, site.id);

  let run;
  try {
    if (!svc.collectorsOnline().length) throw new DiscoveryError('No collector is online: start topoforge-collector', 409);
    run = inventory.startRun({ scope: 'site', siteId: site.id }, USER.username);
  } catch (err) {
    setRun(id, { status: 'skipped', error: err.message, step_message: '', finished_at: now() });
    alerts.raise(`schedule:${site.id}`, { kind: 'schedule', severity: 'warning', siteId: site.id, title: `Scheduled read of ${site.name} did not run`, detail: err.message });
    if (trigger === 'manual') throw err;
    return runToPublic(db.prepare('SELECT * FROM discovery_schedule_runs WHERE id = ?').get(id));
  }
  setRun(id, { run_id: run.id, targets: run.total, step_message: `Reading ${run.total} device(s)…` });
  // 9.7.0: configuration backups of the same devices (queued now; the collector does them after the reads)
  if (sched?.backup_configs) {
    try {
      require('../configs/configs.service').enqueueMany({ siteId: site.id }, 'schedule');
    } catch (err) {
      console.error('[Discovery] scheduled config backup', site.id, err.message);
    }
  }
  setImmediate(() => pipeline(id, site, run.id, writeAuto).catch((err) => {
    console.error('[Discovery] scheduled run', err);
    setRun(id, { status: 'failed', error: err.message, step_message: '', finished_at: now() });
    alerts.raise(`schedule:${site.id}`, { kind: 'schedule', severity: 'warning', siteId: site.id, title: `Scheduled read of ${site.name} failed`, detail: err.message });
  }));
  return runToPublic(db.prepare('SELECT * FROM discovery_schedule_runs WHERE id = ?').get(id));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pipeline(id, site, runId, writeAuto) {
  // 1. read
  const until = now() + READ_TIMEOUT_MS;
  let run;
  for (;;) {
    run = inventory.getRun(runId);
    const p = run.progress || {};
    setRun(id, { read_ok: p.done || 0, read_failed: p.failed || 0, step_message: `Reading ${(p.done || 0) + (p.failed || 0)}/${run.total}…` });
    if (run.status !== 'running') break;
    if (now() > until) {
      try { inventory.cancelRun(runId); } catch (_) { /* ignore */ }
      throw new Error(`The read did not finish within ${Math.round(READ_TIMEOUT_MS / 3600000)} hours`);
    }
    await sleep(POLL_MS);
  }
  const p = run.progress || {};
  setRun(id, { read_ok: p.done || 0, read_failed: p.failed || 0 });
  if (!p.done) {
    setRun(id, { status: 'failed', error: p.cancelled ? 'The read was cancelled' : 'No device could be read', step_message: '', finished_at: now() });
    alerts.raise(`schedule:${site.id}`, { kind: 'schedule', severity: 'warning', siteId: site.id, title: `Scheduled read of ${site.name}: no device could be read`, detail: 'See the devices in Alerts or Inventory' });
    return;
  }

  // 2. NetBox
  let out = { applied: 0, failed: 0, toReview: 0, warn: '' };
  if (writeAuto) {
    setRun(id, { status: 'applying', step_message: 'Comparing with NetBox…' });
    try {
      out = await inNetboxStep(() => applyAutomatic(runId, USER, { onStep: (m) => setRun(id, { step_message: m }) }));
    } catch (err) {
      out = { applied: 0, failed: 0, toReview: 0, warn: `NetBox changes: ${err.message}` };
    }
    setRun(id, { applied: out.applied || 0, failed: out.failed || 0, to_review: out.toReview || 0, warn: out.warn || '', changeset_id: out.changesetId || null });
  }

  // 3. topology
  let refreshWarn = '';
  if (site.netboxSiteId || site.netboxSiteSlug) {
    setRun(id, { status: 'refreshing', step_message: 'Updating the topology from NetBox…' });
    try {
      await require('../../routes/netbox.routes').performSiteNetboxSync(site.id, { trigger: 'schedule', by: 'schedule', device: '' });
    } catch (err) {
      refreshWarn = `Topology not updated: ${err.message}`;
    }
  }
  const warn = [out.warn, refreshWarn].filter(Boolean).join(' · ');
  setRun(id, { status: 'done', warn, step_message: '', finished_at: now() });

  // alerts
  if (warn) alerts.raise(`schedule:${site.id}`, { kind: 'schedule', severity: 'warning', siteId: site.id, title: `Scheduled read of ${site.name}: not everything was done`, detail: warn });
  else alerts.resolve(`schedule:${site.id}`);
  if (writeAuto) {
    if (out.toReview) {
      alerts.raise(`review:${site.id}`, { kind: 'review', severity: 'info', siteId: site.id, title: `${out.toReview} change(s) for ${site.name} wait for review`, detail: 'Device Discovery › Changes: approve or reject them', count: out.toReview });
    } else if (!out.warn) {
      alerts.resolve(`review:${site.id}`);
    }
  }
}

// ------------------------------------------------------------------ the clock
let timer = null;
function tick({ startup = false } = {}) {
  const t = now();
  const due = db.prepare('SELECT * FROM discovery_schedules WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?').all(t);
  for (const r of due) {
    const s = scheduleOf(r);
    const late = t - r.next_run_at;
    const next = calc.nextRun(s, t, s.mode === 'interval' ? t : r.last_run_at);
    db.prepare('UPDATE discovery_schedules SET next_run_at = ? WHERE site_id = ?').run(next, r.site_id);
    if (late > CATCH_UP_MS) {
      // TopoForge was down far past this run: do not read everything at once at start
      const site = db.prepare('SELECT name FROM sites WHERE id = ?').get(r.site_id);
      if (!site) continue;
      db.prepare(
        `INSERT INTO discovery_schedule_runs (id, site_id, trigger, status, error, created_at, updated_at, finished_at) VALUES (?, ?, 'schedule', 'skipped', ?, ?, ?, ?)`
      ).run(crypto.randomUUID(), r.site_id, `Missed (TopoForge was not running at ${new Date(r.next_run_at).toLocaleString()})`, t, t, t);
      continue;
    }
    try {
      runSite(r.site_id, startup && late > 2 * TICK_MS ? 'catch-up' : 'schedule');
    } catch (err) {
      console.error('[Discovery] schedule', r.site_id, err.message);
    }
  }
}

function start() {
  if (timer) return;
  // schedules of deleted sites
  db.prepare('DELETE FROM discovery_schedules WHERE site_id NOT IN (SELECT id FROM sites)').run();
  const first = setTimeout(() => { try { tick({ startup: true }); } catch (err) { console.error('[Discovery] schedule tick', err); } }, 15 * 1000);
  first.unref?.();
  timer = setInterval(() => { try { tick(); } catch (err) { console.error('[Discovery] schedule tick', err); } }, TICK_MS);
  timer.unref?.();
}

module.exports = { list, update, history, runSite, recentRuns, tick, start };
