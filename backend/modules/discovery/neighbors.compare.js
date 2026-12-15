/**
 * Phase 4: LLDP/CDP neighbours vs NetBox cables (pure, no I/O).
 *
 * For every neighbour the collector saw:
 *   local port  -> NetBox interface on the device, its VC members or FEX (same owners as Phase 3)
 *   remote dev  -> NetBox device by name (domain stripped), then serial (CDP "NAME(SERIAL)"),
 *                  then management IP (the device owning that IP in NetBox)
 *   remote port -> NetBox interface of that device or its VC members (case-insensitive name)
 * Then the cable state of both interfaces decides:
 *   match    a cable already joins them (directly, or through patch panels: connected_endpoints)
 *   create   neither interface has a cable
 *   replace  one or both have a cable to somewhere else, and those cables are direct
 *            interface-to-interface cables (decided 2026-12-14: replace with approval)
 *   conflict the other cable runs through a patch panel / circuit: reported, never changed
 * Neighbours that cannot be resolved are reported (not in NetBox, port unknown) and change nothing.
 */

const lc = (s) => String(s || '').trim().toLowerCase();
const short = (s) => lc(s).split('.')[0];
// NetBox interface types that cannot take a cable
const NO_CABLE = new Set(['virtual', 'lag', 'bridge']);
const typeOf = (n) => (n?.type && typeof n.type === 'object' ? n.type.value : n?.type) || '';

const ref = (device, n) => ({ deviceId: device.id, deviceName: device.name, ifaceId: n.id, ifaceName: n.name });
const peerText = (p) => {
  if (!p) return '?';
  const dev = p.device?.name || p.circuit?.cid || '';
  return dev ? `${dev}:${p.name || p.term_side || ''}` : String(p.name || p.display || p.id);
};

/** Cable seen from one interface: id, direct?, where it goes. */
function cableOf(n) {
  if (!n?.cable) return null;
  const peers = Array.isArray(n.link_peers) ? n.link_peers : [];
  const ends = Array.isArray(n.connected_endpoints) ? n.connected_endpoints : [];
  return {
    id: Number(n.cable.id ?? n.cable),
    direct: (n.link_peers_type || 'dcim.interface') === 'dcim.interface',
    peerIds: peers.map((p) => Number(p.id)),
    endpointIds: n.connected_endpoints_type === 'dcim.interface' || !n.connected_endpoints_type ? ends.map((p) => Number(p.id)) : [],
    to: peers.map(peerText).join(', ') || '?',
    via: (n.link_peers_type || '').replace('dcim.', '')
  };
}

/**
 * @param {object} p
 * @param {object} p.facts           facts/v1 with neighbors
 * @param {Array}  p.owners          NetBox devices owning this device's interfaces (Phase 3 owners)
 * @param {Map}    p.ifacesByDevice  deviceId -> NetBox interfaces (with cable fields)
 * @param {object} p.remote          { byName: Map, bySerial: Map, byIp: Map, devices: Map, vcMembers: Map }
 */
function compareNeighbors({ facts, owners, ifacesByDevice, remote }) {
  const items = [];
  const unresolved = [];
  const localByName = new Map();
  for (const d of owners) for (const n of ifacesByDevice.get(d.id) || []) localByName.set(lc(n.name), { n, device: d });

  const remoteDevice = (nb) => {
    const byName = nb.remote_name ? remote.byName.get(short(nb.remote_name)) || [] : [];
    if (byName.length === 1) return byName[0];
    if (nb.remote_serial) {
      const s = remote.bySerial.get(String(nb.remote_serial).toUpperCase()) || [];
      if (s.length === 1) return s[0];
    }
    if (nb.remote_mgmt_ip && remote.byIp.has(nb.remote_mgmt_ip)) return remote.byIp.get(nb.remote_mgmt_ip);
    if (byName.length > 1) return { ambiguous: byName.map((d) => d.name) };
    return null;
  };
  const remoteIface = (device, name) => {
    const family = device.virtual_chassis ? remote.vcMembers.get(device.virtual_chassis.id) || [device] : [device];
    for (const d of family) {
      const n = (ifacesByDevice.get(d.id) || []).find((x) => lc(x.name) === lc(name));
      if (n) return { n, device: d };
    }
    return null;
  };

  // A port with several different neighbours sits on a shared segment (unmanaged switch, hub,
  // hypervisor): no single cable can be right, so it is only reported.
  // (An entry with only a chassis MAC next to a named one is usually the same box: it is not counted.)
  const perPort = new Map();
  for (const nb of facts.neighbors || []) {
    if (!perPort.has(lc(nb.local_if))) perPort.set(lc(nb.local_if), { named: new Set(), anon: new Set() });
    const p = perPort.get(lc(nb.local_if));
    if (nb.remote_name) p.named.add(short(nb.remote_name));
    else p.anon.add(nb.remote_chassis_id || nb.remote_mgmt_ip || '?');
  }
  for (const [k, p] of perPort) perPort.set(k, p.named.size ? p.named : p.anon);

  let matched = 0;
  const seenKeys = new Set();
  const reportedShared = new Set();
  const notInNetbox = [];
  for (const nb of facts.neighbors || []) {
    const who = nb.remote_name || nb.remote_mgmt_ip || nb.remote_chassis_id || '?';
    const base = { local: nb.local_if, remote: who, remoteIf: nb.remote_if || null, protocol: nb.protocol };
    // Phase 5: every neighbour that is not a NetBox device, whatever the state of the ports
    if (!remoteDevice(nb) && !notInNetbox.some((x) => x.remote === who)) notInNetbox.push({ ...base, mgmtIp: nb.remote_mgmt_ip || null, platform: nb.remote_platform || null });
    const others = perPort.get(lc(nb.local_if));
    if (others.size > 1) {
      if (!reportedShared.has(lc(nb.local_if))) {
        reportedShared.add(lc(nb.local_if));
        unresolved.push({ ...base, remote: [...others].join(', '), code: 'multiple_neighbors', reason: `${nb.local_if} sees ${others.size} neighbours (${[...others].join(', ')}): shared segment, no cable proposed` });
      }
      continue;
    }
    const local = localByName.get(lc(nb.local_if));
    if (!local) {
      unresolved.push({ ...base, code: 'local_unknown', reason: `Local port ${nb.local_if} is not in NetBox yet (apply its interface first)` });
      continue;
    }
    if (NO_CABLE.has(typeOf(local.n))) continue; // LLDP on a LAG / virtual port: the members carry the cables
    const dev = remoteDevice(nb);
    if (!dev) {
      unresolved.push({ ...base, code: 'remote_unknown', mgmtIp: nb.remote_mgmt_ip || null, platform: nb.remote_platform || null, reason: `${who} is not a NetBox device` });
      continue;
    }
    if (dev.ambiguous) {
      unresolved.push({ ...base, code: 'remote_ambiguous', reason: `Several NetBox devices are named ${who}: ${dev.ambiguous.join(', ')}` });
      continue;
    }
    if (!nb.remote_if) {
      unresolved.push({ ...base, code: 'remote_port_unknown', reason: `${dev.name} did not say which port (LLDP port id is a MAC or number)` });
      continue;
    }
    const rem = remoteIface(dev, nb.remote_if);
    if (!rem) {
      unresolved.push({ ...base, code: 'remote_port_unknown', reason: `${dev.name} has no interface ${nb.remote_if} in NetBox (run inventory on it too)` });
      continue;
    }
    if (NO_CABLE.has(typeOf(rem.n))) continue;
    if (rem.n.id === local.n.id) continue;

    const a = ref(local.device, local.n);
    const b = ref(rem.device, rem.n);
    const key = [a.ifaceId, b.ifaceId].sort((x, y) => x - y).join('-');
    if (seenKeys.has(key)) continue; // CDP and LLDP both reported it
    seenKeys.add(key);

    const ca = cableOf(local.n);
    const cb = cableOf(rem.n);
    if (ca && (ca.peerIds.includes(b.ifaceId) || ca.endpointIds.includes(b.ifaceId))) {
      matched++;
      continue;
    }
    const old = [ca, cb].filter(Boolean).filter((c, i, arr) => arr.findIndex((x) => x.id === c.id) === i);
    const describe = (c, side) => ({ id: c.id, from: `${side.deviceName}:${side.ifaceName}`, to: c.to, direct: c.direct, via: c.via });
    const oldCables = [ca && describe(ca, a), cb && cb.id !== ca?.id && describe(cb, b)].filter(Boolean);
    const item = { key, a, b, protocol: nb.protocol, oldCables };
    if (!old.length) items.push({ kind: 'create', ...item });
    else if (old.every((c) => c.direct)) items.push({ kind: 'replace', ...item });
    else {
      items.push({
        kind: 'conflict',
        ...item,
        reason: `NetBox runs ${oldCables.map((c) => `${c.from} through ${c.via || 'a patch panel'} to ${c.to}`).join(' and ')}; ${nb.protocol.toUpperCase()} sees ${b.deviceName}:${b.ifaceName}. Patch cabling is never changed.`
      });
    }
  }

  const count = (k) => items.filter((i) => i.kind === k).length;
  return {
    seen: (facts.neighbors || []).length,
    matched,
    create: count('create'),
    replace: count('replace'),
    conflict: count('conflict'),
    unknown: unresolved.filter((u) => u.code === 'remote_unknown').length,
    items,
    unresolved,
    notInNetbox
  };
}

module.exports = { compareNeighbors, cableOf };
