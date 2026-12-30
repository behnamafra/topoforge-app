/**
 * Discovery Phase 1: inventory runs and the drift report (read-only - nothing is written to NetBox).
 *
 * A run queues one 'facts' job per enabled target in its scope. The collector executes them
 * (SSH / SNMP / API, `show` commands only). The report joins each job's facts with the linked
 * NetBox device and lists the differences (inventory.compare.js).
 */
const crypto = require('crypto');
const { db } = require('./discovery.db');
const svc = require('./discovery.service');
const { compareDevice, summarize, STATUS_ORDER } = require('./inventory.compare');
const { netboxFetchAll } = require('../../services/netbox.service');
const { getNetboxConfig } = require('../../services/settings.service');

const { DiscoveryError } = svc;
const RUNS_KEEP = 30;
const NETBOX_BATCH = 40; // ids / serials per query string (keeps URLs well under proxy limits)
const now = () => Date.now();

// ------------------------------------------------------------------ runs
function runToPublic(row) {
  if (!row) return null;
  const counts = Object.fromEntries(
    db
      .prepare(
        `SELECT j.status, COUNT(*) AS c FROM discovery_run_jobs rj JOIN discovery_jobs j ON j.id = rj.job_id
         WHERE rj.run_id = ? GROUP BY j.status`
      )
      .all(row.id)
      .map((r) => [r.status, r.c])
  );
  return {
    id: row.id,
    scope: row.scope,
    scopeId: row.scope_id,
    scopeLabel: row.scope_label,
    requestedBy: row.requested_by,
    status: row.status,
    total: row.total,
    progress: {
      queued: counts.queued || 0,
      running: counts.running || 0,
      done: counts.done || 0,
      failed: counts.failed || 0,
      cancelled: counts.cancelled || 0
    },
    createdAt: row.created_at,
    finishedAt: row.finished_at,
    reportAt: row.report_at
  };
}

function finishRunIfComplete(runId) {
  const run = db.prepare('SELECT * FROM discovery_runs WHERE id = ?').get(runId);
  if (!run || run.status !== 'running') return;
  const open = db
    .prepare(
      `SELECT COUNT(*) AS c FROM discovery_run_jobs rj JOIN discovery_jobs j ON j.id = rj.job_id
       WHERE rj.run_id = ? AND j.status IN ('queued', 'running')`
    )
    .get(runId).c;
  if (open === 0) {
    db.prepare("UPDATE discovery_runs SET status = 'done', finished_at = ? WHERE id = ?").run(now(), runId);
    // Phase 5: build (and cache) the report now, so neighbours and unknown targets reach the new-devices inbox
    setImmediate(() => buildReport(runId).catch((err) => console.error('[Discovery] report after run:', err.message)));
  }
}

/** Called after every job result: closes runs whose last job just finished. */
function onJobFinished(jobId) {
  for (const r of db.prepare('SELECT run_id FROM discovery_run_jobs WHERE job_id = ?').all(jobId)) finishRunIfComplete(r.run_id);
}

// Phase 6: with schedules there are many more runs: keep the newest RUNS_KEEP, everything newer than
// the history setting (at most RUNS_MAX), anything running, and runs a change set still works on
const RUNS_MAX = 2000;
function pruneRuns() {
  const { historyDays } = require('./automation.settings').getAutomation();
  const since = now() - historyDays * 24 * 3600 * 1000;
  const old = db
    .prepare(
      `SELECT id FROM (SELECT id, created_at, status, ROW_NUMBER() OVER (ORDER BY created_at DESC) AS n FROM discovery_runs)
       WHERE n > ? AND (created_at < ? OR n > ?) AND status != 'running'
         AND id NOT IN (SELECT run_id FROM discovery_changesets WHERE status IN ('draft', 'applying', 'partial') AND run_id IS NOT NULL)`
    )
    .all(RUNS_KEEP, since, RUNS_MAX);
  const del = db.transaction((ids) => {
    for (const { id } of ids) {
      db.prepare('DELETE FROM discovery_run_jobs WHERE run_id = ?').run(id);
      db.prepare('DELETE FROM discovery_runs WHERE id = ?').run(id);
    }
  });
  del(old);
}

function startRun({ scope, siteId, targetId }, requestedBy) {
  let targets;
  let label;
  if ((scope === 'target' && !targetId) || (scope === 'site' && !siteId)) {
    throw new DiscoveryError(scope === 'site' ? 'siteId is required' : 'targetId is required');
  }
  targetId = targetId ? String(targetId) : null;
  siteId = siteId ? String(siteId) : null;
  if (scope === 'target') {
    const t = db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(targetId);
    if (!t) throw new DiscoveryError('Target not found', 404);
    targets = [t];
    label = t.name;
  } else if (scope === 'site') {
    const site = db.prepare('SELECT id, name FROM sites WHERE id = ?').get(siteId);
    if (!site) throw new DiscoveryError('Site not found', 404);
    targets = db.prepare('SELECT * FROM discovery_targets WHERE site_id = ?').all(siteId);
    label = site.name;
  } else if (scope === 'all') {
    targets = db.prepare('SELECT * FROM discovery_targets').all();
    label = 'All targets';
  } else {
    throw new DiscoveryError("scope must be 'all', 'site' or 'target'");
  }
  const runnable = targets.filter((t) => t.enabled && (t.credential_id || t.snmp_credential_id));
  const skipped = targets.length - runnable.length;
  if (!runnable.length) {
    throw new DiscoveryError(targets.length ? 'No target in this scope is enabled with a credential assigned' : 'No targets in this scope');
  }

  const id = crypto.randomUUID();
  db.transaction(() => {
    db.prepare(
      "INSERT INTO discovery_runs (id, scope, scope_id, scope_label, requested_by, status, total, created_at) VALUES (?, ?, ?, ?, ?, 'running', ?, ?)"
    ).run(id, scope, scope === 'site' ? siteId : scope === 'target' ? targetId : null, label, requestedBy || '', runnable.length, now());
    for (const t of runnable) {
      const job = svc.enqueueJob(t.id, 'facts', requestedBy); // reuses a job already queued for this target
      db.prepare('INSERT OR IGNORE INTO discovery_run_jobs (run_id, job_id, target_id) VALUES (?, ?, ?)').run(id, job.id, t.id);
    }
  })();
  pruneRuns();
  finishRunIfComplete(id);
  return { ...getRun(id), skipped };
}

function getRun(id) {
  const run = runToPublic(db.prepare('SELECT * FROM discovery_runs WHERE id = ?').get(id));
  if (!run) throw new DiscoveryError('Run not found', 404);
  return run;
}

function listRuns(limit = 20) {
  const lim = Math.min(RUNS_KEEP, Math.max(1, Number(limit) || 20));
  return db.prepare('SELECT * FROM discovery_runs ORDER BY created_at DESC LIMIT ?').all(lim).map(runToPublic);
}

function cancelRun(id) {
  const run = db.prepare('SELECT * FROM discovery_runs WHERE id = ?').get(id);
  if (!run) throw new DiscoveryError('Run not found', 404);
  if (run.status !== 'running') return getRun(id);
  const t = now();
  const queued = db
    .prepare(
      `SELECT j.id FROM discovery_jobs j JOIN discovery_run_jobs rj ON rj.job_id = j.id
       WHERE rj.run_id = ? AND j.status = 'queued'`
    )
    .all(id)
    .map((r) => r.id);
  db.transaction(() => {
    // queued jobs are cancelled; a job already running on a device is left to finish
    db.prepare(
      `UPDATE discovery_jobs SET status = 'cancelled', finished_at = ?, error = 'Run cancelled'
       WHERE status = 'queued' AND id IN (SELECT job_id FROM discovery_run_jobs WHERE run_id = ?)`
    ).run(t, id);
    db.prepare("UPDATE discovery_runs SET status = 'cancelled', finished_at = ? WHERE id = ?").run(t, id);
  })();
  queued.forEach(onJobFinished); // another run sharing a cancelled job may now be complete
  return getRun(id);
}

// ------------------------------------------------------------------ NetBox reads (GET only)
const chunks = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));
const qs = (key, values) => values.map((v) => `${key}=${encodeURIComponent(v)}`).join('&');

async function fetchNetboxIndex(deviceIds, serials, unlinked = { names: [], ips: [] }) {
  const devices = new Map();
  for (const part of chunks([...new Set(deviceIds)], NETBOX_BATCH)) {
    for (const d of await netboxFetchAll(`/dcim/devices/?${qs('id', part)}`)) devices.set(d.id, d);
  }
  const bySerial = new Map();
  const remember = (d) => {
    const key = String(d.serial || '').trim().toUpperCase();
    if (!key) return;
    const list = bySerial.get(key) || [];
    if (!list.some((x) => x.id === d.id)) list.push(d);
    bySerial.set(key, list);
  };
  for (const part of chunks([...new Set(serials.filter(Boolean))], NETBOX_BATCH)) {
    for (const d of await netboxFetchAll(`/dcim/devices/?${qs('serial', part)}`)) remember(d);
  }
  // unlinked targets: candidates by name (case-insensitive) and by management IP
  const byName = new Map();
  const byIp = new Map();
  const names = [...new Set((unlinked.names || []).filter(Boolean))];
  for (const part of chunks(names, NETBOX_BATCH)) {
    for (const d of await netboxFetchAll(`/dcim/devices/?${qs('name__ie', part)}`)) {
      const key = String(d.name || '').split('.')[0].toLowerCase();
      byName.set(key, [...(byName.get(key) || []), d]);
      const full = String(d.name || '').toLowerCase();
      if (full !== key) byName.set(full, [...(byName.get(full) || []), d]);
    }
  }
  const ips = [...new Set((unlinked.ips || []).filter(Boolean))];
  for (const part of chunks(ips, NETBOX_BATCH)) {
    for (const a of await netboxFetchAll(`/ipam/ip-addresses/?${qs('address', part)}`)) {
      const devRef = a.assigned_object?.device;
      if (!devRef?.id) continue;
      const host = String(a.address || '').split('/')[0];
      const list = byIp.get(host) || [];
      if (!list.some((x) => x.id === devRef.id)) list.push({ id: devRef.id, name: devRef.name || devRef.display || `#${devRef.id}` });
      byIp.set(host, list);
    }
  }
  const vcIds = [...new Set([...devices.values()].map((d) => d.virtual_chassis?.id).filter(Boolean))];
  const vcMembers = new Map();
  for (const part of chunks(vcIds, NETBOX_BATCH)) {
    for (const d of await netboxFetchAll(`/dcim/devices/?${qs('virtual_chassis_id', part)}`)) {
      const list = vcMembers.get(d.virtual_chassis.id) || [];
      list.push(d);
      vcMembers.set(d.virtual_chassis.id, list);
      remember(d);
    }
  }
  // device_type in a device response has no part_number: read the types once
  const typeIds = [...new Set([...devices.values()].map((d) => d.device_type?.id).filter(Boolean))];
  const types = new Map();
  for (const part of chunks(typeIds, NETBOX_BATCH)) {
    for (const t of await netboxFetchAll(`/dcim/device-types/?${qs('id', part)}`)) types.set(t.id, t);
  }
  for (const d of devices.values()) {
    const t = types.get(d.device_type?.id);
    if (t) d.device_type = { ...d.device_type, part_number: t.part_number || '', model: t.model, slug: t.slug };
  }
  return { devices, bySerial, vcMembers, byName, byIp };
}

/** Phase 3 reads: interfaces of every device that may own a collected interface, IPs, site VLAN groups. */
async function fetchInterfaceIndex(index, items) {
  const withIfaces = items.filter((i) => i.facts && (i.facts.interfaces || []).length && i.target.netboxDeviceId);
  if (!withIfaces.length) return;
  const ownerIds = new Set();
  const hosts = new Set();
  const sites = new Map();
  for (const i of withIfaces) {
    const nb = index.devices.get(Number(i.target.netboxDeviceId));
    if (!nb) continue;
    ownerIds.add(nb.id);
    if (nb.virtual_chassis) for (const m of index.vcMembers.get(nb.virtual_chassis.id) || []) ownerIds.add(m.id);
    for (const m of i.facts.device.members || []) {
      if (m.role === 'fex') for (const d of index.bySerial.get(String(m.serial).toUpperCase()) || []) ownerIds.add(d.id);
    }
    if (nb.site?.slug) sites.set(nb.site.id, nb.site);
    for (const f of i.facts.interfaces) for (const c of f.ipv4 || []) hosts.add(String(c).split('/')[0]);
  }
  // what each device's own target reported: an address reported by two devices is a real duplicate
  index.readHosts = new Map();
  for (const i of withIfaces) {
    const nb = index.devices.get(Number(i.target.netboxDeviceId));
    if (!nb) continue;
    const mine = new Set();
    for (const f of i.facts.interfaces) for (const c of f.ipv4 || []) mine.add(String(c).split('/')[0]);
    const ids = [nb.id, ...(nb.virtual_chassis ? (index.vcMembers.get(nb.virtual_chassis.id) || []).map((m) => m.id) : [])];
    for (const id of ids) {
      if (!index.readHosts.has(id)) index.readHosts.set(id, new Set());
      for (const h of mine) index.readHosts.get(id).add(h);
    }
  }
  index.ifacesByDevice = new Map();
  for (const part of chunks([...ownerIds], 20)) {
    for (const n of await netboxFetchAll(`/dcim/interfaces/?${qs('device_id', part)}`)) {
      const id = n.device?.id;
      if (!index.ifacesByDevice.has(id)) index.ifacesByDevice.set(id, []);
      index.ifacesByDevice.get(id).push(n);
    }
  }
  index.ipsByHost = new Map();
  for (const part of chunks([...hosts], NETBOX_BATCH)) {
    for (const a of await netboxFetchAll(`/ipam/ip-addresses/?${qs('address', part)}`)) {
      const h = String(a.address).split('/')[0];
      if (!index.ipsByHost.has(h)) index.ipsByHost.set(h, []);
      index.ipsByHost.get(h).push(a);
    }
  }
  // decided 2026-12-14: discovered VLANs live in one VLAN group per site, slug "<site-slug>-vlans"
  index.vlanGroups = new Map();
  const slugs = [...sites.values()].map((s) => `${s.slug}-vlans`);
  const groups = [];
  for (const part of chunks(slugs, NETBOX_BATCH)) groups.push(...(await netboxFetchAll(`/ipam/vlan-groups/?${qs('slug', part)}`)));
  for (const [siteId, site] of sites) {
    const g = groups.find((x) => x.slug === `${site.slug}-vlans`);
    index.vlanGroups.set(siteId, { site, group: g ? { id: g.id, name: g.name, slug: g.slug } : null, vids: [] });
  }
  for (const entry of index.vlanGroups.values()) {
    if (entry.group) entry.vids = (await netboxFetchAll(`/ipam/vlans/?group_id=${entry.group.id}`)).map((v) => v.vid);
  }
}

/**
 * Phase 4 reads: the NetBox devices LLDP/CDP neighbours point at (by name, serial or management IP),
 * their VC members, and the interfaces of all of them (with cable / link peer fields).
 */
async function fetchNeighborIndex(index, items) {
  const remote = { byName: new Map(), bySerial: new Map(), byIp: new Map(), vcMembers: new Map(index.vcMembers || []) };
  index.remote = remote;
  const withNb = items.filter((i) => i.facts && (i.facts.neighbors || []).length && i.target.netboxDeviceId);
  if (!withNb.length || !index.ifacesByDevice) return;
  const names = new Set();
  const serials = new Set();
  const ips = new Set();
  for (const i of withNb) {
    for (const n of i.facts.neighbors) {
      if (n.remote_name) names.add(String(n.remote_name).split('.')[0]);
      if (n.remote_serial) serials.add(String(n.remote_serial).toUpperCase());
      if (n.remote_mgmt_ip) ips.add(n.remote_mgmt_ip);
    }
  }
  const found = new Map();
  for (const part of chunks([...names], NETBOX_BATCH)) {
    for (const d of await netboxFetchAll(`/dcim/devices/?${qs('name__ie', part)}`)) found.set(d.id, d);
  }
  for (const part of chunks([...serials], NETBOX_BATCH)) {
    for (const d of await netboxFetchAll(`/dcim/devices/?${qs('serial', part)}`)) found.set(d.id, d);
  }
  const ipOwner = new Map();
  for (const part of chunks([...ips], NETBOX_BATCH)) {
    for (const a of await netboxFetchAll(`/ipam/ip-addresses/?${qs('address', part)}`)) {
      const devId = a.assigned_object?.device?.id;
      if (devId) ipOwner.set(String(a.address).split('/')[0], devId);
    }
  }
  const missingIds = [...new Set(ipOwner.values())].filter((id) => !found.has(id));
  for (const part of chunks(missingIds, NETBOX_BATCH)) {
    for (const d of await netboxFetchAll(`/dcim/devices/?${qs('id', part)}`)) found.set(d.id, d);
  }
  const vcIds = [...new Set([...found.values()].map((d) => d.virtual_chassis?.id).filter((id) => id && !remote.vcMembers.has(id)))];
  for (const part of chunks(vcIds, NETBOX_BATCH)) {
    for (const d of await netboxFetchAll(`/dcim/devices/?${qs('virtual_chassis_id', part)}`)) {
      remote.vcMembers.set(d.virtual_chassis.id, [...(remote.vcMembers.get(d.virtual_chassis.id) || []), d]);
    }
  }
  const add = (map, key, d) => {
    if (!key) return;
    const list = map.get(key) || [];
    if (!list.some((x) => x.id === d.id)) list.push(d);
    map.set(key, list);
  };
  for (const d of found.values()) {
    add(remote.byName, String(d.name || '').toLowerCase().split('.')[0], d);
    add(remote.bySerial, String(d.serial || '').trim().toUpperCase(), d);
  }
  for (const [ip, id] of ipOwner) if (found.has(id)) remote.byIp.set(ip, found.get(id));
  const ifaceIds = new Set([...found.keys()]);
  for (const list of remote.vcMembers.values()) for (const d of list) ifaceIds.add(d.id);
  const todo = [...ifaceIds].filter((id) => !index.ifacesByDevice.has(id));
  for (const part of chunks(todo, 20)) {
    for (const n of await netboxFetchAll(`/dcim/interfaces/?${qs('device_id', part)}`)) {
      const id = n.device?.id;
      if (!index.ifacesByDevice.has(id)) index.ifacesByDevice.set(id, []);
      index.ifacesByDevice.get(id).push(n);
    }
  }
}

// ------------------------------------------------------------------ report
function runJobs(runId) {
  return db
    .prepare(
      `SELECT rj.target_id, j.id AS job_id, j.status, j.error, r.data_json
       FROM discovery_run_jobs rj
       JOIN discovery_jobs j ON j.id = rj.job_id
       LEFT JOIN discovery_results r ON r.job_id = j.id
       WHERE rj.run_id = ?`
    )
    .all(runId);
}

async function buildReport(runId, { refresh = false } = {}) {
  const runRow = db.prepare('SELECT * FROM discovery_runs WHERE id = ?').get(runId);
  if (!runRow) throw new DiscoveryError('Run not found', 404);
  if (runRow.status !== 'running' && runRow.report_json && !refresh) return JSON.parse(runRow.report_json);

  const items = runJobs(runId).map((j) => {
    const targetRow = db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(j.target_id);
    let facts = null;
    try {
      facts = j.data_json ? JSON.parse(j.data_json) : null;
    } catch (_) {
      facts = null;
    }
    return {
      target: targetRow
        ? { id: targetRow.id, name: targetRow.name, mgmtIp: targetRow.mgmt_ip, netboxDeviceId: targetRow.netbox_device_id, siteId: targetRow.site_id }
        : { id: j.target_id, name: '(deleted target)', mgmtIp: '', netboxDeviceId: null },
      job: { status: j.status, error: j.error },
      facts: facts && facts.kind === 'facts' ? facts : null
    };
  });

  const nbCfg = getNetboxConfig();
  let netboxError = null;
  let index = { devices: new Map(), bySerial: new Map(), vcMembers: new Map() };
  if (!nbCfg.url || !nbCfg.token) {
    netboxError = 'NetBox is not configured';
  } else {
    const ids = items.map((i) => i.target.netboxDeviceId).filter(Boolean);
    const serials = items.flatMap((i) => (i.facts ? [i.facts.device.serial, ...(i.facts.device.members || []).map((m) => m.serial)] : []));
    try {
      const loose = items.filter((i) => i.facts && !i.target.netboxDeviceId);
      const unlinked = {
        names: loose.flatMap((i) => [i.target.name, i.facts.device.hostname].map((n) => String(n || '').trim().split('.')[0]).filter(Boolean)),
        ips: loose.map((i) => i.target.mgmtIp)
      };
      index = await fetchNetboxIndex(ids, serials, unlinked);
      await fetchInterfaceIndex(index, items);
      await fetchNeighborIndex(index, items);
    } catch (err) {
      netboxError = `NetBox read failed: ${err.message}`;
    }
  }

  const rows = items
    .map((i) =>
      compareDevice({
        target: i.target,
        job: i.job,
        facts: i.facts,
        nb: i.target.netboxDeviceId ? index.devices.get(Number(i.target.netboxDeviceId)) || null : null,
        index,
        netboxError: i.facts ? netboxError : null
      })
    )
    .sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || a.name.localeCompare(b.name));

  const osFields = [...new Set(rows.map((r) => r.netbox?.osVersionField).filter(Boolean))];
  const vlanSites = index.vlanGroups
    ? Object.fromEntries([...index.vlanGroups].map(([id, v]) => [id, { site: v.site, group: v.group, vids: v.vids }]))
    : {};
  const report = {
    run: runToPublic(runRow),
    vlanSites,
    generatedAt: now(),
    netbox: { configured: Boolean(nbCfg.url && nbCfg.token), error: netboxError, osVersionField: osFields[0] || null },
    summary: summarize(rows),
    rows
  };
  // cache only complete reports of finished runs; partial or NetBox-failed reports are rebuilt on demand
  if (runRow.status !== 'running' && !netboxError) {
    try {
      report.newDevices = require('./newdevices.service').ingestReport(items, rows);
    } catch (err) {
      console.error('[Discovery] new-devices inbox:', err.message);
    }
    db.prepare('UPDATE discovery_runs SET report_json = ?, report_at = ? WHERE id = ?').run(JSON.stringify(report), report.generatedAt, runId);
  }
  return report;
}

// ------------------------------------------------------------------ CSV
const CSV_COLUMNS = [
  ['name', (r) => r.name],
  ['mgmt_ip', (r) => r.mgmtIp],
  ['status', (r) => r.status],
  ['netbox_id', (r) => r.netbox?.id ?? r.netboxDeviceId ?? ''],
  ['netbox_name', (r) => r.netbox?.name || ''],
  ['device_hostname', (r) => r.device?.hostname || ''],
  ['device_model', (r) => r.device?.model || ''],
  ['netbox_model', (r) => r.netbox?.partNumber || r.netbox?.model || ''],
  ['device_serial', (r) => r.device?.serial || ''],
  ['netbox_serial', (r) => r.netbox?.serial || ''],
  ['device_os_version', (r) => r.device?.os_version || ''],
  ['netbox_os_version', (r) => r.netbox?.osVersion ?? ''],
  ['members', (r) => (r.device?.members || []).map((m) => `${m.role === 'fex' ? 'FEX' : ''}${m.position ?? '?'}:${m.serial}`).join(' ')],
  ['issues', (r) => r.issues.map((i) => `[${i.severity}] ${i.message}`).join(' | ')],
  ['error', (r) => r.error || ''],
  ['collected_at', (r) => r.collectedAt || '']
];

function csvCell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // spreadsheet formula injection
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function reportToCsv(report) {
  const lines = [CSV_COLUMNS.map(([h]) => h).join(',')];
  for (const r of report.rows) lines.push(CSV_COLUMNS.map(([, f]) => csvCell(f(r))).join(','));
  return `﻿${lines.join('\r\n')}\r\n`; // BOM: Excel opens UTF-8 correctly
}

svc.onJobsFinished((jobIds) => jobIds.forEach(onJobFinished));

module.exports = { startRun, getRun, listRuns, cancelRun, buildReport, reportToCsv, onJobFinished, finishRunIfComplete, csvCell, pruneRuns };
