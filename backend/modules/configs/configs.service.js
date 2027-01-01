'use strict';
/**
 * Phase 13 (9.7.0): configuration archive.
 *
 *   back up  = a "config" job for the collector (>= 0.6.0): show running-config / display set / FortiGate API backup
 *   store    = a new version only when the normalized text changed (secrets hidden, volatile lines removed);
 *              otherwise the latest version gets "last seen" and one more read
 *   show     = secrets hidden (•••); the device's full text only through the admin download (audit log)
 *   alerts   = config_changed:<target> (info) when a device's configuration changed;
 *              config_failed:<target> (warning) when a scheduled backup failed, resolved by the next good one
 *   keep     = Automation: versions newer than configKeepDays, and always the newest configKeepMin of each device
 *   deleted  = 9.7.1: a deleted target's versions stay (Configs > Deleted devices) until configKeepDays after they were
 *              last seen (no minimum); a new target with the same name takes the history over; "Delete history" ends it
 */
const crypto = require('crypto');
const { db } = require('../discovery/discovery.db');
const svc = require('../discovery/discovery.service');
const alerts = require('../discovery/alerts.service');
const { getAutomation } = require('../discovery/automation.settings');
const { encrypt, decrypt } = require('../../services/crypto.service');
const { recordAuditLog } = require('../../services/auditLog.service');
const calc = require('./configs.calc');

const { DiscoveryError } = svc;
const now = () => Date.now();
const DAY = 24 * 3600 * 1000;
const LEASE_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 2;
const JOB_TIMEOUT_SEC = 60;
const MAX_TEXT = 40 * 1024 * 1024;

// ------------------------------------------------------------------ jobs
function jobToPublic(j) {
  return j && {
    id: j.id, targetId: j.target_id, kind: 'config', status: j.status, attempts: j.attempts, error: j.error,
    requestedBy: j.requested_by, createdAt: j.created_at, startedAt: j.started_at, finishedAt: j.finished_at
  };
}

function canBackUp(target) {
  if (!target.credential_id) return 'no SSH or API credential (SNMP cannot read a configuration)';
  if (target.driver === 'snmp') return 'read over SNMP only';
  return '';
}

/** queue a backup of one target (idempotent: a queued or running one is returned) */
function enqueue(targetId, requestedBy = '') {
  const target = db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(String(targetId));
  if (!target) throw new DiscoveryError('Target not found', 404);
  const why = canBackUp(target);
  if (why) throw new DiscoveryError(`${target.name}: cannot back up the configuration: ${why}`);
  const pending = db.prepare("SELECT * FROM config_jobs WHERE target_id = ? AND status IN ('queued', 'running')").get(target.id);
  if (pending) return jobToPublic(pending);
  const id = crypto.randomUUID();
  db.prepare("INSERT INTO config_jobs (id, target_id, status, requested_by, created_at) VALUES (?, ?, 'queued', ?, ?)").run(id, target.id, requestedBy || '', now());
  return jobToPublic(db.prepare('SELECT * FROM config_jobs WHERE id = ?').get(id));
}

/** queue backups of several targets, or of every target of a site; devices that cannot be backed up are listed */
function enqueueMany({ targetIds = null, siteId = null } = {}, requestedBy = '') {
  let targets;
  if (Array.isArray(targetIds) && targetIds.length) {
    targets = targetIds.slice(0, 5000).map((id) => db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(String(id))).filter(Boolean);
  } else if (siteId) {
    targets = db.prepare('SELECT * FROM discovery_targets WHERE site_id = ? AND enabled = 1').all(String(siteId));
  } else {
    throw new DiscoveryError('targetIds or siteId is required');
  }
  const queued = [], skipped = [];
  for (const t of targets) {
    const why = !t.enabled ? 'disabled' : canBackUp(t);
    if (why) { skipped.push({ targetId: t.id, name: t.name, reason: why }); continue; }
    queued.push(enqueue(t.id, requestedBy));
  }
  return { queued: queued.length, skipped, jobs: queued };
}

function getJob(id) {
  const j = db.prepare('SELECT * FROM config_jobs WHERE id = ?').get(String(id));
  if (!j) throw new DiscoveryError('Backup job not found', 404);
  return jobToPublic(j);
}

const isConfigJob = (id) => Boolean(db.prepare('SELECT 1 FROM config_jobs WHERE id = ?').get(String(id)));

/** the platform seen by the last inventory read helps the collector pick the SSH driver for "auto" targets */
function platformHint(targetId) {
  const r = db.prepare('SELECT data_json FROM discovery_results WHERE target_id = ? ORDER BY collected_at DESC LIMIT 1').get(targetId);
  if (!r) return null;
  try { return JSON.parse(r.data_json)?.device?.platform || null; } catch (_) { return null; }
}

const leaseTx = db.transaction((collectorId) => {
  const t = now();
  const expired = db.prepare("SELECT id FROM config_jobs WHERE status = 'running' AND lease_until < ? AND attempts >= ?").all(t, MAX_ATTEMPTS).map((r) => r.id);
  db.prepare(
    `UPDATE config_jobs SET status = 'failed', finished_at = ?, error = 'Collector lease expired ' || attempts || ' times'
     WHERE status = 'running' AND lease_until < ? AND attempts >= ?`
  ).run(t, t, MAX_ATTEMPTS);
  leaseTx.expired = expired;
  const job = db.prepare(
    `SELECT j.* FROM config_jobs j JOIN discovery_targets tg ON tg.id = j.target_id
     WHERE tg.enabled = 1
       AND (j.status = 'queued' OR (j.status = 'running' AND j.lease_until < ?))
       AND NOT EXISTS (SELECT 1 FROM config_jobs r JOIN discovery_targets rt ON rt.id = r.target_id
                       WHERE r.status = 'running' AND r.lease_until >= ? AND rt.mgmt_ip = tg.mgmt_ip AND r.id != j.id)
       AND NOT EXISTS (SELECT 1 FROM discovery_jobs d JOIN discovery_targets dt ON dt.id = d.target_id
                       WHERE d.status = 'running' AND d.lease_until >= ? AND dt.mgmt_ip = tg.mgmt_ip)
     ORDER BY j.created_at LIMIT 1`
  ).get(t, t, t);
  if (!job) return null;
  db.prepare(
    "UPDATE config_jobs SET status = 'running', lease_owner = ?, lease_until = ?, attempts = attempts + 1, started_at = COALESCE(started_at, ?) WHERE id = ?"
  ).run(collectorId, t + LEASE_MS, t, job.id);
  return job;
});

function lease(collectorId) {
  leaseTx.expired = [];
  const job = leaseTx(collectorId);
  for (const id of leaseTx.expired) afterJob(id);
  if (!job) return null;
  const target = db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(job.target_id);
  db.prepare(
    `INSERT INTO config_state (target_id, last_attempt_at) VALUES (?, ?)
     ON CONFLICT(target_id) DO UPDATE SET last_attempt_at = excluded.last_attempt_at`
  ).run(target.id, now());
  return {
    job: { id: job.id, kind: 'config', attempt: job.attempts + 1 },
    target: {
      id: target.id, name: target.name, mgmt_ip: target.mgmt_ip, driver: target.driver,
      netbox_device_id: target.netbox_device_id, platform_hint: platformHint(target.id)
    },
    credentials: { primary: svc.credentialForCollector(target.credential_id), snmp: svc.credentialForCollector(target.snmp_credential_id) },
    timeout_sec: JOB_TIMEOUT_SEC
  };
}

function validResult(data, job) {
  if (!data || typeof data !== 'object') return 'no data';
  if (data.schema !== 'config/v1' || data.kind !== 'config') return 'not a config/v1 result';
  if (!calc.FORMATS.includes(data.format)) return `unknown format ${data.format}`;
  if (typeof data.text !== 'string' || !data.text.trim()) return 'empty configuration';
  if (data.text.length > MAX_TEXT) return 'configuration too large';
  if (data.target?.target_id !== job.target_id) return 'result target does not match the job target';
  return '';
}

/** the collector's answer: store a new version when the configuration changed */
function complete(jobId, collectorId, { status, data, error }) {
  const job = db.prepare('SELECT * FROM config_jobs WHERE id = ?').get(String(jobId));
  if (!job) throw new DiscoveryError('Job not found', 404);
  if (job.status !== 'running' || job.lease_owner !== collectorId) throw new DiscoveryError('Job is not leased by this collector', 409);
  let stored = null;
  if (status === 'done') {
    const bad = validResult(data, job);
    if (bad) { status = 'failed'; error = `Result does not match config/v1: ${bad}`; }
  }
  const t = now();
  db.transaction(() => {
    if (status === 'done') {
      stored = store(job.target_id, data, t);
      db.prepare(
        `INSERT INTO config_state (target_id, last_attempt_at, last_ok_at, last_error, last_changed_at) VALUES (?, ?, ?, '', ?)
         ON CONFLICT(target_id) DO UPDATE SET last_ok_at = excluded.last_ok_at, last_error = '',
           last_changed_at = COALESCE(excluded.last_changed_at, config_state.last_changed_at)`
      ).run(job.target_id, t, t, stored.changed && stored.previous ? t : null);
    } else {
      db.prepare(
        `INSERT INTO config_state (target_id, last_attempt_at, last_error) VALUES (?, ?, ?)
         ON CONFLICT(target_id) DO UPDATE SET last_error = excluded.last_error`
      ).run(job.target_id, t, String(error || 'failed').slice(0, 1000));
    }
    db.prepare("UPDATE config_jobs SET status = ?, error = ?, finished_at = ?, lease_until = NULL WHERE id = ?")
      .run(status === 'done' ? 'done' : 'failed', status === 'done' ? '' : String(error || 'failed').slice(0, 2000), t, job.id);
  })();
  afterJob(job.id, stored);
  return { ...getJob(job.id), stored };
}

/** alerts and retention after a job ended */
function afterJob(jobId, stored = null) {
  const j = db.prepare('SELECT j.*, t.name AS target_name, t.site_id FROM config_jobs j LEFT JOIN discovery_targets t ON t.id = j.target_id WHERE j.id = ?').get(jobId);
  if (!j) return;
  try {
    if (j.status === 'done') {
      alerts.resolve(`config_failed:${j.target_id}`);
      if (stored?.changed && stored.previous) {
        const prev = db.prepare('SELECT count FROM discovery_alerts WHERE key = ? AND resolved_at IS NULL').get(`config_changed:${j.target_id}`);
        alerts.raise(`config_changed:${j.target_id}`, {
          kind: 'config_changed', severity: 'info', siteId: j.site_id, targetId: j.target_id,
          title: `${j.target_name || 'A device'}: configuration changed (+${stored.added} −${stored.removed})`,
          detail: 'Device Discovery › Configs shows what changed',
          count: (prev?.count || 0) + 1
        });
      }
      prune(j.target_id);
    } else if (j.status === 'failed' && j.requested_by === 'schedule') {
      const prev = db.prepare('SELECT count FROM discovery_alerts WHERE key = ? AND resolved_at IS NULL').get(`config_failed:${j.target_id}`);
      alerts.raise(`config_failed:${j.target_id}`, {
        kind: 'config_failed', severity: 'warning', siteId: j.site_id, targetId: j.target_id,
        title: `${j.target_name || 'A device'}: configuration backup failed`, detail: j.error || 'failed', count: (prev?.count || 0) + 1
      });
    }
  } catch (err) {
    console.error('[Configs] after job:', err.message);
  }
}

// ------------------------------------------------------------------ versions
function store(targetId, data, t = now()) {
  const text = data.text.replace(/\r\n?/g, '\n');
  const norm = calc.normalize(text, data.format);
  const hash = calc.hashOf(norm);
  const latest = db.prepare('SELECT * FROM config_snapshots WHERE target_id = ? ORDER BY collected_at DESC, rowid DESC LIMIT 1').get(targetId);
  if (latest && latest.hash === hash) {
    db.prepare('UPDATE config_snapshots SET last_seen_at = ?, reads = reads + 1 WHERE id = ?').run(t, latest.id);
    return { changed: false, snapshotId: latest.id, previous: latest.id };
  }
  let added = null, removed = null;
  if (latest) {
    const d = calc.diffLines(calc.normalize(decrypt(latest.text_enc), latest.format), norm, { maxLines: 1 });
    added = d.added; removed = d.removed;
  }
  const id = crypto.randomUUID();
  db.prepare(
    `INSERT INTO config_snapshots (id, target_id, collected_at, last_seen_at, reads, hash, format, size, line_count, added, removed, driver, text_enc)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, targetId, t, t, hash, data.format, Buffer.byteLength(text), text.split('\n').length, added, removed, String(data.driver || '').slice(0, 60), encrypt(text));
  return { changed: true, snapshotId: id, previous: latest ? latest.id : null, added: added || 0, removed: removed || 0 };
}

const snapToPublic = (s) => ({
  id: s.id, targetId: s.target_id, collectedAt: s.collected_at, lastSeenAt: s.last_seen_at, reads: s.reads,
  hash: s.hash.slice(0, 12), format: s.format, size: s.size, lines: s.line_count, added: s.added, removed: s.removed, driver: s.driver
});

function getSnapshotRow(id) {
  const s = db.prepare('SELECT * FROM config_snapshots WHERE id = ?').get(String(id));
  if (!s) throw new DiscoveryError('Configuration version not found', 404);
  return s;
}

/** devices with their backup state (one site, or all) */
function listTargets(siteId = null) {
  const rows = db.prepare(
    `SELECT t.*, s.name AS site_name, st.last_attempt_at, st.last_ok_at, st.last_error, st.last_changed_at,
       (SELECT COUNT(*) FROM config_snapshots c WHERE c.target_id = t.id) AS versions,
       (SELECT MAX(collected_at) FROM config_snapshots c WHERE c.target_id = t.id) AS latest_at,
       (SELECT j.status FROM config_jobs j WHERE j.target_id = t.id ORDER BY j.created_at DESC LIMIT 1) AS job_status
     FROM discovery_targets t LEFT JOIN sites s ON s.id = t.site_id LEFT JOIN config_state st ON st.target_id = t.id
     ${siteId ? 'WHERE t.site_id = ?' : ''}
     ORDER BY t.name COLLATE NOCASE`
  ).all(...(siteId ? [String(siteId)] : []));
  return rows.map((r) => ({
    targetId: r.id, name: r.name, mgmtIp: r.mgmt_ip, driver: r.driver, siteId: r.site_id, siteName: r.site_name || null,
    enabled: Boolean(r.enabled), canBackUp: !canBackUp(r), reason: canBackUp(r),
    versions: r.versions, latestAt: r.latest_at, lastAttemptAt: r.last_attempt_at, lastOkAt: r.last_ok_at,
    lastError: r.last_error || '', lastChangedAt: r.last_changed_at, jobStatus: r.job_status || null
  }));
}

/** a device's name and state: a live target, or a deleted device whose versions are still kept */
function deviceOf(targetId) {
  const live = db.prepare('SELECT id, name, mgmt_ip, site_id FROM discovery_targets WHERE id = ?').get(String(targetId));
  if (live) return { id: live.id, name: live.name, mgmtIp: live.mgmt_ip, siteId: live.site_id, deleted: false, deletedAt: null };
  const gone = db.prepare('SELECT * FROM config_devices WHERE target_id = ?').get(String(targetId));
  if (gone) return { id: gone.target_id, name: gone.name, mgmtIp: gone.mgmt_ip, siteId: gone.site_id, deleted: true, deletedAt: gone.deleted_at };
  return null;
}

/**
 * when each version goes: null = kept (one of the newest configKeepMin of a live device);
 * a deleted device keeps no minimum, so all of it is gone at purgeAt
 */
function expiry(rows, deleted) {
  const { configKeepDays, configKeepMin } = getAutomation();
  const keep = configKeepDays * DAY;
  const at = new Map();
  rows.forEach((s, i) => at.set(s.id, !deleted && i < configKeepMin ? null : s.last_seen_at + keep));
  const purgeAt = deleted && rows.length ? Math.max(...rows.map((s) => s.last_seen_at)) + keep : null;
  return { at, purgeAt, keepDays: configKeepDays, keepMin: configKeepMin };
}

function listSnapshots(targetId) {
  const dev = deviceOf(targetId);
  if (!dev) throw new DiscoveryError('Device not found', 404);
  const rows = db.prepare('SELECT * FROM config_snapshots WHERE target_id = ? ORDER BY collected_at DESC, rowid DESC').all(dev.id);
  const ex = expiry(rows, dev.deleted);
  return {
    targetId: dev.id, name: dev.name, mgmtIp: dev.mgmtIp, deleted: dev.deleted, deletedAt: dev.deletedAt,
    purgeAt: ex.purgeAt, keepDays: ex.keepDays, keepMin: ex.keepMin,
    snapshots: rows.map((s) => ({ ...snapToPublic(s), expiresAt: ex.at.get(s.id) }))
  };
}

/** devices deleted from Discovery whose versions are still kept (one site, or all) */
function listDeleted(siteId = null) {
  const rows = db.prepare(
    `SELECT d.*, s.name AS site_name FROM config_devices d LEFT JOIN sites s ON s.id = d.site_id
     ${siteId ? 'WHERE d.site_id = ?' : ''} ORDER BY d.name COLLATE NOCASE`
  ).all(...(siteId ? [String(siteId)] : []));
  return rows.map((d) => {
    const snaps = db.prepare('SELECT id, last_seen_at, collected_at FROM config_snapshots WHERE target_id = ? ORDER BY collected_at DESC, rowid DESC').all(d.target_id);
    const ex = expiry(snaps, true);
    return {
      targetId: d.target_id, name: d.name, mgmtIp: d.mgmt_ip, siteId: d.site_id, siteName: d.site_name || null,
      deleted: true, deletedAt: d.deleted_at, versions: snaps.length, latestAt: snaps[0]?.collected_at || null, purgeAt: ex.purgeAt
    };
  });
}

/** 9.7.1: a deleted device's history continues under a target with the same name (case and spaces ignored) */
function reattachByName(targetId) {
  const target = db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(String(targetId));
  if (!target) return 0;
  const key = String(target.name || '').trim().toLowerCase();
  if (!key) return 0;
  const olds = db.prepare('SELECT * FROM config_devices WHERE lower(trim(name)) = ? AND target_id != ?').all(key, target.id);
  if (!olds.length) return 0;
  let moved = 0;
  db.transaction(() => {
    for (const o of olds) {
      moved += db.prepare('UPDATE config_snapshots SET target_id = ? WHERE target_id = ?').run(target.id, o.target_id).changes;
      const has = db.prepare('SELECT 1 FROM config_state WHERE target_id = ?').get(target.id);
      if (has) db.prepare('DELETE FROM config_state WHERE target_id = ?').run(o.target_id);
      else db.prepare('UPDATE config_state SET target_id = ? WHERE target_id = ?').run(target.id, o.target_id);
      db.prepare('DELETE FROM config_devices WHERE target_id = ?').run(o.target_id);
    }
  })();
  if (moved) {
    recordAuditLog({
      username: 'system', userRole: '', ipAddress: '', category: 'discovery', action: 'CONFIG_HISTORY_CONTINUED', targetName: target.name,
      details: `${moved} configuration version(s) of the deleted device "${olds[0].name}" continue under the new target ${target.name} (${target.mgmt_ip})`
    });
  }
  return moved;
}

/** 9.7.1: "Delete history" of a deleted device (admin); a live device's versions cannot be deleted this way */
function deleteHistory(targetId) {
  const dev = deviceOf(targetId);
  if (!dev) throw new DiscoveryError('Device not found', 404);
  if (!dev.deleted) throw new DiscoveryError(`${dev.name} is still a Discovery target: delete the target first`, 409);
  let versions = 0;
  db.transaction(() => {
    versions = db.prepare('DELETE FROM config_snapshots WHERE target_id = ?').run(dev.id).changes;
    db.prepare('DELETE FROM config_state WHERE target_id = ?').run(dev.id);
    db.prepare('DELETE FROM config_devices WHERE target_id = ?').run(dev.id);
  })();
  return { name: dev.name, mgmtIp: dev.mgmtIp, versions };
}

/** one version with its secrets hidden */
function getSnapshot(id) {
  const s = getSnapshotRow(id);
  const m = calc.maskSecrets(decrypt(s.text_enc), s.format);
  return { ...snapToPublic(s), text: m.text, maskedCount: m.count };
}

/** the device's own text (admin download) */
function rawSnapshot(id) {
  const s = getSnapshotRow(id);
  const t = deviceOf(s.target_id);
  const ext = s.format === 'fortios' ? 'conf' : 'txt';
  const stamp = new Date(s.collected_at).toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
  const safe = String(t?.name || 'device').replace(/[^\w.-]+/g, '_');
  return { filename: `${safe}-${stamp}.${ext}`, text: decrypt(s.text_enc), name: t?.name || '', collectedAt: s.collected_at };
}

/** differences between two versions of the same device (secrets hidden); b defaults to the one after a */
function diff(aId, bId = null) {
  const a = getSnapshotRow(aId);
  let b = bId ? getSnapshotRow(bId) : null;
  if (!b) {
    b = db.prepare('SELECT * FROM config_snapshots WHERE target_id = ? AND (collected_at > ? OR (collected_at = ? AND rowid > (SELECT rowid FROM config_snapshots WHERE id = ?))) ORDER BY collected_at, rowid LIMIT 1')
      .get(a.target_id, a.collected_at, a.collected_at, a.id);
    if (!b) throw new DiscoveryError('This is the newest version: choose two versions to compare');
  }
  if (a.target_id !== b.target_id) throw new DiscoveryError('Both versions must be of the same device');
  // older first
  const [x, y] = a.collected_at <= b.collected_at ? [a, b] : [b, a];
  const d = calc.diffLines(calc.normalize(decrypt(x.text_enc), x.format), calc.normalize(decrypt(y.text_enc), y.format));
  return { from: snapToPublic(x), to: snapToPublic(y), ...d };
}

// ------------------------------------------------------------------ retention
function prune(targetId = null) {
  const { configKeepDays, configKeepMin } = getAutomation();
  const before = now() - configKeepDays * DAY;
  const targets = targetId ? [targetId] : db.prepare('SELECT DISTINCT target_id FROM config_snapshots').all().map((r) => r.target_id);
  let removed = 0;
  for (const id of targets) {
    const live = db.prepare('SELECT 1 FROM discovery_targets WHERE id = ?').get(id);
    if (live) {
      removed += db.prepare(
        `DELETE FROM config_snapshots WHERE target_id = ? AND last_seen_at < ? AND id NOT IN (
           SELECT id FROM config_snapshots WHERE target_id = ? ORDER BY collected_at DESC, rowid DESC LIMIT ?)`
      ).run(id, before, id, Math.max(1, configKeepMin)).changes;
    } else {
      // 9.7.1: a deleted device keeps no minimum: everything goes configKeepDays after it was last seen
      removed += db.prepare('DELETE FROM config_snapshots WHERE target_id = ? AND last_seen_at < ?').run(id, before).changes;
    }
  }
  // deleted devices with nothing left
  for (const d of db.prepare('SELECT target_id FROM config_devices WHERE target_id NOT IN (SELECT DISTINCT target_id FROM config_snapshots)').all()) {
    db.prepare('DELETE FROM config_devices WHERE target_id = ?').run(d.target_id);
    db.prepare('DELETE FROM config_state WHERE target_id = ?').run(d.target_id);
  }
  // old finished jobs
  db.prepare("DELETE FROM config_jobs WHERE status IN ('done', 'failed', 'cancelled') AND created_at < ?").run(now() - 30 * DAY);
  return removed;
}

// ------------------------------------------------------------------ device panel
/** the backup state of a topology device (for every signed-in user: times and counts, no text) */
function nodeSummary(nodeId) {
  const node = db.prepare('SELECT * FROM nodes WHERE id = ?').get(String(nodeId));
  if (!node) throw new DiscoveryError('Node not found', 404);
  const target = require('../discovery/devicesync.service').targetForNode(node);
  if (!target) return { nodeId: node.id, target: null };
  const st = db.prepare('SELECT * FROM config_state WHERE target_id = ?').get(target.id) || {};
  const latest = db.prepare('SELECT * FROM config_snapshots WHERE target_id = ? ORDER BY collected_at DESC, rowid DESC LIMIT 1').get(target.id);
  const versions = db.prepare('SELECT COUNT(*) AS c FROM config_snapshots WHERE target_id = ?').get(target.id).c;
  return {
    nodeId: node.id,
    target: { id: target.id, name: target.name, canBackUp: !canBackUp(target), reason: canBackUp(target) },
    versions,
    latestAt: latest?.collected_at || null,
    lastSeenAt: latest?.last_seen_at || null,
    lastChangedAt: st.last_changed_at || null,
    lastOkAt: st.last_ok_at || null,
    lastError: st.last_error || '',
    lastChange: latest && latest.added !== null ? { added: latest.added, removed: latest.removed } : null
  };
}

function backupNode(nodeId, requestedBy = '') {
  const node = db.prepare('SELECT * FROM nodes WHERE id = ?').get(String(nodeId));
  if (!node) throw new DiscoveryError('Node not found', 404);
  const target = require('../discovery/devicesync.service').targetForNode(node);
  if (!target) throw new DiscoveryError(`${node.name || 'This device'} is not in Device Discovery yet (add it as a target first)`);
  if (!svc.collectorsOnline().some((c) => (c.capabilities || []).includes('config'))) {
    throw new DiscoveryError('No collector 0.6.0 or newer is online (configuration backups need it)', 409);
  }
  return enqueue(target.id, requestedBy);
}

let timer = null;
function start() {
  if (timer) return;
  const safe = () => { try { prune(); } catch (err) { console.error('[Configs] retention:', err.message); } };
  const first = setTimeout(safe, 90 * 1000);
  first.unref?.();
  timer = setInterval(safe, 6 * 3600 * 1000);
  timer.unref?.();
}

module.exports = {
  enqueue, enqueueMany, getJob, isConfigJob, lease, complete, store,
  listTargets, listSnapshots, getSnapshot, rawSnapshot, diff, prune, nodeSummary, backupNode, start,
  listDeleted, reattachByName, deleteHistory
};
