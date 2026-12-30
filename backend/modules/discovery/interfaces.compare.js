/**
 * Phase 3: interfaces, LAG, VLAN and IPv4 of one device vs NetBox (pure, no I/O).
 *
 * Which NetBox device owns an interface (a stack or FEX spreads one CLI over several devices):
 *   1. a NetBox interface with the same name on the device, its virtual chassis members or its FEXes
 *   2. NX-OS EthernetNNN/1/x  -> the FEX device NNN (found by the FEX serial)
 *   3. IOS   Xxx<n>/0/y       -> the virtual chassis member at vc_position n
 *   4. otherwise the device itself
 * When rule 2 or 3 points at a member that is not in NetBox yet, the interface is skipped until
 * the member exists (Phase 2 creates it), so it never lands on the wrong device.
 * Nothing is deleted: NetBox interfaces not seen on the device are only counted.
 */

const NB_TYPE_BY_SPEED = { 10: '10base-t', 100: '100base-tx', 1000: '1000base-t', 2500: '2.5gbase-t', 5000: '5gbase-t', 10000: '10gbase-x-sfpp', 25000: '25gbase-x-sfp28', 40000: '40gbase-x-qsfpp', 100000: '100gbase-x-qsfp28' };
const NB_TYPE_BY_NAME = [
  [/^HundredGig/i, '100gbase-x-qsfp28'],
  [/^FortyGig/i, '40gbase-x-qsfpp'],
  [/^TwentyFiveGig/i, '25gbase-x-sfp28'],
  [/^TenGig|^xe-/i, '10gbase-x-sfpp'],
  [/^GigabitEthernet|^ge-/i, '1000base-t'],
  [/^FastEthernet/i, '100base-tx']
];
const lc = (s) => String(s ?? '').toLowerCase();
const host = (cidr) => String(cidr).split('/')[0];
// NetBox roles meant for addresses that live on several interfaces at once
const SHARED_ROLES = new Set(['anycast', 'vip', 'vrrp', 'hsrp', 'glbp', 'carp']);
const skipIp = (cidr) => /^(127\.|169\.254\.|0\.)/.test(cidr);
// NetBox accepts VLAN IDs 1-4094 only; 0 (priority tag / "no VLAN") and 4095 are dropped everywhere
const validVid = (v) => Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= 4094;

function nbType(i) {
  if (i.kind === 'lag') return 'lag';
  if (i.kind === 'virtual') return 'virtual';
  const byName = NB_TYPE_BY_NAME.find(([re]) => re.test(i.name));
  if (byName) return byName[1];
  return NB_TYPE_BY_SPEED[i.speed_mbps] || 'other';
}

/** The NetBox interface values Phase 3 compares, in one flat object. */
function nbView(n) {
  return {
    description: n.description || '',
    enabled: n.enabled !== false,
    mtu: n.mtu ?? null,
    lag: n.lag?.name || null,
    mode: n.mode?.value || n.mode || null,
    untagged: n.untagged_vlan?.vid ?? null,
    tagged: (n.tagged_vlans || []).map((v) => v.vid).sort((a, b) => a - b)
  };
}

/** What the device says, in the same shape. */
function devView(i) {
  const mode = i.mode || null;
  return {
    description: i.description || '',
    enabled: i.admin_enabled !== false,
    mtu: i.mtu ?? null,
    lag: i.lag || null,
    mode,
    untagged: (() => {
      const u = mode === 'access' ? i.access_vlan ?? null : mode ? i.native_vlan ?? null : null;
      return u === null || validVid(u) ? (u === null ? null : Number(u)) : null;
    })(),
    tagged: mode === 'tagged' ? [...new Set((i.allowed_vlans || []).filter(validVid).map(Number))].sort((a, b) => a - b) : []
  };
}

const FIELD_GROUP = { description: 'iface_description', enabled: 'iface_attrs', mtu: 'iface_attrs', lag: 'iface_lag', mode: 'iface_vlan', untagged: 'iface_vlan', tagged: 'iface_vlan' };

/**
 * @param {object} p
 * @param {object} p.facts      facts/v1 (interfaces, vlans, device.platform, device.members)
 * @param {object} p.nb         the linked NetBox device
 * @param {Array}  p.owners     NetBox devices that may own interfaces: nb, VC members, FEX devices
 * @param {Map}    p.ifacesByDevice  deviceId -> NetBox interfaces
 * @param {Map}    p.ipsByHost  '10.0.0.1' -> NetBox ip-address objects
 * @param {Map}    [p.readHosts] NetBox device id -> Set of IPv4 hosts its own target reported in this run
 */
function compareInterfaces({ facts, nb, owners, ifacesByDevice, ipsByHost, readHosts = new Map() }) {
  const platform = facts.device?.platform;
  const members = facts.device?.members || [];
  const items = [];
  const skipped = [];
  const ownerById = new Map(owners.map((d) => [d.id, d]));
  const nbByName = new Map();
  for (const d of owners) for (const n of ifacesByDevice.get(d.id) || []) nbByName.set(`${lc(n.name)}`, { n, device: d });

  const vcByPos = new Map(owners.filter((d) => d.virtual_chassis && d.virtual_chassis.id === nb.virtual_chassis?.id && d.vc_position != null).map((d) => [Number(d.vc_position), d]));
  const fexDevice = (num) => {
    const m = members.find((x) => x.role === 'fex' && Number(x.position) === num);
    return m ? owners.find((d) => lc(d.serial) === lc(m.serial)) || null : undefined;
  };

  function ownerOf(name) {
    const hit = nbByName.get(lc(name));
    if (hit) return { device: hit.device, nbIface: hit.n };
    let m;
    if (platform === 'nxos' && (m = /^Ethernet(\d{3})\/\d+\/\d+$/i.exec(name))) {
      const d = fexDevice(Number(m[1]));
      if (d === null) return { missing: `FEX ${m[1]} is not in NetBox yet` };
      if (d) return { device: d };
    }
    if (platform === 'ios' && nb.virtual_chassis && (m = /^[A-Za-z-]+(\d+)\/\d+\/\d+/.exec(name))) {
      const d = vcByPos.get(Number(m[1]));
      if (!d) return { missing: `stack member ${m[1]} is not in the virtual chassis yet` };
      return { device: d };
    }
    return { device: nb };
  }

  const seen = new Set();
  let matched = 0;
  const ifaces = [...(facts.interfaces || [])].filter((i) => i.kind !== 'other');
  // LAG parents first so members can point at them when both are created
  ifaces.sort((a, b) => (a.kind === 'lag' ? 0 : 1) - (b.kind === 'lag' ? 0 : 1));

  for (const i of ifaces) {
    const own = ownerOf(i.name);
    if (own.missing) {
      skipped.push({ name: i.name, reason: own.missing });
      continue;
    }
    const dv = devView(i);
    const ref = { deviceId: own.device.id, deviceName: own.device.name };
    if (!own.nbIface) {
      const parent = i.kind === 'virtual' && i.name.includes('.') ? i.name.split('.')[0] : null;
      items.push({ kind: 'create', name: i.name, ...ref, proposed: { ...dv, type: nbType(i), parent }, ipv4: i.ipv4 || [], vrf: i.vrf || null });
    } else {
      seen.add(own.nbIface.id);
      const nv = nbView(own.nbIface);
      const fields = [];
      if (dv.description !== nv.description) fields.push({ field: 'description', device: dv.description, netbox: nv.description });
      if (dv.enabled !== nv.enabled) fields.push({ field: 'enabled', device: dv.enabled, netbox: nv.enabled });
      // MTU only when NetBox has one or the device runs a non-default MTU (avoids 1500-everywhere noise)
      if (dv.mtu != null && dv.mtu !== nv.mtu && (nv.mtu != null || dv.mtu !== 1500)) fields.push({ field: 'mtu', device: dv.mtu, netbox: nv.mtu });
      if (lc(dv.lag) !== lc(nv.lag) && (dv.lag || nv.lag)) fields.push({ field: 'lag', device: dv.lag, netbox: nv.lag });
      if (dv.mode && (dv.mode !== nv.mode || dv.untagged !== nv.untagged || dv.tagged.join(',') !== nv.tagged.join(','))) {
        // the three VLAN fields are written together so NetBox never sees a half-changed port
        fields.push({ field: 'mode', device: dv.mode, netbox: nv.mode });
        fields.push({ field: 'untagged', device: dv.untagged, netbox: nv.untagged });
        fields.push({ field: 'tagged', device: dv.tagged, netbox: nv.tagged });
      }
      if (fields.length) items.push({ kind: 'update', name: i.name, ...ref, interfaceId: own.nbIface.id, fields: fields.map((f) => ({ ...f, group: FIELD_GROUP[f.field] })) });
      else matched++;
    }

    // ---- IPv4 on this interface
    for (const cidr of i.ipv4 || []) {
      if (skipIp(cidr)) continue;
      const found = ipsByHost.get(host(cidr)) || [];
      const here = own.nbIface ? found.find((a) => a.assigned_object_type === 'dcim.interface' && a.assigned_object_id === own.nbIface.id) : null;
      if (here) {
        if (here.address !== cidr) items.push({ kind: 'ip_update', name: i.name, ...ref, ipId: here.id, current: here.address, address: cidr });
        continue;
      }
      const elsewhere = found.find((a) => a.assigned_object_id && !(own.nbIface && a.assigned_object_id === own.nbIface.id));
      if (elsewhere) {
        const otherDev = elsewhere.assigned_object?.device;
        const sameUnit = otherDev && ownerById.has(otherDev.id);
        if (sameUnit) {
          items.push({ kind: 'ip_move', name: i.name, ...ref, ipId: elsewhere.id, address: cidr, current: `${elsewhere.assigned_object?.name || '?'}` });
          continue;
        }
        const where = `${otherDev ? `"${otherDev.name}" ` : ''}${elsewhere.assigned_object?.name || 'another object'}`;
        const role = String(elsewhere.role?.value ?? elsewhere.role ?? '').toLowerCase();
        if (elsewhere.assigned_object_type !== 'dcim.interface' || !otherDev?.id) {
          // VM interface, FHRP group, ...: never taken away automatically
          skipped.push({ name: i.name, reason: `IP ${cidr} is on ${where} (${elsewhere.assigned_object_type || 'not an interface'}) in NetBox; change it by hand`, code: 'ip_conflict' });
        } else if (SHARED_ROLES.has(role)) {
          skipped.push({ name: i.name, reason: `IP ${cidr} is on ${where} in NetBox with role "${role}" (a shared address); left alone`, code: 'ip_conflict' });
        } else if (readHosts.get(otherDev.id)?.has(host(cidr))) {
          // both devices answered with this address in the same run: a real duplicate in the network
          skipped.push({ name: i.name, reason: `IP ${cidr} is also configured on ${where} (read in this run): duplicate address in the network; fix the device, not NetBox`, code: 'ip_duplicate' });
        } else {
          items.push({ kind: 'ip_reassign', name: i.name, ...ref, ipId: elsewhere.id, address: cidr, current: where,
            from: { deviceId: otherDev.id, deviceName: otherDev.name, interfaceId: elsewhere.assigned_object_id, interfaceName: elsewhere.assigned_object?.name || null },
            fromRead: readHosts.has(otherDev.id) });
        }
        continue;
      }
      const free = found.find((a) => !a.assigned_object_id);
      if (free) items.push({ kind: 'ip_assign', name: i.name, ...ref, ipId: free.id, address: cidr, current: free.address });
      else items.push({ kind: 'ip_create', name: i.name, ...ref, address: cidr, vrf: i.vrf || null });
    }
  }

  let notSeen = 0;
  for (const d of owners) for (const n of ifacesByDevice.get(d.id) || []) if (!seen.has(n.id) && !ifaces.some((i) => lc(i.name) === lc(n.name))) notSeen++;

  const count = (k) => items.filter((x) => x.kind === k).length;
  return {
    seen: ifaces.length,
    matched,
    create: count('create'),
    update: count('update'),
    ips: items.filter((x) => x.kind.startsWith('ip_') && x.kind !== 'ip_reassign').length,
    reassign: count('ip_reassign'),
    notSeen,
    skipped,
    items
  };
}

module.exports = { compareInterfaces, nbType, nbView, devView, validVid };
