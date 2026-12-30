/**
 * 8.4.0: "Read device now" (right-click on a device in the topology, admins).
 *
 *   1. the collector reads the device now (an inventory run with just this target)
 *   2. the changes whose policy is "Automatic" are written to NetBox; the rest is left in a change set
 *      for review (Changes tab). Nothing is written when "Allow writing to NetBox" is off, or when a
 *      change set is already open / an apply is running (that would be replaced or raced).
 *   3. the device's site is read from NetBox again, so the topology shows the result
 *
 * Runs in the backend: closing the page does not stop it. Progress is in the activity bar.
 */
const crypto = require('crypto');
const { db } = require('./discovery.db');
const svc = require('./discovery.service');
const inventory = require('./inventory.service');
const { DiscoveryError } = svc;

const now = () => Date.now();
const KEEP = 50;
const READ_TIMEOUT_MS = Number(process.env.TOPOFORGE_DEVICE_READ_TIMEOUT_MS) || 15 * 60 * 1000;
const POLL_MS = Number(process.env.TOPOFORGE_DEVICE_READ_POLL_MS) || 1000;
const ACTIVE = ['reading', 'applying', 'refreshing'];
let netboxStep = Promise.resolve(); // one NetBox step at a time: change sets of two reads must not replace each other

const host = (ip) => String(ip || '').split('/')[0].trim();

const toPublic = (r) => r && {
  id: r.id,
  nodeId: r.node_id,
  nodeName: r.node_name,
  siteId: r.site_id,
  targetId: r.target_id,
  runId: r.run_id,
  changesetId: r.changeset_id,
  status: r.status,
  message: r.step_message,
  applied: r.applied,
  failed: r.failed,
  toReview: r.to_review,
  warn: r.warn,
  error: r.error,
  createdBy: r.created_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  finishedAt: r.finished_at
};

function set(id, fields) {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE discovery_device_syncs SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => fields[k]), now(), id);
}

function get(id) {
  const r = db.prepare('SELECT * FROM discovery_device_syncs WHERE id = ?').get(String(id));
  if (!r) throw new DiscoveryError('Device read not found', 404);
  return toPublic(r);
}

function list(limit = 10) {
  return db.prepare('SELECT * FROM discovery_device_syncs ORDER BY created_at DESC LIMIT ?').all(Math.min(50, Number(limit) || 10)).map(toPublic);
}

/** the discovery target of a topology device: linked node, then NetBox device, then management IP */
function targetForNode(node) {
  const by = [
    ['node_id = ?', node.id],
    ['netbox_device_id = ?', node.netboxDeviceId ? Number(node.netboxDeviceId) : null],
    ['mgmt_ip = ?', host(node.netboxIp) || null]
  ];
  for (const [where, v] of by) {
    if (v === null || v === undefined || v === '') continue;
    const rows = db.prepare(`SELECT * FROM discovery_targets WHERE ${where} ORDER BY enabled DESC, updated_at DESC`).all(v);
    if (rows.length) return rows[0];
  }
  return null;
}

function start(nodeId, user = {}) {
  const node = db.prepare('SELECT * FROM nodes WHERE id = ?').get(String(nodeId));
  if (!node) throw new DiscoveryError('Device not found', 404);
  if (node.type === 'remote_peer') throw new DiscoveryError(`"${node.name}" is a link to another site; read it on its own site`);
  const running = db.prepare(`SELECT * FROM discovery_device_syncs WHERE node_id = ? AND status IN (${ACTIVE.map(() => '?').join(',')})`).get(node.id, ...ACTIVE);
  if (running) return { ...toPublic(running), already: true };

  const t = targetForNode(node);
  if (!t) {
    throw new DiscoveryError(`"${node.name}" is not a Device Discovery target. Add it in Device Discovery › Targets (or Import site), with a credential`, 404);
  }
  if (!t.enabled) throw new DiscoveryError(`Target "${t.name}" is disabled in Device Discovery › Targets`);
  if (!t.credential_id && !t.snmp_credential_id) throw new DiscoveryError(`Target "${t.name}" has no credential (Device Discovery › Targets)`);
  if (!svc.collectorsOnline().length) throw new DiscoveryError('No collector is online: start topoforge-collector, then try again', 409);

  const run = inventory.startRun({ scope: 'target', targetId: t.id }, user.username);
  const id = crypto.randomUUID();
  const ts = now();
  db.prepare(
    `INSERT INTO discovery_device_syncs (id, node_id, node_name, site_id, target_id, run_id, status, step_message, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'reading', ?, ?, ?, ?)`
  ).run(id, node.id, node.name, node.siteId, t.id, run.id, `Reading ${t.mgmt_ip}…`, user.username || '', ts, ts);
  db.prepare('DELETE FROM discovery_device_syncs WHERE id IN (SELECT id FROM discovery_device_syncs ORDER BY created_at DESC LIMIT -1 OFFSET ?)').run(KEEP);
  setImmediate(() => runSync(id, user).catch((err) => {
    console.error('[Discovery] device read', err);
    set(id, { status: 'failed', error: err.message, step_message: '', finished_at: now() });
  }));
  return get(id);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForRun(runId) {
  const until = now() + READ_TIMEOUT_MS;
  for (;;) {
    const run = inventory.getRun(runId);
    if (run.status !== 'running') return run;
    if (now() > until) {
      try { inventory.cancelRun(runId); } catch (_) { /* ignore */ }
      throw new Error(`The collector did not finish the read within ${Math.round(READ_TIMEOUT_MS / 60000)} minutes`);
    }
    await sleep(POLL_MS);
  }
}

function inNetboxStep(fn) {
  const p = netboxStep.catch(() => {}).then(fn);
  netboxStep = p.catch(() => {});
  return p;
}

async function writeToNetbox(id, row, user) {
  const changesets = require('./changeset.service');
  const applyJobs = require('./applyjobs.service');
  const { writeEnabled } = changesets.getPolicies();
  if (applyJobs.runningJob()) return { warn: 'An apply is running in Changes: nothing written to NetBox for this read' };
  const open = db.prepare("SELECT id FROM discovery_changesets WHERE status IN ('draft', 'applying')").get();
  if (open) return { warn: 'A change set is open in Changes (review or discard it first): nothing written to NetBox for this read' };

  set(id, { status: 'applying', step_message: 'Comparing with NetBox…' });
  const cs = await changesets.createChangeset(row.run_id, user.username);
  const approved = cs.changes.filter((c) => c.status === 'approved').length;
  const pending = cs.changes.filter((c) => c.status === 'pending').length;
  set(id, { changeset_id: cs.id });
  if (!cs.changes.length) {
    changesets.discard(cs.id);
    return { applied: 0, toReview: 0, changesetId: null };
  }
  if (!approved) return { applied: 0, toReview: pending };
  if (!writeEnabled) return { applied: 0, toReview: pending + approved, warn: 'Writing to NetBox is off (Changes tab): nothing written' };
  set(id, { step_message: `Writing ${approved} automatic change(s) to NetBox…` });
  const res = await changesets.applyChangeset(cs.id, user, {
    onProgress: ({ done, total }) => set(id, { step_message: `Writing to NetBox ${done}/${total}…` })
  });
  const applied = res.changes.filter((c) => c.status === 'applied').length;
  const failed = res.changes.filter((c) => ['failed', 'stale'].includes(c.status)).length;
  return { applied, failed, toReview: pending, warn: res.stoppedBy ? `NetBox: ${res.stoppedBy}` : '' };
}

async function runSync(id, user) {
  let row = db.prepare('SELECT * FROM discovery_device_syncs WHERE id = ?').get(id);
  const run = await waitForRun(row.run_id);
  const p = run.progress || {};
  if (run.status === 'cancelled' || p.cancelled) {
    set(id, { status: 'failed', error: 'The read was cancelled', step_message: '', finished_at: now() });
    return;
  }
  if (p.failed || !p.done) {
    const t = db.prepare('SELECT last_error FROM discovery_targets WHERE id = ?').get(row.target_id);
    set(id, { status: 'failed', error: t?.last_error || 'The device could not be read', step_message: '', finished_at: now() });
    return;
  }

  // 2. NetBox
  let out = {};
  try {
    out = await inNetboxStep(() => writeToNetbox(id, row, user));
  } catch (err) {
    out = { warn: `NetBox changes: ${err.message}` };
  }
  set(id, { applied: out.applied || 0, failed: out.failed || 0, to_review: out.toReview || 0, warn: out.warn || '' });

  // 3. topology
  row = db.prepare('SELECT * FROM discovery_device_syncs WHERE id = ?').get(id);
  const site = row.site_id && db.prepare('SELECT id, netboxSiteId, netboxSiteSlug FROM sites WHERE id = ?').get(row.site_id);
  let refreshWarn = '';
  if (site && (site.netboxSiteId || site.netboxSiteSlug)) {
    set(id, { status: 'refreshing', step_message: 'Updating the topology from NetBox…' });
    try {
      const netboxRouter = require('../../routes/netbox.routes');
      await netboxRouter.performSiteNetboxSync(site.id, { trigger: 'read', by: user.username || '', device: row.node_name });
    } catch (err) {
      refreshWarn = `Topology not updated: ${err.message}`;
    }
  }
  const warn = [row.warn, refreshWarn].filter(Boolean).join(' · ');
  set(id, { status: 'done', step_message: '', warn, finished_at: now() });
}

module.exports = { start, get, list, targetForNode };
