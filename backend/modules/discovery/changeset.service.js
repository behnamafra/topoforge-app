/**
 * Discovery Phase 2: change sets - review, approve and apply Phase 1 differences to NetBox.
 *
 * Safety rules
 *  - Writing to NetBox is OFF until an admin turns on "Allow writing to NetBox" (setting
 *    discovery_netbox_write). Change sets can be built and reviewed while it is off.
 *  - Only changes with status 'approved' are applied ('auto' policy = approved when created).
 *  - Before each write the current NetBox value is read again. If it is no longer what the report
 *    saw, the change is marked 'stale' and not applied. If it already has the new value, the
 *    change is marked applied without writing (idempotent).
 *  - The first NetBox error stops the run; the change set becomes 'partial' and can be applied
 *    again later (applied changes are not repeated).
 *  - Nothing is ever deleted. Every write is recorded in the audit log (DISCOVERY_APPLY).
 */
const crypto = require('crypto');
const { db } = require('./discovery.db');
const svc = require('./discovery.service');
const inventory = require('./inventory.service');
const { planChanges, normalizePolicies, KINDS, POLICY_KEYS, NEVER_AUTO, MAX_CHANGES } = require('./changeset.plan');
const { nbView } = require('./interfaces.compare');
const { netboxRequest, netboxFetchAll, clearNetboxMetadataCache } = require('../../services/netbox.service');
const { getSetting, setSetting } = require('../../services/settings.service');
const { recordAuditLog } = require('../../services/auditLog.service');

const { DiscoveryError } = svc;
const KEEP = 30;
const now = () => Date.now();
const J = (v) => JSON.stringify(v ?? null);
const P = (s) => {
  try {
    return JSON.parse(s);
  } catch (_) {
    return null;
  }
};

// ------------------------------------------------------------------ policies + write switch
function getPolicies() {
  return {
    policies: normalizePolicies(P(getSetting('discovery_policies', '{}')) || {}),
    writeEnabled: getSetting('discovery_netbox_write', '0') === '1'
  };
}

function updatePolicies(body = {}) {
  if (body.policies !== undefined) {
    if (typeof body.policies !== 'object' || body.policies === null) throw new DiscoveryError('policies must be an object');
    for (const [k, v] of Object.entries(body.policies)) {
      if (!POLICY_KEYS.includes(k)) throw new DiscoveryError(`Unknown policy "${k}"`);
      if (!['auto', 'approve', 'ignore'].includes(v)) throw new DiscoveryError(`Policy "${k}" must be auto, approve or ignore`);
      if (v === 'auto' && NEVER_AUTO.has(k)) throw new DiscoveryError(`Policy "${k}" ${k === 'ip_reassign' ? 'takes IP addresses away from other devices' : 'deletes cables'} and cannot be automatic`);
    }
    setSetting('discovery_policies', JSON.stringify(normalizePolicies({ ...getPolicies().policies, ...body.policies })));
  }
  if (body.writeEnabled !== undefined) setSetting('discovery_netbox_write', body.writeEnabled ? '1' : '0');
  return getPolicies();
}

// ------------------------------------------------------------------ change sets
function changeToPublic(c) {
  return {
    id: c.id,
    seq: c.seq,
    kind: c.kind,
    label: KINDS[c.kind]?.label || c.kind,
    policy: c.policy,
    targetId: c.target_id,
    targetName: c.target_name,
    netboxDeviceId: c.netbox_device_id,
    netboxName: c.netbox_name,
    field: c.field,
    current: P(c.current_json),
    proposed: P(c.proposed_json),
    status: c.status,
    decidedBy: c.decided_by,
    decidedAt: c.decided_at,
    appliedAt: c.applied_at,
    result: c.result
  };
}

function setToPublic(row) {
  if (!row) return null;
  const counts = Object.fromEntries(
    db.prepare('SELECT status, COUNT(*) AS c FROM discovery_changes WHERE changeset_id = ? GROUP BY status').all(row.id).map((r) => [r.status, r.c])
  );
  const run = db.prepare('SELECT scope_label, created_at FROM discovery_runs WHERE id = ?').get(row.run_id);
  return {
    id: row.id,
    runId: row.run_id,
    runLabel: run ? `${run.scope_label} · ${new Date(run.created_at).toISOString().slice(0, 16).replace('T', ' ')}` : '(deleted run)',
    status: row.status,
    createdBy: row.created_by,
    createdAt: row.created_at,
    appliedBy: row.applied_by,
    appliedAt: row.applied_at,
    policies: P(row.policies_json),
    ignored: row.ignored,
    truncated: row.truncated,
    maxChanges: MAX_CHANGES,
    counts: {
      pending: counts.pending || 0,
      approved: counts.approved || 0,
      rejected: counts.rejected || 0,
      applied: counts.applied || 0,
      failed: counts.failed || 0,
      stale: counts.stale || 0
    },
    total: Object.values(counts).reduce((a, b) => a + b, 0)
  };
}

function getChangeset(id) {
  const row = db.prepare('SELECT * FROM discovery_changesets WHERE id = ?').get(id);
  if (!row) throw new DiscoveryError('Change set not found', 404);
  return {
    ...setToPublic(row),
    skipped: P(row.skipped_json) || [],
    changes: db.prepare('SELECT * FROM discovery_changes WHERE changeset_id = ? ORDER BY seq').all(id).map(changeToPublic)
  };
}

function listChangesets(limit = 20) {
  const lim = Math.min(KEEP, Math.max(1, Number(limit) || 20));
  return db.prepare('SELECT * FROM discovery_changesets ORDER BY created_at DESC LIMIT ?').all(lim).map(setToPublic);
}

function pruneChangesets() {
  const old = db.prepare('SELECT id FROM discovery_changesets ORDER BY created_at DESC LIMIT -1 OFFSET ?').all(KEEP);
  db.transaction(() => {
    for (const { id } of old) {
      db.prepare('DELETE FROM discovery_changes WHERE changeset_id = ?').run(id);
      db.prepare('DELETE FROM discovery_changesets WHERE id = ?').run(id);
    }
  })();
}

async function createChangeset(runId, username) {
  const run = db.prepare('SELECT * FROM discovery_runs WHERE id = ?').get(runId);
  if (!run) throw new DiscoveryError('Run not found', 404);
  if (run.status === 'running') throw new DiscoveryError('Wait until the run has finished', 409);
  // compare again with current NetBox data: the change set must start from what NetBox has now
  const report = await inventory.buildReport(runId, { refresh: true });
  if (report.netbox.error) throw new DiscoveryError(report.netbox.error, 502);
  const { policies } = getPolicies();
  const plan = planChanges(report.rows, policies, report.vlanSites || {});

  const id = crypto.randomUUID();
  const t = now();
  db.transaction(() => {
    // an older draft of any run would propose the same writes twice: retire it
    db.prepare("UPDATE discovery_changesets SET status = 'discarded' WHERE status = 'draft'").run();
    db.prepare(
      `INSERT INTO discovery_changesets (id, run_id, status, created_by, created_at, policies_json, skipped_json, ignored, truncated)
       VALUES (?, ?, 'draft', ?, ?, ?, ?, ?, ?)`
    ).run(id, runId, username || '', t, J(policies), J(plan.skipped), plan.ignored, plan.truncated);
    const ins = db.prepare(
      `INSERT INTO discovery_changes (id, changeset_id, seq, kind, policy, target_id, target_name, netbox_device_id, netbox_name, field,
        current_json, proposed_json, status, decided_by, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    plan.changes.forEach((c, i) => {
      const auto = c.policy === 'auto';
      ins.run(
        crypto.randomUUID(), id, i + 1, c.kind, c.policy, c.targetId, c.targetName || '', c.netboxDeviceId, c.netboxName || '',
        c.field || '', J(c.current), J(c.proposed), auto ? 'approved' : 'pending', auto ? 'policy:auto' : '', auto ? t : null
      );
    });
  })();
  pruneChangesets();
  return getChangeset(id);
}

function decide(changesetId, { ids, decision }, username) {
  const set = db.prepare('SELECT * FROM discovery_changesets WHERE id = ?').get(changesetId);
  if (!set) throw new DiscoveryError('Change set not found', 404);
  if (!['draft', 'partial'].includes(set.status)) throw new DiscoveryError(`Change set is ${set.status}`, 409);
  const status = { approve: 'approved', reject: 'rejected', reset: 'pending' }[decision];
  if (!status) throw new DiscoveryError('decision must be approve, reject or reset');
  if (!Array.isArray(ids) || !ids.length) throw new DiscoveryError('ids must be a non-empty array');
  const t = now();
  const upd = db.prepare(
    `UPDATE discovery_changes SET status = ?, decided_by = ?, decided_at = ?
     WHERE id = ? AND changeset_id = ? AND status IN ('pending', 'approved', 'rejected', 'stale', 'failed')`
  );
  let changed = 0;
  db.transaction(() => {
    for (const cid of ids.slice(0, 500)) changed += upd.run(status, username || '', t, String(cid), changesetId).changes;
  })();
  return { ...getChangeset(changesetId), changed };
}

function discard(changesetId) {
  const set = db.prepare('SELECT * FROM discovery_changesets WHERE id = ?').get(changesetId);
  if (!set) throw new DiscoveryError('Change set not found', 404);
  if (set.status === 'applying') throw new DiscoveryError('Change set is being applied', 409);
  db.prepare("UPDATE discovery_changesets SET status = 'discarded' WHERE id = ?").run(changesetId);
  return getChangeset(changesetId);
}

// ------------------------------------------------------------------ NetBox writes
const nbGet = (path) => netboxRequest(path);
const nbWrite = (path, method, body) => netboxRequest(path, null, 0, { method, body });
const slugify = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100) || 'item';
const q = encodeURIComponent;
const sameSerial = (a, b) => String(a || '').trim().toUpperCase() === String(b || '').trim().toUpperCase();

class Stale extends Error {}
class Blocked extends Error {}

async function findDeviceType(model) {
  for (const f of ['part_number__ie', 'model__ie', 'slug']) {
    const v = f === 'slug' ? slugify(model) : model;
    const list = await netboxFetchAll(`/dcim/device-types/?${f}=${q(v)}`);
    if (list.length === 1) return list[0];
    if (list.length > 1) throw new Blocked(`${list.length} NetBox device types match "${model}"; choose by hand`);
  }
  return null;
}

async function ensureDeviceType(model, manufacturerName, notes) {
  const found = await findDeviceType(model);
  if (found) return { type: found, created: false };
  if (!manufacturerName) throw new Blocked(`No NetBox device type matches "${model}" and the manufacturer is unknown`);
  let man = (await netboxFetchAll(`/dcim/manufacturers/?name__ie=${q(manufacturerName)}`))[0];
  if (!man) {
    man = await nbWrite('/dcim/manufacturers/', 'POST', { name: manufacturerName, slug: slugify(manufacturerName) });
    notes.push(`manufacturer "${manufacturerName}" created (#${man.id})`);
  }
  const type = await nbWrite('/dcim/device-types/', 'POST', {
    manufacturer: man.id,
    model,
    slug: slugify(model),
    part_number: model,
    u_height: 1,
    comments: 'Created by TopoForge Discovery. Add interface templates if you need them.'
  });
  notes.push(`device type "${model}" created (#${type.id})`);
  return { type, created: true };
}

async function createDevice(payload) {
  try {
    return await nbWrite('/dcim/devices/', 'POST', payload);
  } catch (err) {
    // NetBox < 3.6 calls the field device_role
    if (/(^|\W)role\b/.test(err.message) && /device_role/.test(err.message)) {
      const legacy = { ...payload, device_role: payload.role };
      delete legacy.role;
      return nbWrite('/dcim/devices/', 'POST', legacy);
    }
    throw err;
  }
}

async function assertSerialFree(serial, allow = () => false) {
  const owners = await netboxFetchAll(`/dcim/devices/?serial=${q(serial)}`);
  const other = owners.find((d) => !allow(d));
  if (other) throw new Blocked(`Serial ${serial} is already on NetBox device "${other.name}" (#${other.id})`);
  return owners;
}

// ---- Phase 3 helpers (ctx caches lookups for one apply run)
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

async function siteGroup(ctx, siteId) {
  const key = `g${siteId}`;
  if (!ctx.has(key)) {
    const site = await nbGet(`/dcim/sites/${siteId}/`);
    const g = (await netboxFetchAll(`/ipam/vlan-groups/?slug=${q(`${site.slug}-vlans`)}`))[0] || null;
    ctx.set(key, { site, group: g });
  }
  return ctx.get(key);
}

async function vlanId(ctx, siteId, vid) {
  if (vid === null || vid === undefined) return null;
  const key = `v${siteId}:${vid}`;
  if (!ctx.has(key)) {
    const { group, site } = await siteGroup(ctx, siteId);
    if (!group) throw new Blocked(`VLAN group "${site.slug}-vlans" does not exist (approve "Create site VLAN group")`);
    const v = (await netboxFetchAll(`/ipam/vlans/?group_id=${group.id}&vid=${vid}`))[0];
    if (!v) throw new Blocked(`VLAN ${vid} is not in group "${group.name}" (approve "Create VLAN ${vid}")`);
    ctx.set(key, v.id);
  }
  return ctx.get(key);
}

async function findInterface(deviceId, name, { vc = null } = {}) {
  const scope = vc ? `virtual_chassis_id=${vc}` : `device_id=${deviceId}`;
  return (await netboxFetchAll(`/dcim/interfaces/?${scope}&name=${q(name)}`))[0] || null;
}

/** device values (set) -> NetBox PATCH/POST body; resolves LAG, VLAN and parent ids */
async function ifaceBody(ctx, next, set, device) {
  const body = {};
  if ('description' in set) body.description = set.description || '';
  if ('enabled' in set) body.enabled = set.enabled;
  if ('mtu' in set) body.mtu = set.mtu;
  if ('lag' in set) {
    if (!set.lag) body.lag = null;
    else {
      const lag = await findInterface(device.id, set.lag, { vc: device.virtual_chassis?.id });
      if (!lag) throw new Blocked(`LAG "${set.lag}" does not exist in NetBox (approve its "Create interface" first)`);
      body.lag = lag.id;
    }
  }
  if ('mode' in set && set.mode) {
    body.mode = set.mode;
    body.untagged_vlan = await vlanId(ctx, next.siteId, set.untagged);
    body.tagged_vlans = set.mode === 'tagged' ? await Promise.all((set.tagged || []).map((v) => vlanId(ctx, next.siteId, v))) : [];
  }
  return body;
}

async function applyPhase3(c, cur, next, ctx) {
  if (c.kind === 'vlangroup.create') {
    const found = (await netboxFetchAll(`/ipam/vlan-groups/?slug=${q(next.slug)}`))[0];
    if (found) return `already exists (#${found.id})`;
    const g = await nbWrite('/ipam/vlan-groups/', 'POST', { name: next.name, slug: next.slug, scope_type: 'dcim.site', scope_id: next.siteId });
    ctx.delete(`g${next.siteId}`);
    return `VLAN group "${g.name}" (#${g.id}) created for site ${next.siteName}`;
  }
  if (c.kind === 'vlan.create') {
    const g = (await netboxFetchAll(`/ipam/vlan-groups/?slug=${q(next.groupSlug)}`))[0];
    if (!g) throw new Blocked(`VLAN group "${next.groupSlug}" does not exist (approve "Create site VLAN group")`);
    const vid = Number(next.vid);
    if (!Number.isInteger(vid) || vid < 1 || vid > 4094) throw new Blocked(`VLAN ID ${next.vid} cannot be stored in NetBox (valid 1-4094)`);
    const found = (await netboxFetchAll(`/ipam/vlans/?group_id=${g.id}&vid=${vid}`))[0];
    if (found) return `already exists (#${found.id})`;
    // NetBox wants VLAN names unique inside a group: a name another VLAN already has gets its ID appended
    let name = String(next.name || `VLAN${vid}`).trim().slice(0, 64) || `VLAN${vid}`;
    const sameName = (await netboxFetchAll(`/ipam/vlans/?group_id=${g.id}&name=${q(name)}`)).find((x) => x.vid !== vid);
    if (sameName) name = `${name.slice(0, 56)} (${vid})`;
    const v = await nbWrite('/ipam/vlans/', 'POST', { vid, name, group: g.id, status: 'active' });
    return `VLAN ${v.vid} "${v.name}" (#${v.id}) created in ${g.name}${sameName ? ` (name "${next.name}" is used by VLAN ${sameName.vid})` : ''}`;
  }

  const device = await nbGet(`/dcim/devices/${next.deviceId}/`);
  if (c.kind === 'iface.create') {
    const existing = await findInterface(device.id, next.interface);
    if (existing) return `already exists (#${existing.id})`;
    const set = { description: next.description, enabled: next.enabled, lag: next.lag, mode: next.mode, untagged: next.untagged, tagged: next.tagged };
    if (next.mtu && next.mtu !== 1500) set.mtu = next.mtu;
    const body = { device: device.id, name: next.interface, type: next.type, ...(await ifaceBody(ctx, next, set, device)) };
    if (!body.lag) delete body.lag;
    if (!next.mode) delete body.mode;
    if (next.parent) {
      const parent = await findInterface(device.id, next.parent);
      if (parent) body.parent = parent.id;
    }
    const n = await nbWrite('/dcim/interfaces/', 'POST', body);
    return `interface ${n.name} (#${n.id}) created on ${device.name}`;
  }
  if (c.kind === 'iface.update') {
    const n = await nbGet(`/dcim/interfaces/${next.interfaceId}/`);
    const now = nbView(n);
    const todo = {};
    for (const [f, want] of Object.entries(next.set)) {
      if (same(now[f], want)) continue;
      if (!same(now[f], cur[f])) throw new Stale(`${f} is now ${JSON.stringify(now[f])} in NetBox`);
      todo[f] = want;
    }
    if (!Object.keys(todo).length) return 'already set';
    // the VLAN fields always travel together
    if ('untagged' in todo || 'tagged' in todo || 'mode' in todo) Object.assign(todo, { mode: next.set.mode, untagged: next.set.untagged, tagged: next.set.tagged });
    const body = await ifaceBody(ctx, next, todo, device);
    if ('mode' in todo && !todo.mode) Object.assign(body, { mode: null, untagged_vlan: null, tagged_vlans: [] });
    await nbWrite(`/dcim/interfaces/${n.id}/`, 'PATCH', body);
    return `${n.name}: ${Object.keys(todo).map((f) => `${f} ${JSON.stringify(cur[f] ?? null)} → ${JSON.stringify(todo[f])}`).join(', ')}`;
  }

  // ---- IP addresses
  const iface = await findInterface(device.id, next.interface);
  if (!iface) throw new Blocked(`Interface ${next.interface} does not exist on ${device.name} (approve its "Create interface")`);
  const assign = { assigned_object_type: 'dcim.interface', assigned_object_id: iface.id };
  if (c.kind === 'ip.create') {
    const found = await netboxFetchAll(`/ipam/ip-addresses/?address=${q(next.address.split('/')[0])}`);
    const mine = found.find((a) => a.assigned_object_id === iface.id);
    if (mine) return `already assigned (#${mine.id})`;
    const busy = found.find((a) => a.assigned_object_id);
    if (busy) throw new Blocked(`${next.address} is already on ${busy.assigned_object?.device?.name || ''} ${busy.assigned_object?.name || ''}`.trim());
    let vrf = null;
    if (next.vrf) {
      vrf = (await netboxFetchAll(`/ipam/vrfs/?name=${q(next.vrf)}`))[0];
      if (!vrf) throw new Blocked(`VRF "${next.vrf}" does not exist in NetBox; create it, then apply again`);
    }
    const a = await nbWrite('/ipam/ip-addresses/', 'POST', { address: next.address, status: 'active', ...(vrf ? { vrf: vrf.id } : {}), ...assign });
    return `${a.address} (#${a.id}) created on ${device.name} ${iface.name}`;
  }
  const ip = await nbGet(`/ipam/ip-addresses/${next.ipId}/`);
  if (c.kind === 'ip.assign' || c.kind === 'ip.move') {
    if (ip.assigned_object_id === iface.id) return 'already assigned';
    const was = ip.assigned_object?.name || null;
    if (c.kind === 'ip.assign' && ip.assigned_object_id) throw new Stale(`${ip.address} is now assigned to ${was}`);
    if (c.kind === 'ip.move' && was !== cur) throw new Stale(`${ip.address} is now on ${was || 'nothing'}`);
    await nbWrite(`/ipam/ip-addresses/${ip.id}/`, 'PATCH', assign);
    return `${ip.address} ${was ? `moved from ${was}` : 'assigned'} to ${device.name} ${iface.name}`;
  }
  if (c.kind === 'ip.reassign') {
    if (ip.assigned_object_id === iface.id) return 'already assigned';
    const from = next.from || {};
    if (ip.assigned_object_type !== 'dcim.interface' || Number(ip.assigned_object_id) !== Number(from.interfaceId)) {
      throw new Stale(`${ip.address} is now on ${ip.assigned_object?.device?.name || ''} ${ip.assigned_object?.name || 'nothing'}`.replace(/\s+/g, ' ').trim());
    }
    // NetBox refuses to move an address that is the primary / OOB IP of its device: clear that first
    const notes = [];
    const owner = await nbGet(`/dcim/devices/${from.deviceId}/`);
    const clear = {};
    for (const f of ['primary_ip4', 'primary_ip', 'oob_ip']) {
      const ref = owner?.[f];
      if (ref && Number(ref.id ?? ref) === Number(ip.id)) clear[f === 'primary_ip' ? 'primary_ip4' : f] = null;
    }
    if (Object.keys(clear).length) {
      await nbWrite(`/dcim/devices/${owner.id}/`, 'PATCH', clear);
      notes.push(`cleared ${Object.keys(clear).map((f) => (f === 'oob_ip' ? 'OOB IP' : 'primary IPv4')).join(' and ')} of ${owner.name}`);
    }
    await nbWrite(`/ipam/ip-addresses/${ip.id}/`, 'PATCH', assign);
    return `${ip.address} moved from ${from.deviceName} ${from.interfaceName || ''}`.trim() + ` to ${device.name} ${iface.name}${notes.length ? ` (${notes.join('; ')})` : ''}`;
  }
  if (c.kind === 'ip.update') {
    if (ip.address === next.address) return 'already set';
    if (ip.address !== cur) throw new Stale(`NetBox now has ${ip.address}`);
    await nbWrite(`/ipam/ip-addresses/${ip.id}/`, 'PATCH', { address: next.address });
    return `${cur} → ${next.address}`;
  }
  throw new Blocked(`Unknown change kind ${c.kind}`);
}

/** Returns a short result text. Throws Stale (someone changed NetBox) or Blocked (needs a person). */
// ------------------------------------------------------------------ Phase 4: cables
const cableIdOf = (n) => (n?.cable ? Number(n.cable.id ?? n.cable) : null);
const peerIdsOf = (n) => (Array.isArray(n?.link_peers) ? n.link_peers.map((p) => Number(p.id)) : []);

async function applyPhase4(c, cur, next) {
  const [ia, ib] = await Promise.all([nbGet(`/dcim/interfaces/${next.a.ifaceId}/`), nbGet(`/dcim/interfaces/${next.b.ifaceId}/`)]);
  const ca = cableIdOf(ia);
  const cb = cableIdOf(ib);
  // somebody may have cabled them meanwhile
  if (ca && ca === cb) return `already connected (cable #${ca})`;
  if (ca && peerIdsOf(ia).includes(ib.id)) return `already connected (cable #${ca})`;
  const body = {
    a_terminations: [{ object_type: 'dcim.interface', object_id: ia.id }],
    b_terminations: [{ object_type: 'dcim.interface', object_id: ib.id }],
    status: 'connected',
    description: `TopoForge discovery (${String(next.protocol || 'lldp').toUpperCase()})`
  };
  const name = (n, side) => `${side.deviceName}:${n.name}`;

  if (c.kind === 'cable.create') {
    if (ca || cb) {
      throw new Stale(`${ca ? name(ia, next.a) : name(ib, next.b)} got a cable meanwhile (#${ca || cb}); run the inventory again`);
    }
    const created = await nbWrite('/dcim/cables/', 'POST', body);
    return `cable #${created.id}: ${name(ia, next.a)} ↔ ${name(ib, next.b)}`;
  }

  if (c.kind === 'cable.replace') {
    // exactly the cables seen in the report, and nothing else, may be deleted
    const expected = new Set((next.deleteCableIds || []).map(Number));
    const present = [...new Set([ca, cb].filter(Boolean))];
    if (present.some((id) => !expected.has(id)) || [...expected].some((id) => !present.includes(id))) {
      throw new Stale(`cables on these ports changed since the report (now ${present.map((id) => `#${id}`).join(', ') || 'none'}); run the inventory again`);
    }
    for (const id of present) {
      const cable = await nbGet(`/dcim/cables/${id}/`);
      const types = [...(cable.a_terminations || []), ...(cable.b_terminations || [])].map((t) => t.object_type);
      if (types.some((t) => t !== 'dcim.interface')) throw new Blocked(`cable #${id} is no longer a direct interface cable; not deleted`);
    }
    const removed = [];
    for (const id of present) {
      await nbWrite(`/dcim/cables/${id}/`, 'DELETE');
      const old = (cur || []).find((x) => Number(x.id) === id);
      removed.push(old ? `#${id} (${old.from} ↔ ${old.to})` : `#${id}`);
    }
    try {
      const created = await nbWrite('/dcim/cables/', 'POST', body);
      return `removed ${removed.join(', ')}; cable #${created.id}: ${name(ia, next.a)} ↔ ${name(ib, next.b)}`;
    } catch (err) {
      err.message = `removed ${removed.join(', ')} but creating the new cable failed: ${err.message}`;
      throw err;
    }
  }
  throw new Blocked(`Unknown change kind ${c.kind}`);
}

async function applyOne(c, ctx = new Map()) {
  const cur = P(c.current_json);
  const next = P(c.proposed_json);
  const notes = [];
  if (/^(vlangroup|vlan|iface|ip)\./.test(c.kind)) return applyPhase3(c, cur, next, ctx);
  if (/^cable\./.test(c.kind)) return applyPhase4(c, cur, next);

  if (c.kind === 'target.link') {
    const t = db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(c.target_id);
    if (!t) throw new Blocked('Target no longer exists');
    if (Number(t.netbox_device_id) === Number(next.id)) return 'already linked';
    if ((t.netbox_device_id ?? null) !== (cur ?? null)) throw new Stale('Target was linked to another device meanwhile');
    await nbGet(`/dcim/devices/${next.id}/`); // must still exist
    db.prepare('UPDATE discovery_targets SET netbox_device_id = ?, updated_at = ? WHERE id = ?').run(next.id, now(), t.id);
    return `linked to "${next.name}" (#${next.id})`;
  }

  const dev = await nbGet(`/dcim/devices/${c.netbox_device_id}/`);

  if (c.kind === 'device.custom_field') {
    const have = dev.custom_fields?.[c.field] ?? null;
    if (String(have ?? '') === String(next)) return 'already set';
    if (String(have ?? '') !== String(cur ?? '')) throw new Stale(`NetBox now has "${have ?? ''}"`);
    await nbWrite(`/dcim/devices/${dev.id}/`, 'PATCH', { custom_fields: { [c.field]: next } });
    return `${c.field}: "${cur ?? ''}" → "${next}"`;
  }

  if (c.kind === 'device.serial') {
    if (sameSerial(dev.serial, next)) return 'already set';
    if (String(dev.serial || '') !== String(cur || '')) throw new Stale(`NetBox now has serial "${dev.serial || ''}"`);
    await assertSerialFree(next, (d) => d.id === dev.id);
    await nbWrite(`/dcim/devices/${dev.id}/`, 'PATCH', { serial: next });
    return `serial: "${cur || ''}" → "${next}"`;
  }

  if (c.kind === 'device.device_type') {
    const { type } = await ensureDeviceType(next.model, next.manufacturer, notes);
    if (dev.device_type?.id === type.id) return ['already set', ...notes].join('; ');
    const t = (await netboxFetchAll(`/dcim/device-types/?id=${dev.device_type?.id}`))[0];
    const haveText = t?.part_number || t?.model || dev.device_type?.model;
    if (String(haveText || '') !== String(cur || '')) throw new Stale(`NetBox device type is now "${haveText}"`);
    await nbWrite(`/dcim/devices/${dev.id}/`, 'PATCH', { device_type: type.id });
    return [`device type → "${type.model}" (#${type.id})`, ...notes].join('; ');
  }

  if (c.kind === 'vc.create') {
    if (dev.virtual_chassis) {
      if (String(dev.virtual_chassis.name).toLowerCase() === String(next.name).toLowerCase()) return 'already in this virtual chassis';
      throw new Stale(`Device is now in virtual chassis "${dev.virtual_chassis.name}"`);
    }
    let vc = (await netboxFetchAll(`/dcim/virtual-chassis/?name__ie=${q(next.name)}`))[0];
    if (vc && vc.member_count > 0) throw new Blocked(`A virtual chassis named "${next.name}" already exists with members`);
    if (!vc) vc = await nbWrite('/dcim/virtual-chassis/', 'POST', { name: next.name });
    await nbWrite(`/dcim/devices/${dev.id}/`, 'PATCH', { virtual_chassis: vc.id, vc_position: next.masterPosition });
    await nbWrite(`/dcim/virtual-chassis/${vc.id}/`, 'PATCH', { master: dev.id });
    return `virtual chassis "${next.name}" (#${vc.id}) created; "${dev.name}" is position ${next.masterPosition} and master`;
  }

  if (c.kind === 'vc.member_create' || c.kind === 'device.create') {
    const inVc = c.kind === 'vc.member_create';
    if (inVc && !dev.virtual_chassis) throw new Blocked('Device is not in a virtual chassis (approve and apply "Create virtual chassis" first)');
    const owners = await netboxFetchAll(`/dcim/devices/?serial=${q(next.serial)}`);
    if (owners.length) {
      const same = owners.find((d) => d.name === next.name && (!inVc || d.virtual_chassis?.id === dev.virtual_chassis.id));
      if (same) return `already exists (#${same.id})`;
      throw new Blocked(`Serial ${next.serial} is already on NetBox device "${owners[0].name}" (#${owners[0].id})`);
    }
    const sameName = await netboxFetchAll(`/dcim/devices/?name=${q(next.name)}&site_id=${dev.site?.id}`);
    if (sameName.length) throw new Blocked(`A device named "${next.name}" already exists in this site`);
    let typeId = dev.device_type?.id;
    if (next.model) {
      const found = await findDeviceType(next.model);
      if (found) typeId = found.id;
      else if (!inVc) typeId = (await ensureDeviceType(next.model, dev.device_type?.manufacturer?.name, notes)).type.id;
      else notes.push(`no device type for "${next.model}", used the master's type`);
    }
    const role = dev.role || dev.device_role;
    const payload = {
      name: next.name,
      device_type: typeId,
      role: role?.id,
      site: dev.site?.id,
      status: 'active',
      serial: next.serial,
      comments: `Created by TopoForge Discovery from "${dev.name}"${inVc ? ` (member ${next.position})` : ` (FEX ${next.fex})`}.`
    };
    if (dev.platform?.id && inVc) payload.platform = dev.platform.id;
    if (dev.tenant?.id) payload.tenant = dev.tenant.id;
    if (dev.location?.id) payload.location = dev.location.id;
    if (inVc) {
      payload.virtual_chassis = dev.virtual_chassis.id;
      payload.vc_position = next.position;
    }
    const created = await createDevice(payload);
    return [`device "${next.name}" (#${created.id}) created${inVc ? ` at position ${next.position}` : ''}`, ...notes].join('; ');
  }

  throw new Blocked(`Unknown change kind ${c.kind}`);
}

const applying = new Set();

// NetBox busy or out of reach for a moment: wait and try the same change again
const TRANSIENT_STATUS = new Set([429, 502, 503, 504]);
const isTransient = (err) =>
  TRANSIENT_STATUS.has(err.statusCode) || (!err.statusCode && /Connection to NetBox failed|timed out|socket hang up|ECONNRESET/i.test(err.message || ''));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Apply the approved changes of one set, in order.
 * opts.retries / opts.retryBaseMs  transient NetBox errors (429/502/503/504, timeouts) are retried with
 *                                  back-off (2 s, 4 s, 8 s, … at most 30 s) before Apply stops
 * opts.paceMs                      pause between two changes, so NetBox is not flooded
 * opts.onProgress(info)            after every change: { done, total, change, status, result }
 * opts.onRetry(info)               before every retry: { attempt, max, waitMs, error, change }
 * opts.isCancelled()               checked between changes: true = stop, the rest stays approved
 */
async function applyChangeset(id, user = {}, opts = {}) {
  const retries = opts.retries ?? 3;
  const retryBaseMs = opts.retryBaseMs ?? 2000;
  const paceMs = opts.paceMs ?? 0;
  const writeEnabled = getPolicies().writeEnabled;
  const set = db.prepare('SELECT * FROM discovery_changesets WHERE id = ?').get(id);
  if (!set) throw new DiscoveryError('Change set not found', 404);
  if (!['draft', 'partial'].includes(set.status) || applying.has(id)) throw new DiscoveryError(`Change set is ${set.status}`, 409);
  const approved = db.prepare("SELECT * FROM discovery_changes WHERE changeset_id = ? AND status = 'approved' ORDER BY seq").all(id);
  if (!approved.length) throw new DiscoveryError('No approved changes to apply');
  // linking a target only changes TopoForge, so it is allowed while writing to NetBox is off
  const todo = writeEnabled ? approved : approved.filter((c) => c.kind === 'target.link');
  if (!todo.length) {
    throw new DiscoveryError('Writing to NetBox is turned off. Turn on "Allow writing to NetBox" in the Changes tab first.', 409);
  }
  const heldBack = approved.length - todo.length;

  applying.add(id);
  db.prepare("UPDATE discovery_changesets SET status = 'applying' WHERE id = ?").run(id);
  const mark = db.prepare('UPDATE discovery_changes SET status = ?, result = ?, applied_at = ? WHERE id = ?');
  let stoppedBy = null;
  let cancelled = false;
  let serverErrors = 0; // NetBox 500s in a row
  const ctx = new Map();
  const progress = (c, status, result, done) => {
    try {
      opts.onProgress?.({ done, total: todo.length, change: c, status, result });
    } catch (_) {
      /* a progress hook never breaks the apply */
    }
  };
  try {
    for (const [index, c] of todo.entries()) {
      if (opts.isCancelled?.()) {
        cancelled = true;
        break;
      }
      if (paceMs && index) await sleep(paceMs);
      try {
        let result;
        for (let attempt = 0; ; attempt++) {
          try {
            result = await applyOne(c, ctx); // every create/update reads NetBox first, so a retry never writes twice
            break;
          } catch (err) {
            if (!isTransient(err) || attempt >= retries || opts.isCancelled?.()) throw err;
            const waitMs = Math.min(30000, retryBaseMs * 2 ** attempt);
            try {
              opts.onRetry?.({ attempt: attempt + 1, max: retries, waitMs, error: err.message, change: c });
            } catch (_) {
              /* ignore */
            }
            // wait in small steps, so Stop does not have to sit out a long back-off
            for (let waited = 0; waited < waitMs && !opts.isCancelled?.(); waited += 250) await sleep(Math.min(250, waitMs - waited));
          }
        }
        serverErrors = 0;
        mark.run('applied', result, now(), c.id);
        recordAuditLog({
          username: user.username,
          userRole: user.role,
          ipAddress: user.ip,
          category: 'discovery',
          action: 'DISCOVERY_APPLY',
          targetName: c.netbox_name || c.target_name,
          details: `${KINDS[c.kind]?.label || c.kind}: ${result}`
        });
        progress(c, 'applied', result, index + 1);
      } catch (err) {
        if (err instanceof Stale) {
          mark.run('stale', `Not applied: ${err.message}`, null, c.id);
          progress(c, 'stale', err.message, index + 1);
        } else if (err instanceof Blocked || (err.statusCode >= 400 && err.statusCode < 500 && ![401, 403, 404, 429].includes(err.statusCode))) {
          // a refused value (e.g. NetBox validation 400) fails this change only; the rest go on
          mark.run('failed', err.message, null, c.id);
          progress(c, 'failed', err.message, index + 1);
        } else if (err.statusCode === 500 && ++serverErrors < 5) {
          // NetBox 500 = its own error on this object (often a uniqueness clash): fail this change, go on;
          // five in a row means NetBox itself is broken and we stop
          mark.run('failed', err.message, null, c.id);
          progress(c, 'failed', err.message, index + 1);
        } else if (isTransient(err) && opts.isCancelled?.()) {
          // stopped by a person while NetBox was busy: not a failure, this change and the rest stay approved
          cancelled = true;
          break;
        } else if (isTransient(err)) {
          // still busy after every retry: stop here; this change and the rest stay approved for a later Apply
          mark.run('approved', `Not applied yet: ${err.message} (still failing after ${retries} retries)`, null, c.id);
          stoppedBy = err.message;
          break;
        } else {
          // other NetBox error (401/403/404, five 500s): stop here, the rest stays approved
          mark.run('failed', err.message, null, c.id);
          stoppedBy = err.message;
          break;
        }
      }
    }
  } finally {
    applying.delete(id);
    clearNetboxMetadataCache();
    const open = db.prepare("SELECT COUNT(*) AS c FROM discovery_changes WHERE changeset_id = ? AND status IN ('pending', 'approved', 'failed', 'stale')").get(id).c;
    db.prepare('UPDATE discovery_changesets SET status = ?, applied_by = ?, applied_at = ? WHERE id = ?').run(open ? 'partial' : 'applied', user.username || '', now(), id);
  }
  return { ...getChangeset(id), stoppedBy, heldBack, cancelled };
}

module.exports = { getPolicies, updatePolicies, createChangeset, getChangeset, listChangesets, decide, discard, applyChangeset, applyOne, Stale, Blocked, createDevice, ensureDeviceType };
