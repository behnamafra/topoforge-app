/**
 * Phase 5: discovering devices that are not in NetBox yet.
 *
 * Sources (all end in one inbox, one row per real device):
 *  - neighbor  LLDP/CDP neighbours that are not NetBox devices, read from inventory reports (crawl:
 *              a device created from the inbox becomes a target, its next run shows its neighbours,
 *              up to "maxDepth" hops from the first targets)
 *  - sweep     subnet sweep run by the collector (ping / TCP 22,443, then SNMP sysName/sysDescr/
 *              sysObjectID), only inside the allowed subnets, rate limited
 *  - target    targets that answered but match no NetBox device (no serial, name or IP match)
 *
 * Nothing is created in NetBox without an admin approving the row. Approval creates the NetBox device
 * (needs "Allow writing to NetBox"), optionally a target for it (only inside the allowed subnets) and
 * starts an inventory run, so Phases 1-4 fill in the rest through change sets.
 */
const crypto = require('crypto');
const { db } = require('./discovery.db');
const svc = require('./discovery.service');
const { getSetting, setSetting } = require('../../services/settings.service');
const { netboxRequest, netboxFetchAll, clearNetboxMetadataCache } = require('../../services/netbox.service');
const { recordAuditLog } = require('../../services/auditLog.service');
const C = require('./newdevices.classify');

const { DiscoveryError } = svc;
const now = () => Date.now();
const uuid = () => crypto.randomUUID();
const P = (s, fallback) => {
  try {
    return JSON.parse(s);
  } catch (_) {
    return fallback;
  }
};

const SWEEP_MAX_HOSTS = 1024; // /22
const SWEEP_LEASE_MS = 15 * 60 * 1000;
const SWEEP_MAX_ATTEMPTS = 2;
const SWEEPS_KEEP = 50;
const CANDIDATES_LIMIT = 2000;

// ------------------------------------------------------------------ scope (allowed subnets, depth, rate)
const SCOPE_KEY = 'discovery_newdevices';
const DEFAULT_SCOPE = { subnets: [], maxDepth: 3, ratePps: 50, tcpCheck: true, snmpCredentialIds: [] };

function getScope() {
  const s = { ...DEFAULT_SCOPE, ...(P(getSetting(SCOPE_KEY, '{}'), {}) || {}) };
  s.subnets = Array.isArray(s.subnets) ? s.subnets : [];
  s.snmpCredentialIds = Array.isArray(s.snmpCredentialIds) ? s.snmpCredentialIds : [];
  return s;
}

function updateScope(body = {}) {
  const cur = getScope();
  const next = { ...cur };
  if (body.subnets !== undefined) {
    if (!Array.isArray(body.subnets) || body.subnets.length > 200) throw new DiscoveryError('subnets must be a list (at most 200)');
    const seen = new Set();
    next.subnets = body.subnets.map((s) => {
      const c = C.parseCidr(s?.cidr);
      if (!c) throw new DiscoveryError(`Invalid subnet: ${s?.cidr} (use a.b.c.d/nn, /8 to /32)`);
      if (seen.has(c.cidr)) throw new DiscoveryError(`Subnet ${c.cidr} is listed twice`);
      seen.add(c.cidr);
      const siteId = s.siteId ? String(s.siteId) : null;
      if (siteId && !db.prepare('SELECT 1 FROM sites WHERE id = ?').get(siteId)) throw new DiscoveryError(`Site of ${c.cidr} not found`);
      return { cidr: c.cidr, siteId, label: String(s.label || '').slice(0, 80) };
    });
  }
  if (body.maxDepth !== undefined) {
    const d = Number(body.maxDepth);
    if (!Number.isInteger(d) || d < 1 || d > 6) throw new DiscoveryError('maxDepth must be 1 to 6');
    next.maxDepth = d;
  }
  if (body.ratePps !== undefined) {
    const r = Number(body.ratePps);
    if (!Number.isInteger(r) || r < 1 || r > 500) throw new DiscoveryError('ratePps must be 1 to 500 packets per second');
    next.ratePps = r;
  }
  if (body.tcpCheck !== undefined) next.tcpCheck = Boolean(body.tcpCheck);
  if (body.snmpCredentialIds !== undefined) {
    if (!Array.isArray(body.snmpCredentialIds)) throw new DiscoveryError('snmpCredentialIds must be a list');
    next.snmpCredentialIds = [...new Set(body.snmpCredentialIds.map(String))].slice(0, 10);
    for (const id of next.snmpCredentialIds) {
      const row = db.prepare('SELECT kind FROM discovery_credentials WHERE id = ?').get(id);
      if (!row || !row.kind.startsWith('snmp')) throw new DiscoveryError('Sweep credentials must be SNMP credentials');
    }
  }
  setSetting(SCOPE_KEY, JSON.stringify(next));
  return getScope();
}

// ------------------------------------------------------------------ candidates
/** CDP "platform" is usually the model ("cisco WS-C2960X-48TS-L"); LLDP sends a long description instead */
function modelFrom(text) {
  const t = String(text || '').replace(/^cisco\s+/i, '').trim();
  return t && !/\s/.test(t) && t.length <= 40 ? t : '';
}

function candidateToPublic(row, scope = getScope()) {
  const sub = row.ip ? C.scopeOf(row.ip, scope.subnets) : null;
  return {
    id: row.id,
    ip: row.ip,
    name: row.name,
    vendor: row.vendor,
    platform: row.platform,
    model: row.model,
    serial: row.serial,
    osVersion: row.os_version,
    sysObjectId: row.sys_object_id,
    sysDescr: row.sys_descr,
    caps: P(row.caps_json, []),
    category: row.category,
    source: row.source,
    foundVia: row.found_via,
    sourceTargetId: row.source_target_id,
    sourceNetboxDeviceId: row.source_netbox_device_id,
    siteId: row.site_id || sub?.siteId || null,
    depth: row.depth,
    inScope: Boolean(sub),
    subnet: sub?.cidr || null,
    status: row.status,
    netboxDeviceId: row.netbox_device_id,
    targetId: row.target_id,
    result: row.result,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
    firstSeen: row.first_seen,
    lastSeen: row.last_seen,
    seenCount: row.seen_count
  };
}

function listCandidates(status = 'pending') {
  const scope = getScope();
  const rows =
    status === 'all'
      ? db.prepare('SELECT * FROM discovery_candidates ORDER BY last_seen DESC LIMIT ?').all(CANDIDATES_LIMIT)
      : db.prepare('SELECT * FROM discovery_candidates WHERE status = ? ORDER BY last_seen DESC LIMIT ?').all(String(status), CANDIDATES_LIMIT);
  const counts = Object.fromEntries(db.prepare('SELECT status, COUNT(*) AS c FROM discovery_candidates GROUP BY status').all().map((r) => [r.status, r.c]));
  return { candidates: rows.map((r) => candidateToPublic(r, scope)), counts };
}

function getCandidateRow(id) {
  const row = db.prepare('SELECT * FROM discovery_candidates WHERE id = ?').get(String(id));
  if (!row) throw new DiscoveryError('Candidate not found', 404);
  return row;
}

const FILL = ['ip', 'name', 'vendor', 'platform', 'model', 'serial', 'os_version', 'sys_object_id', 'sys_descr'];

/**
 * Insert or refresh one candidate. Matching: same key, else same IP, else (no IP) same name.
 * Existing values are kept; empty ones are filled. Status is never changed here (ignored stays ignored).
 */
function upsertCandidate(c) {
  const key = C.candidateKey(c);
  if (!key) return null;
  const t = now();
  let row = db.prepare('SELECT * FROM discovery_candidates WHERE key = ?').get(key);
  if (!row && c.ip) row = db.prepare('SELECT * FROM discovery_candidates WHERE ip = ? ORDER BY first_seen LIMIT 1').get(c.ip);
  if (!row && !c.ip && c.name) {
    row = db.prepare("SELECT * FROM discovery_candidates WHERE lower(name) = lower(?) AND ip = '' ORDER BY first_seen LIMIT 1").get(C.shortName(c.name));
  }
  const caps = JSON.stringify([...new Set((c.caps || []).map(String))].slice(0, 20));
  if (row) {
    const set = {};
    for (const f of FILL) if (!row[f] && c[f]) set[f] = String(c[f]).slice(0, 1000);
    if ((!row.category || row.category === 'other') && c.category && c.category !== 'other') set.category = c.category;
    if (row.caps_json === '[]' && caps !== '[]') set.caps_json = caps;
    if (!row.site_id && c.siteId) set.site_id = c.siteId;
    if (!row.snmp_credential_id && c.snmpCredentialId) set.snmp_credential_id = c.snmpCredentialId;
    if (c.depth && c.depth < row.depth) {
      set.depth = c.depth;
      set.found_via = c.foundVia || row.found_via;
    }
    // a serial learned later makes the key stronger (and merges sweep + neighbour rows of one device)
    if (row.key !== key && key.startsWith('sn:') && !db.prepare('SELECT 1 FROM discovery_candidates WHERE key = ?').get(key)) set.key = key;
    const cols = Object.keys(set);
    db.prepare(
      `UPDATE discovery_candidates SET ${cols.map((k) => `${k} = ?, `).join('')}last_seen = ?, seen_count = seen_count + 1 WHERE id = ?`
    ).run(...cols.map((k) => set[k]), t, row.id);
    return { id: row.id, created: false };
  }
  const id = uuid();
  db.prepare(
    `INSERT INTO discovery_candidates (id, key, ip, name, vendor, platform, model, serial, os_version, sys_object_id, sys_descr,
       caps_json, category, source, found_via, source_target_id, source_netbox_device_id, site_id, depth, snmp_credential_id,
       status, target_id, first_seen, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
  ).run(
    id, key, c.ip || '', C.shortName(c.name).slice(0, 200), c.vendor || '', c.platform || '', String(c.model || '').slice(0, 200),
    String(c.serial || '').slice(0, 100), c.os_version || '', c.sys_object_id || '', String(c.sys_descr || '').slice(0, 1000),
    caps, c.category || 'other', c.source, String(c.foundVia || '').slice(0, 300), c.sourceTargetId || null,
    c.sourceNetboxDeviceId || null, c.siteId || null, c.depth || 1, c.snmpCredentialId || null, c.targetId || null, t, t
  );
  return { id, created: true };
}

function setStatus(id, status, user) {
  const row = getCandidateRow(id);
  if (status === 'ignored' && !['pending', 'failed'].includes(row.status)) throw new DiscoveryError(`A ${row.status} device cannot be ignored`, 409);
  if (status === 'pending' && row.status !== 'ignored') throw new DiscoveryError('Only ignored devices can go back to the inbox', 409);
  db.prepare('UPDATE discovery_candidates SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?').run(status, user || '', now(), row.id);
  return candidateToPublic(getCandidateRow(row.id));
}

/**
 * Called with every complete inventory report (Phase 1 buildReport).
 * items: [{ target, facts }], rows: report rows (neighbors.unresolved from Phase 4).
 */
function ingestReport(items, rows) {
  const scope = getScope();
  const targetIps = new Map(db.prepare('SELECT id, mgmt_ip, crawl_depth, netbox_device_id FROM discovery_targets').all().map((t) => [t.mgmt_ip, t]));
  const depthOf = new Map([...targetIps.values()].map((t) => [t.id, t.crawl_depth || 0]));
  const factsOf = new Map(items.filter((i) => i.facts).map((i) => [i.target.id, i.facts]));
  // a neighbour that is one of our targets (seen by its name or serial) is not a new device
  const targetNames = new Set(db.prepare('SELECT name FROM discovery_targets').all().map((t) => C.shortName(t.name).toLowerCase()));
  const targetSerials = new Set();
  for (const i of items) {
    const d = i.facts?.device;
    if (!d) continue;
    if (d.hostname) targetNames.add(C.shortName(d.hostname).toLowerCase());
    for (const sn of [d.serial, ...(d.members || []).map((m) => m.serial)]) if (sn) targetSerials.add(String(sn).toUpperCase());
  }
  let added = 0;
  db.transaction(() => {
    for (const row of rows) {
      const facts = factsOf.get(row.targetId);
      if (!facts) continue;
      const dev = facts.device || {};
      const targetDepth = depthOf.get(row.targetId) || 0;

      // a target that answers but matches no NetBox device at all
      if (row.status === 'unlinked' && !row.suggestedLink && !row.netboxDeviceId) {
        const r = upsertCandidate({
          source: 'target',
          ip: row.mgmtIp,
          name: dev.hostname || row.name,
          vendor: dev.vendor,
          platform: dev.platform,
          model: dev.model,
          serial: dev.serial,
          os_version: dev.os_version,
          sys_object_id: dev.sys_object_id,
          category: C.categorize({ platformText: `${dev.vendor || ''} ${dev.platform || ''} ${dev.model || ''}`, name: dev.hostname }),
          foundVia: `target "${row.name}" (no NetBox device matches)`,
          sourceTargetId: row.targetId,
          targetId: row.targetId,
          siteId: items.find((i) => i.target.id === row.targetId)?.target.siteId || null,
          depth: Math.max(1, targetDepth)
        });
        if (r?.created) added++;
      }
      // a target linked meanwhile (by hand or Phase 2): its inbox row is done
      if (row.netboxDeviceId && row.status !== 'unlinked') {
        db.prepare(
          "UPDATE discovery_candidates SET status = 'created', netbox_device_id = ?, result = 'Target linked to a NetBox device', decided_at = ? WHERE target_id = ? AND status = 'pending' AND source = 'target'"
        ).run(row.netboxDeviceId, now(), row.targetId);
      }

      // neighbours that are not NetBox devices
      const depth = targetDepth + 1;
      if (depth > scope.maxDepth) continue;
      for (const u of row.neighbors?.notInNetbox || []) {
        const nb = (facts.neighbors || []).find((n) => n.local_if === u.local && (n.remote_name || n.remote_mgmt_ip || n.remote_chassis_id || '?') === u.remote) || {};
        const ip = nb.remote_mgmt_ip || u.mgmtIp || '';
        const known = (ip && targetIps.get(ip)) || targetNames.has(C.shortName(nb.remote_name || u.remote).toLowerCase()) ||
          (nb.remote_serial && targetSerials.has(String(nb.remote_serial).toUpperCase()));
        if (known) continue; // already a target: Phase 1 compares it (or the 'target' source above lists it)
        const platform = C.identifySnmp('', nb.remote_platform || u.platform || '').platform;
        const r = upsertCandidate({
          source: 'neighbor',
          ip: C.IPV4.test(ip) ? ip : '',
          name: nb.remote_name || u.remote,
          vendor: C.identifySnmp('', nb.remote_platform || '').vendor || '',
          platform: platform || '',
          model: modelFrom(nb.remote_platform),
          serial: nb.remote_serial,
          sys_descr: nb.remote_platform || u.platform || '',
          caps: nb.remote_caps || [],
          category: C.categorize({ caps: nb.remote_caps || [], platformText: nb.remote_platform || u.platform || '', name: nb.remote_name || u.remote }),
          foundVia: `${row.netbox?.name || row.name} ${u.local} (${(nb.protocol || u.protocol || 'lldp').toUpperCase()})`,
          sourceTargetId: row.targetId,
          sourceNetboxDeviceId: row.netbox?.id || null,
          siteId: items.find((i) => i.target.id === row.targetId)?.target.siteId || null,
          depth
        });
        if (r?.created) added++;
      }
    }
  })();
  return { added };
}

// ------------------------------------------------------------------ sweeps
function sweepToPublic(r) {
  return {
    id: r.id,
    cidr: r.cidr,
    siteId: r.site_id,
    candidateId: r.candidate_id,
    status: r.status,
    requestedBy: r.requested_by,
    error: r.error,
    scanned: r.scanned,
    alive: r.alive,
    snmp: r.snmp,
    added: r.added,
    createdAt: r.created_at,
    startedAt: r.started_at,
    finishedAt: r.finished_at
  };
}

function listSweeps(limit = 20) {
  const lim = Math.min(100, Math.max(1, Number(limit) || 20));
  return db.prepare('SELECT * FROM discovery_sweeps ORDER BY created_at DESC LIMIT ?').all(lim).map(sweepToPublic);
}

function getSweep(id) {
  const r = db.prepare('SELECT * FROM discovery_sweeps WHERE id = ?').get(String(id));
  if (!r) throw new DiscoveryError('Sweep not found', 404);
  const out = sweepToPublic(r);
  out.result = r.result_json ? P(r.result_json, null) : null;
  return out;
}

function startSweep({ cidr, siteId = null, candidateId = null }, user) {
  const c = C.parseCidr(cidr);
  if (!c) throw new DiscoveryError('Give a subnet as a.b.c.d/nn');
  const scope = getScope();
  if (!scope.subnets.length) throw new DiscoveryError('No allowed subnets yet: add the management subnets under "Scope" first');
  const allowed = scope.subnets.find((s) => C.cidrWithin(c, s.cidr));
  if (!allowed) throw new DiscoveryError(`${c.cidr} is not inside an allowed subnet; sweeps never leave the allowed subnets`);
  if (C.sweepHostCount(c) > SWEEP_MAX_HOSTS) throw new DiscoveryError(`${c.cidr} has ${C.sweepHostCount(c)} addresses; sweep at most ${SWEEP_MAX_HOSTS} at a time (a /22)`);
  if (db.prepare("SELECT 1 FROM discovery_sweeps WHERE cidr = ? AND status IN ('queued', 'running')").get(c.cidr)) {
    throw new DiscoveryError(`A sweep of ${c.cidr} is already queued or running`, 409);
  }
  if (siteId && !db.prepare('SELECT 1 FROM sites WHERE id = ?').get(String(siteId))) throw new DiscoveryError('Site not found', 404);
  const id = uuid();
  db.prepare(
    "INSERT INTO discovery_sweeps (id, cidr, site_id, candidate_id, status, requested_by, created_at) VALUES (?, ?, ?, ?, 'queued', ?, ?)"
  ).run(id, c.cidr, siteId || allowed.siteId || null, candidateId, user || '', now());
  const old = db.prepare('SELECT id FROM discovery_sweeps ORDER BY created_at DESC LIMIT -1 OFFSET ?').all(SWEEPS_KEEP);
  for (const o of old) db.prepare("DELETE FROM discovery_sweeps WHERE id = ? AND status NOT IN ('queued', 'running')").run(o.id);
  const online = svc.collectorsOnline();
  const out = getSweep(id);
  out.warning = !online.some((x) => (x.capabilities || []).includes('sweep'))
    ? 'No online collector can sweep yet (collector 0.5.0 or later). The sweep waits in the queue.'
    : !scope.snmpCredentialIds.length
      ? 'No SNMP credential is set for sweeps: devices are found by address only, without name or model.'
      : null;
  return out;
}

function probeCandidate(id, user) {
  const row = getCandidateRow(id);
  if (!row.ip) throw new DiscoveryError('This device has no management IP to probe');
  return startSweep({ cidr: `${row.ip}/32`, siteId: row.site_id, candidateId: row.id }, user);
}

function cancelSweep(id) {
  const r = db.prepare('SELECT * FROM discovery_sweeps WHERE id = ?').get(String(id));
  if (!r) throw new DiscoveryError('Sweep not found', 404);
  if (!['queued', 'running'].includes(r.status)) throw new DiscoveryError(`Sweep is ${r.status}`, 409);
  db.prepare("UPDATE discovery_sweeps SET status = 'cancelled', finished_at = ?, lease_until = NULL WHERE id = ?").run(now(), r.id);
  return getSweep(r.id);
}

const leaseSweepTx = db.transaction((collectorId) => {
  const t = now();
  db.prepare(
    "UPDATE discovery_sweeps SET status = 'failed', finished_at = ?, error = 'Collector lease expired' WHERE status = 'running' AND lease_until < ? AND attempts >= ?"
  ).run(t, t, SWEEP_MAX_ATTEMPTS);
  const r = db
    .prepare("SELECT * FROM discovery_sweeps WHERE status = 'queued' OR (status = 'running' AND lease_until < ?) ORDER BY created_at LIMIT 1")
    .get(t);
  if (!r) return null;
  db.prepare(
    "UPDATE discovery_sweeps SET status = 'running', lease_owner = ?, lease_until = ?, attempts = attempts + 1, started_at = COALESCE(started_at, ?) WHERE id = ?"
  ).run(collectorId, t + SWEEP_LEASE_MS, t, r.id);
  return r;
});

/** collector lease: one sweep with the SNMP credentials to try (secrets only go to the local collector) */
function leaseSweep(collectorId) {
  const r = leaseSweepTx(collectorId);
  if (!r) return null;
  const scope = getScope();
  const candidate = r.candidate_id ? db.prepare('SELECT snmp_credential_id FROM discovery_candidates WHERE id = ?').get(r.candidate_id) : null;
  const ids = [...new Set([candidate?.snmp_credential_id, ...scope.snmpCredentialIds].filter(Boolean))];
  const snmp = ids.map((id) => ({ id, ...svc.credentialForCollector(id) })).filter((x) => x.kind);
  return {
    job: { id: r.id, kind: 'sweep', attempt: r.attempts + 1 },
    sweep: { id: r.id, cidr: r.cidr, rate_pps: scope.ratePps, tcp_check: scope.tcpCheck, max_hosts: SWEEP_MAX_HOSTS },
    credentials: { snmp },
    timeout_sec: 2
  };
}

/** NetBox devices owning these IPs (ipam), so known devices are not listed as new */
async function netboxIpOwners(ips) {
  const owners = new Map();
  const list = [...new Set(ips)];
  for (let i = 0; i < list.length; i += 40) {
    const part = list.slice(i, i + 40);
    const found = await netboxFetchAll(`/ipam/ip-addresses/?${part.map((ip) => `address=${encodeURIComponent(ip)}`).join('&')}`);
    for (const a of found) {
      const dev = a.assigned_object?.device;
      if (dev?.id) owners.set(String(a.address).split('/')[0], { id: dev.id, name: dev.name || dev.display });
    }
  }
  return owners;
}

function validSweepData(d) {
  return d && typeof d === 'object' && Array.isArray(d.hosts) && Number.isFinite(Number(d.scanned)) &&
    d.hosts.every((h) => h && C.IPV4.test(String(h.ip || '')));
}

async function completeSweep(id, collectorId, { status, data, error }) {
  const r = db.prepare('SELECT * FROM discovery_sweeps WHERE id = ?').get(String(id));
  if (!r) throw new DiscoveryError('Sweep not found', 404);
  if (r.status !== 'running' || r.lease_owner !== collectorId) throw new DiscoveryError('Sweep is not leased by this collector', 409);
  const t = now();
  if (status !== 'done' || !validSweepData(data)) {
    const msg = status === 'done' ? 'Result does not match sweep/v1' : String(error || 'failed');
    db.prepare("UPDATE discovery_sweeps SET status = 'failed', error = ?, finished_at = ?, lease_until = NULL WHERE id = ?").run(msg.slice(0, 2000), t, r.id);
    return getSweep(r.id);
  }
  const scope = getScope();
  const hosts = data.hosts.filter((h) => C.inScope(h.ip, scope.subnets) && C.ipInCidr(h.ip, r.cidr)); // never trust more than was asked
  let owners = new Map();
  let nbError = '';
  try {
    owners = await netboxIpOwners(hosts.map((h) => h.ip));
  } catch (err) {
    nbError = `NetBox check failed (${err.message}); every answering address is listed`;
  }
  const targetIps = new Set(db.prepare('SELECT mgmt_ip FROM discovery_targets').all().map((x) => x.mgmt_ip));
  let added = 0;
  const known = [];
  db.transaction(() => {
    for (const h of hosts) {
      const s = h.snmp || null;
      if (r.candidate_id) {
        // one-address probe: enrich that row only
        if (!s) continue;
        const ident = C.identifySnmp(s.sys_object_id, s.sys_descr);
        upsertCandidate({
          source: 'sweep',
          ip: h.ip,
          name: s.sys_name,
          vendor: ident.vendor,
          platform: ident.platform,
          sys_object_id: s.sys_object_id,
          sys_descr: s.sys_descr,
          os_version: s.os_version,
          snmpCredentialId: s.credential_id
        });
        db.prepare('UPDATE discovery_candidates SET snmp_credential_id = COALESCE(snmp_credential_id, ?) WHERE id = ?').run(s.credential_id || null, r.candidate_id);
        continue;
      }
      if (targetIps.has(h.ip)) {
        known.push({ ip: h.ip, as: 'target' });
        continue;
      }
      const owner = owners.get(h.ip);
      if (owner) {
        known.push({ ip: h.ip, as: `NetBox ${owner.name} (#${owner.id})` });
        continue;
      }
      const ident = s ? C.identifySnmp(s.sys_object_id, s.sys_descr) : { vendor: '', platform: '' };
      const res = upsertCandidate({
        source: 'sweep',
        ip: h.ip,
        name: s?.sys_name || '',
        vendor: ident.vendor,
        platform: ident.platform,
        sys_object_id: s?.sys_object_id,
        sys_descr: s?.sys_descr,
        os_version: s?.os_version,
        category: C.categorize({ sysObjectId: s?.sys_object_id || '', sysDescr: s?.sys_descr || '', name: s?.sys_name || '' }),
        foundVia: `sweep ${r.cidr} (${h.via || 'reply'})`,
        siteId: r.site_id || C.scopeOf(h.ip, scope.subnets)?.siteId || null,
        depth: 1,
        snmpCredentialId: s?.credential_id || null
      });
      if (res?.created) added++;
    }
    const result = { ...data, hosts: undefined, known, warnings: [...(data.warnings || []), ...(nbError ? [nbError] : [])] };
    db.prepare(
      "UPDATE discovery_sweeps SET status = 'done', scanned = ?, alive = ?, snmp = ?, added = ?, result_json = ?, finished_at = ?, lease_until = NULL, error = '' WHERE id = ?"
    ).run(Number(data.scanned) || 0, hosts.length, hosts.filter((h) => h.snmp).length, added, JSON.stringify(result), t, r.id);
  })();
  return getSweep(r.id);
}

// ------------------------------------------------------------------ NetBox choices + suggestions
let optionsCache = null;
async function netboxOptions({ refresh = false } = {}) {
  if (!refresh && optionsCache && now() - optionsCache.at < 60000) return optionsCache.data;
  const pick = (list, f) => list.map(f).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const [sites, roles, types, platforms, manufacturers] = await Promise.all([
    netboxFetchAll('/dcim/sites/'),
    netboxFetchAll('/dcim/device-roles/'),
    netboxFetchAll('/dcim/device-types/'),
    netboxFetchAll('/dcim/platforms/'),
    netboxFetchAll('/dcim/manufacturers/')
  ]);
  const data = {
    sites: pick(sites, (s) => ({ id: s.id, name: s.name, slug: s.slug })),
    roles: pick(roles, (r) => ({ id: r.id, name: r.name, slug: r.slug })),
    types: types
      .map((t) => ({ id: t.id, model: t.model, slug: t.slug, part_number: t.part_number || '', manufacturer: t.manufacturer?.name || '', name: t.model }))
      .sort((a, b) => `${a.manufacturer} ${a.model}`.localeCompare(`${b.manufacturer} ${b.model}`)),
    platforms: pick(platforms, (p) => ({ id: p.id, name: p.name, slug: p.slug })),
    manufacturers: pick(manufacturers, (m) => ({ id: m.id, name: m.name, slug: m.slug }))
  };
  optionsCache = { at: now(), data };
  return data;
}

async function suggest(id) {
  const row = getCandidateRow(id);
  const cand = candidateToPublic(row);
  const opts = await netboxOptions();
  let sourceDev = null;
  if (row.source_netbox_device_id) {
    try {
      sourceDev = await netboxRequest(`/dcim/devices/${row.source_netbox_device_id}/`);
    } catch (_) {
      sourceDev = null;
    }
  }
  const topoSite = cand.siteId ? db.prepare('SELECT id, name, netboxSiteSlug FROM sites WHERE id = ?').get(cand.siteId) : null;
  const siteBySlug = topoSite?.netboxSiteSlug ? opts.sites.find((s) => s.slug === topoSite.netboxSiteSlug) : null;
  const siteByName = topoSite ? opts.sites.find((s) => s.name.toLowerCase() === String(topoSite.name).toLowerCase()) : null;
  const sourceTarget = row.source_target_id ? db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(row.source_target_id) : null;
  return {
    candidate: cand,
    options: opts,
    suggestion: {
      name: C.suggestName({ name: row.name, ip: row.ip }),
      siteId: siteBySlug?.id || siteByName?.id || sourceDev?.site?.id || null,
      roleId: C.guessRole(row.category, opts.roles, (sourceDev?.role || sourceDev?.device_role)?.id || null),
      deviceTypeId: C.guessDeviceType(row.model, opts.types),
      newType: row.model ? { model: row.model, manufacturer: row.vendor || '' } : null,
      platformId: C.guessPlatform(row.platform, opts.platforms),
      serial: row.serial || '',
      topoSiteId: cand.siteId || sourceTarget?.site_id || null,
      createTarget: Boolean(row.ip) && cand.inScope && !row.target_id,
      targetExists: Boolean(row.target_id),
      driver: C.driverFor(row.platform),
      credentialId: sourceTarget?.credential_id || null,
      snmpCredentialId: row.snmp_credential_id || sourceTarget?.snmp_credential_id || null,
      runInventory: true
    }
  };
}

// ------------------------------------------------------------------ approve -> NetBox device (+ target + run)
async function approve(id, body = {}, user = {}) {
  const { getPolicies, createDevice, ensureDeviceType } = require('./changeset.service'); // lazy: avoids a require cycle
  if (!getPolicies().writeEnabled) {
    throw new DiscoveryError('Writing to NetBox is turned off. Turn on "Allow writing to NetBox" in the Changes tab first.', 409);
  }
  const row = getCandidateRow(id);
  if (!['pending', 'failed'].includes(row.status)) throw new DiscoveryError(`This device is ${row.status}`, 409);
  const name = String(body.name || '').trim();
  if (!name) throw new DiscoveryError('Name is required');
  const siteId = Number(body.siteId);
  const roleId = Number(body.roleId);
  if (!Number.isInteger(siteId) || siteId <= 0) throw new DiscoveryError('Choose a NetBox site');
  if (!Number.isInteger(roleId) || roleId <= 0) throw new DiscoveryError('Choose a NetBox role');
  const serial = String(body.serial ?? row.serial ?? '').trim();
  const notes = [];

  // never create a second copy of something NetBox already has
  const sameName = await netboxFetchAll(`/dcim/devices/?name__ie=${encodeURIComponent(name)}&site_id=${siteId}`);
  if (sameName.length) throw new DiscoveryError(`NetBox already has "${sameName[0].name}" (#${sameName[0].id}) at this site. Ignore this row, or link its target to that device.`, 409);
  if (serial) {
    const sameSerial = await netboxFetchAll(`/dcim/devices/?serial=${encodeURIComponent(serial)}`);
    if (sameSerial.length) throw new DiscoveryError(`NetBox device "${sameSerial[0].name}" (#${sameSerial[0].id}) already has serial ${serial}`, 409);
  }

  let typeId = Number(body.deviceTypeId) || null;
  if (!typeId) {
    const model = String(body.newType?.model || '').trim();
    const manufacturer = String(body.newType?.manufacturer || '').trim();
    if (!model || !manufacturer) throw new DiscoveryError('Choose a device type, or give model and manufacturer for a new one');
    try {
      typeId = (await ensureDeviceType(model, manufacturer, notes)).type.id;
    } catch (err) {
      throw new DiscoveryError(err.message, 409);
    }
  }

  const payload = {
    name,
    device_type: typeId,
    role: roleId,
    site: siteId,
    status: 'active',
    comments: `Created by TopoForge Discovery (Phase 5), found via ${row.found_via || row.source}${row.ip ? `, management IP ${row.ip}` : ''}.`
  };
  if (serial) payload.serial = serial;
  if (Number(body.platformId)) payload.platform = Number(body.platformId);

  let device;
  try {
    device = await createDevice(payload);
  } catch (err) {
    db.prepare("UPDATE discovery_candidates SET status = 'failed', result = ?, decided_by = ?, decided_at = ? WHERE id = ?").run(
      `NetBox refused the device: ${err.message}`.slice(0, 1000), user.username || '', now(), row.id
    );
    throw new DiscoveryError(`NetBox refused the device: ${err.message}`, 502);
  } finally {
    clearNetboxMetadataCache();
    optionsCache = null;
  }
  notes.unshift(`device "${device.name}" (#${device.id}) created`);

  // target: the existing one (source "target") is linked; a new one only inside the allowed subnets
  let targetId = row.target_id || null;
  const scope = getScope();
  if (targetId) {
    db.prepare('UPDATE discovery_targets SET netbox_device_id = ?, updated_at = ? WHERE id = ?').run(device.id, now(), targetId);
    notes.push('target linked');
  } else if (body.createTarget) {
    if (!row.ip) notes.push('no target: no management IP');
    else if (!C.inScope(row.ip, scope.subnets)) notes.push(`no target: ${row.ip} is outside the allowed subnets`);
    else {
      try {
        const t = svc.saveTarget({
          name,
          mgmtIp: row.ip,
          driver: body.driver || C.driverFor(row.platform),
          credentialId: body.credentialId || null,
          snmpCredentialId: body.snmpCredentialId || null,
          siteId: body.topoSiteId || row.site_id || null,
          netboxDeviceId: device.id
        });
        targetId = t.id;
        db.prepare('UPDATE discovery_targets SET crawl_depth = ? WHERE id = ?').run(row.depth || 1, t.id);
        notes.push(`target "${t.name}" created`);
      } catch (err) {
        notes.push(`target not created: ${err.message}`);
      }
    }
  }

  let runId = null;
  if (targetId && body.runInventory !== false) {
    try {
      runId = require('./inventory.service').startRun({ scope: 'target', targetId }, user.username).id;
      notes.push('inventory run started');
    } catch (err) {
      notes.push(`inventory not started: ${err.message}`);
    }
  }

  db.prepare(
    "UPDATE discovery_candidates SET status = 'created', netbox_device_id = ?, target_id = ?, result = ?, decided_by = ?, decided_at = ? WHERE id = ?"
  ).run(device.id, targetId, notes.join('; '), user.username || '', now(), row.id);
  recordAuditLog({
    username: user.username,
    userRole: user.role,
    ipAddress: user.ip,
    category: 'discovery',
    action: 'DISCOVERY_DEVICE_CREATE',
    targetName: device.name,
    details: `${notes.join('; ')} (found via ${row.found_via || row.source})`
  });
  return { candidate: candidateToPublic(getCandidateRow(row.id)), notes, runId, targetId, netboxDeviceId: device.id };
}

module.exports = {
  getScope,
  updateScope,
  listCandidates,
  setStatus,
  ingestReport,
  upsertCandidate,
  modelFrom,
  listSweeps,
  getSweep,
  startSweep,
  probeCandidate,
  cancelSweep,
  leaseSweep,
  completeSweep,
  netboxOptions,
  suggest,
  approve
};
