/**
 * 9.5.0: link traffic, the pure part (no I/O; tested in linktraffic.test.js).
 */
const { ifField, ifIdOf, ifNameOf, OPER } = require('./ifitems');
const { ifKey } = require('./ifname');

const DEFAULT_THRESHOLDS = { warn: 50, crit: 80 };
const num = (v) => (v === undefined || v === null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));

/** "10G", "1 Gbps", "100M", "2.5G" -> bits per second (null when unknown) */
function capacityBps(text) {
  const m = /^\s*([\d.]+)\s*([kmgt])?/i.exec(String(text || ''));
  if (!m) return null;
  const v = Number(m[1]);
  if (!Number.isFinite(v) || v <= 0) return null;
  const mult = { k: 1e3, m: 1e6, g: 1e9, t: 1e12 }[(m[2] || 'm').toLowerCase()];
  return v * mult;
}

/** interfaces of one host from its items: Map ifKey(name) -> { name, inBps, outBps, speedBps, status } */
function interfacesFromItems(items) {
  const byIf = new Map();
  for (const it of items) {
    if (String(it.state ?? '0') !== '0') continue;
    const field = ifField(it.key_);
    if (!['in', 'out', 'speed', 'status'].includes(field)) continue;
    const id = ifIdOf(it);
    if (!id) continue;
    if (!byIf.has(id)) byIf.set(id, { name: ifNameOf(it).name });
    const e = byIf.get(id);
    const v = num(it.lastvalue);
    if (field === 'in') e.inBps = v;
    else if (field === 'out') e.outBps = v;
    else if (field === 'speed') e.speedBps = v;
    else e.status = v === null ? null : OPER[v] || String(v);
    if (field === 'in' || field === 'out') e.clock = Math.max(e.clock || 0, Number(it.lastclock) || 0);
  }
  const out = new Map();
  for (const e of byIf.values()) if (e.name && (e.inBps != null || e.outBps != null)) out.set(ifKey(e.name), e);
  return out;
}

const splitPorts = (s) => String(s || '').split(',').map((p) => p.trim()).filter(Boolean);

/** traffic of one link end: { inBps, outBps, speedBps, members } or null */
function endTraffic(ifs, ports, lagName) {
  if (!ifs || !ifs.size) return null;
  const list = ports.length ? ports : [];
  // a Port-Channel whose LAG interface is in Zabbix: use it (members only for the tooltip)
  const lag = lagName ? ifs.get(ifKey(lagName)) : null;
  const members = list.map((p) => ({ port: p, i: ifs.get(ifKey(p)) })).filter((m) => m.i);
  if (!lag && !members.length) return null;
  const sum = (k) => members.reduce((a, m) => (m.i[k] == null ? a : (a ?? 0) + m.i[k]), null);
  const src = lag || null;
  return {
    inBps: src ? src.inBps ?? null : sum('inBps'),
    outBps: src ? src.outBps ?? null : sum('outBps'),
    speedBps: src && src.speedBps ? src.speedBps : sum('speedBps'),
    down: members.length > 0 && members.every((m) => m.i.status === 'down'),
    clock: Math.max(src?.clock || 0, ...members.map((m) => m.i.clock || 0)),
    members: members.map((m) => ({ port: m.port, inBps: m.i.inBps ?? null, outBps: m.i.outBps ?? null, speedBps: m.i.speedBps ?? null, status: m.i.status ?? null }))
  };
}

function level(util, th) {
  if (util == null) return 'unknown';
  if (util >= th.crit) return 'critical';
  if (util >= th.warn) return 'warning';
  return 'ok';
}

/**
 * links: rows of the links table; ifsByNode: Map nodeId -> Map(ifKey -> iface)
 * -> { [linkId]: { aToB, bToA, speedBps, util, level, from, members, clock } } (links with no data left out)
 */
function computeLinkTraffic(links, ifsByNode, th = DEFAULT_THRESHOLDS) {
  const out = {};
  for (const l of links) {
    const isPc = l.type === 'port-channel';
    const srcPorts = splitPorts(isPc && l.sourceMemberPorts ? l.sourceMemberPorts : l.sourcePort);
    const dstPorts = splitPorts(isPc && l.targetMemberPorts ? l.targetMemberPorts : l.targetPort);
    if (!srcPorts.length && !dstPorts.length) continue;
    const lagName = isPc ? l.label : '';
    const a = srcPorts.length ? endTraffic(ifsByNode.get(l.sourceId), srcPorts, lagName) : null;
    const b = a ? null : dstPorts.length ? endTraffic(ifsByNode.get(l.targetId), dstPorts, lagName) : null;
    const e = a || b;
    if (!e || (e.inBps == null && e.outBps == null)) continue;
    const aToB = a ? e.outBps : e.inBps;
    const bToA = a ? e.inBps : e.outBps;
    const speedBps = e.speedBps || capacityBps(l.capacity);
    const peak = Math.max(aToB || 0, bToA || 0);
    const util = speedBps ? Math.min(100, +((peak / speedBps) * 100).toFixed(1)) : null;
    out[l.id] = { aToB, bToA, speedBps: speedBps || null, util, level: e.down ? 'down' : level(util, th), from: a ? 'source' : 'target', members: isPc ? e.members : undefined, clock: e.clock ? e.clock * 1000 : null };
  }
  return out;
}


module.exports = { computeLinkTraffic, interfacesFromItems, capacityBps, endTraffic, level, DEFAULT_THRESHOLDS };
