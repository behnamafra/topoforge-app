/**
 * Phase 1 drift rules: collected facts vs the NetBox device (pure functions, no I/O).
 *
 * Status of a row (first match wins):
 *   pending        job not finished yet
 *   unreachable    every transport failed (job error)
 *   netbox_error   NetBox could not be read, so nothing was compared
 *   unlinked       target has no NetBox device, or that device no longer exists
 *   conflict       a serial seen on this device belongs to another NetBox device
 *   drift          a NetBox field differs from the device (serial, model, OS version, VC members)
 *   missing        stack / HA / FEX members that exist on the device but not in NetBox
 *   match          everything compared is equal (info notes may still exist)
 * Nothing here writes to NetBox: Phase 1 only reports.
 */

const { compareInterfaces, validVid } = require('./interfaces.compare');
const { compareNeighbors } = require('./neighbors.compare');

const OS_VERSION_FIELDS = ['os_version', 'software_version', 'sw_version', 'firmware_version', 'version'];
const PLATFORM_TOKENS = { ios: ['ios', 'iosxe'], nxos: ['nxos'], junos: ['junos'], fortios: ['fortios', 'fortigate'] };
const STATUS_ORDER = ['pending', 'unreachable', 'netbox_error', 'unlinked', 'conflict', 'drift', 'missing', 'match'];

const norm = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const normModel = (v) => norm(v).replace(/^fortigate/, 'fg');
const sameSerial = (a, b) => Boolean(a) && Boolean(b) && String(a).trim().toUpperCase() === String(b).trim().toUpperCase();

/** 'equal' | 'suffix' (WS-C3750E-48PD vs WS-C3750E-48PD-S) | 'different' | 'unknown' */
function compareModel(deviceModel, nbCandidates) {
  const d = normModel(deviceModel);
  const cands = nbCandidates.map(normModel).filter(Boolean);
  if (!d || !cands.length) return 'unknown';
  if (cands.includes(d)) return 'equal';
  const close = cands.some((c) => {
    const [short, long] = c.length < d.length ? [c, d] : [d, c];
    return short.length >= 6 && long.startsWith(short) && long.length - short.length <= 2;
  });
  return close ? 'suffix' : 'different';
}

function platformMatches(platform, nbPlatform) {
  const tokens = PLATFORM_TOKENS[platform];
  if (!tokens || !nbPlatform) return null;
  const names = [norm(nbPlatform.slug), norm(nbPlatform.name)];
  if (platform === 'ios') {
    // "nxos" contains no "ios", but be explicit: an NX-OS platform is never IOS
    if (names.some((n) => n.includes('nxos'))) return false;
  }
  return names.some((n) => tokens.some((t) => n.includes(t)));
}

function osVersionFieldOf(nbDevice) {
  const cf = nbDevice?.custom_fields || {};
  return OS_VERSION_FIELDS.find((k) => Object.prototype.hasOwnProperty.call(cf, k)) || null;
}

/**
 * @param {object} p
 * @param {object} p.target      discovery target row (public shape)
 * @param {object|null} p.job    { status, error }
 * @param {object|null} p.facts  facts/v1 result
 * @param {object|null} p.nb     NetBox device (with device_type.part_number filled) or null
 * @param {object} p.index       { bySerial: Map<SERIAL, nbDevice[]>, vcMembers: Map<vcId, nbDevice[]> }
 * @param {string|null} p.netboxError
 */
function compareDevice({ target, job, facts, nb, index, netboxError = null }) {
  const issues = [];
  const add = (code, severity, field, device, netbox, message) => issues.push({ code, severity, field, device: device ?? null, netbox: netbox ?? null, message });
  const dev = facts?.device || null;
  const row = {
    targetId: target.id,
    name: target.name,
    mgmtIp: target.mgmtIp,
    netboxDeviceId: target.netboxDeviceId || null,
    jobStatus: job?.status || 'missing',
    collectedAt: facts?.collected_at || null,
    driver: facts?.driver || null,
    warnings: facts?.warnings || [],
    error: job?.status === 'failed' ? job.error || 'failed' : null,
    device: dev,
    netbox: null,
    issues,
    status: 'match'
  };

  if (!job || job.status === 'queued' || job.status === 'running') return { ...row, status: 'pending' };
  if (job.status !== 'done' || !dev) return { ...row, status: job.status === 'cancelled' ? 'pending' : 'unreachable' };
  if (netboxError) return { ...row, status: 'netbox_error', error: netboxError };

  const serialOwners = (serial) => (serial ? index.bySerial.get(String(serial).trim().toUpperCase()) || [] : []);
  const memberSerials = (dev.members || []).map((m) => m.serial);

  if (!nb) {
    // Phase 2 can link the target: one NetBox device with this serial, else one with this name, else this IP
    const owners = serialOwners(dev.serial);
    const uniq = (list) => [...new Map((list || []).map((d) => [d.id, d])).values()];
    const short = (n) => String(n || '').trim().split('.')[0].toLowerCase();
    const byName = uniq([...(index.byName?.get(short(dev.hostname)) || []), ...(index.byName?.get(short(target.name)) || [])]);
    const byIp = uniq(index.byIp?.get(String(target.mgmtIp || '').trim()) || []);
    let hint = '';
    if (owners.length === 1) {
      row.suggestedLink = { id: owners[0].id, name: owners[0].name, by: 'serial' };
      hint = ` NetBox device "${owners[0].name}" (#${owners[0].id}) has this serial; "Create change set" proposes the link.`;
    } else if (owners.length > 1) {
      hint = ` ${owners.length} NetBox devices have serial ${dev.serial}; link it by hand (Targets > Edit > NetBox device).`;
    } else if (byName.length === 1) {
      row.suggestedLink = { id: byName[0].id, name: byName[0].name, by: 'name' };
      hint = ` NetBox device "${byName[0].name}" (#${byName[0].id}) has the same name${dev.serial ? (byName[0].serial ? ` (its serial ${byName[0].serial} differs from the device's ${dev.serial})` : ` (NetBox has no serial for it; the device reports ${dev.serial})`) : ''}; "Create change set" proposes the link (needs approval).`;
    } else if (byIp.length === 1) {
      row.suggestedLink = { id: byIp[0].id, name: byIp[0].name, by: 'ip' };
      hint = ` NetBox device "${byIp[0].name}" (#${byIp[0].id}) has ${target.mgmtIp}; "Create change set" proposes the link (needs approval).`;
    } else if (byName.length > 1 || byIp.length > 1) {
      hint = ` Several NetBox devices match its name or IP; link it by hand (Targets > Edit > NetBox device).`;
    } else {
      hint = ` No NetBox device has its serial${dev.serial ? ` ${dev.serial}` : ''}, name "${short(dev.hostname) || target.name}" or IP ${target.mgmtIp}; link it by hand (Targets > Edit > NetBox device).`;
    }
    row.linkHelp = hint.trim();
    add(
      'unlinked',
      'info',
      'device',
      dev.hostname,
      null,
      target.netboxDeviceId
        ? `NetBox device #${target.netboxDeviceId} no longer exists.${hint}`
        : `Target is not linked to a NetBox device.${hint}`
    );
    return { ...row, status: 'unlinked' };
  }

  const vcId = nb.virtual_chassis?.id || null;
  const vcMembers = vcId ? index.vcMembers.get(vcId) || [] : [];
  const sameUnit = (other) => other.id === nb.id || (vcId && other.virtual_chassis?.id === vcId);
  const osField = osVersionFieldOf(nb);
  row.netbox = {
    id: nb.id,
    name: nb.name,
    url: nb.url ? String(nb.url).replace('/api/', '/') : null,
    model: nb.device_type?.model || null,
    partNumber: nb.device_type?.part_number || null,
    manufacturer: nb.device_type?.manufacturer?.name || null,
    serial: nb.serial || '',
    platform: nb.platform?.name || null,
    osVersionField: osField,
    osVersion: osField ? nb.custom_fields[osField] ?? null : null,
    virtualChassis: vcId ? { id: vcId, name: nb.virtual_chassis.name, members: vcMembers.map((m) => ({ id: m.id, name: m.name, serial: m.serial || '', position: m.vc_position ?? null })) } : null,
    site: nb.site?.name || null,
    siteRef: nb.site ? { id: nb.site.id, name: nb.site.name, slug: nb.site.slug } : null
  };
  // VLAN IDs NetBox cannot store (0 = priority tag / no VLAN, 4095, junk) are left out and reported once
  const badVids = new Set();
  for (const v of facts?.vlans || []) if (!validVid(v.vid)) badVids.add(v.vid);
  for (const i of facts?.interfaces || []) {
    for (const v of [i.access_vlan, i.native_vlan, ...(i.allowed_vlans || [])]) if (v !== null && v !== undefined && !validVid(v)) badVids.add(v);
  }
  row.vlans = (facts?.vlans || []).filter((v) => validVid(v.vid));
  if (badVids.size) {
    add('vlan_out_of_range', 'info', 'vlans', [...badVids].join(', '), null, `VLAN ID ${[...badVids].join(', ')} cannot be stored in NetBox (valid 1-4094) and is left out`);
  }

  // --- serial
  const nbSerial = (nb.serial || '').trim();
  if (dev.serial) {
    if (!nbSerial) add('serial_empty', 'drift', 'serial', dev.serial, '', 'Serial is empty in NetBox');
    else if (!sameSerial(nbSerial, dev.serial) && !memberSerials.some((s) => sameSerial(s, nbSerial))) {
      add('serial_mismatch', 'drift', 'serial', dev.serial, nbSerial, 'NetBox serial differs from the device (hardware replaced, or wrong record)');
    }
    for (const other of serialOwners(dev.serial)) {
      if (!sameUnit(other)) add('serial_conflict', 'conflict', 'serial', dev.serial, other.name, `Serial ${dev.serial} is recorded on another NetBox device "${other.name}" (#${other.id})`);
    }
  }

  // --- model
  const modelCmp = compareModel(dev.model, [nb.device_type?.part_number, nb.device_type?.model, nb.device_type?.slug]);
  const nbModelText = nb.device_type?.part_number || nb.device_type?.model || null;
  if (modelCmp === 'different') add('model_mismatch', 'drift', 'model', dev.model, nbModelText, 'Device model differs from the NetBox device type (compared with part number, model and slug)');
  else if (modelCmp === 'suffix') add('model_suffix', 'info', 'model', dev.model, nbModelText, 'Model matches except for a suffix (e.g. -S, -E, -L)');

  // --- OS version (only when NetBox has a field for it)
  if (osField && dev.os_version) {
    const nbVer = nb.custom_fields[osField];
    if (nbVer === null || nbVer === undefined || String(nbVer).trim() === '') add('os_version_empty', 'info', 'os_version', dev.os_version, '', `Custom field "${osField}" is empty in NetBox`);
    else if (String(nbVer).trim().toLowerCase() !== String(dev.os_version).trim().toLowerCase()) add('os_version_mismatch', 'drift', 'os_version', dev.os_version, String(nbVer), `Custom field "${osField}" differs from the running version`);
  }

  // --- hostname and platform (informational: often different on purpose)
  if (dev.hostname && nb.name && dev.hostname.toLowerCase() !== String(nb.name).toLowerCase() && !(vcId && vcMembers.some((m) => String(m.name).toLowerCase() === dev.hostname.toLowerCase()))) {
    add('hostname_differs', 'info', 'hostname', dev.hostname, nb.name, 'Device hostname differs from the NetBox name');
  }
  const pm = platformMatches(dev.platform, nb.platform);
  if (pm === false) add('platform_differs', 'info', 'platform', dev.platform, nb.platform?.name, 'NetBox platform does not look like the detected OS');
  else if (pm === null && dev.platform && !nb.platform) add('platform_empty', 'info', 'platform', dev.platform, null, 'Platform is empty in NetBox');

  // --- members (stack / HA / chassis cluster / FEX)
  for (const m of dev.members || []) {
    const owners = serialOwners(m.serial);
    const label = m.role === 'fex' ? `FEX ${m.position}` : `member ${m.position ?? '?'}${m.role ? ` (${m.role})` : ''}`;
    if (!owners.length) {
      add('member_missing', 'missing', 'members', `${label}: ${m.serial}${m.model ? ` ${m.model}` : ''}`, null, `${label} is not in NetBox`);
      continue;
    }
    if (m.role === 'fex') continue; // a FEX is its own NetBox device: existing anywhere is fine
    for (const other of owners) {
      if (!sameUnit(other)) {
        add('member_conflict', 'conflict', 'members', `${label}: ${m.serial}`, other.name, `Serial of ${label} is on NetBox device "${other.name}" (#${other.id}), which is not part of this device or its virtual chassis`);
      }
    }
  }
  const stackMembers = (dev.members || []).filter((m) => m.role !== 'fex');
  if (vcId && stackMembers.length) {
    for (const vm of vcMembers) {
      if (vm.serial && !stackMembers.some((m) => sameSerial(m.serial, vm.serial))) {
        add('vc_member_not_seen', 'drift', 'members', null, `${vm.name}: ${vm.serial}`, `NetBox virtual chassis member "${vm.name}" was not seen on the device (removed from the stack?)`);
      }
    }
  }

  // --- Phase 3: interfaces, LAG, VLAN, IPv4 (only when the collector sent interfaces)
  if ((facts.interfaces || []).length && index.ifacesByDevice) {
    const fexOwners = (dev.members || []).filter((m) => m.role === 'fex').flatMap((m) => serialOwners(m.serial));
    const owners = [nb, ...vcMembers.filter((m) => m.id !== nb.id), ...fexOwners.filter((f) => f.id !== nb.id)];
    const ifc = compareInterfaces({ facts, nb, owners, ifacesByDevice: index.ifacesByDevice, ipsByHost: index.ipsByHost || new Map(), readHosts: index.readHosts || new Map() });
    row.interfaces = ifc;
    const changes = ifc.create + ifc.update + ifc.ips;
    if (changes) add('interfaces_diff', 'drift', 'interfaces', `${ifc.seen} on device`, null, `${ifc.create} interface(s) to create, ${ifc.update} to update, ${ifc.ips} IP change(s)`);
    const conflicts = ifc.skipped.filter((x) => x.code === 'ip_conflict');
    if (conflicts.length) add('ip_conflict', 'conflict', 'ipv4', conflicts.map((x) => x.name).join(', '), null, `${conflicts.length} IP address(es) are on other devices in NetBox: ${conflicts[0].reason}${conflicts.length > 1 ? ' …' : ''}`);
    const moves = ifc.items.filter((x) => x.kind === 'ip_reassign');
    if (moves.length) add('ip_reassign', 'drift', 'ipv4', moves.map((x) => `${x.name} ${x.address}`).join(', '), moves.map((x) => x.current).join(', '),
      `${moves.length} IP address(es) are on another device in NetBox; "Reassign IP" moves them here (needs approval)`);
    const dups = ifc.skipped.filter((x) => x.code === 'ip_duplicate');
    if (dups.length) add('ip_duplicate', 'conflict', 'ipv4', dups.map((x) => x.name).join(', '), null, `${dups.length} IP address(es) are configured on two devices: ${dups[0].reason}${dups.length > 1 ? ' …' : ''}`);
    const waiting = ifc.skipped.filter((x) => !['ip_conflict', 'ip_duplicate'].includes(x.code));
    if (waiting.length) add('interfaces_waiting', 'info', 'interfaces', null, null, `${waiting.length} interface(s) wait for their stack member / FEX to exist in NetBox`);
    if (ifc.notSeen) add('interfaces_not_seen', 'info', 'interfaces', null, `${ifc.notSeen}`, `${ifc.notSeen} NetBox interface(s) were not seen on the device (not deleted)`);

    // --- Phase 4: LLDP/CDP neighbours vs NetBox cables
    if ((facts.neighbors || []).length && index.remote) {
      const nbr = compareNeighbors({ facts, owners, ifacesByDevice: index.ifacesByDevice, remote: index.remote });
      row.neighbors = nbr;
      if (nbr.create || nbr.replace) add('cables_diff', 'drift', 'cables', `${nbr.seen} neighbour(s)`, null, `${nbr.create} cable(s) to create, ${nbr.replace} to replace`);
      if (nbr.conflict) add('cable_conflict', 'conflict', 'cables', null, null, nbr.items.find((i) => i.kind === 'conflict').reason + (nbr.conflict > 1 ? ` (+${nbr.conflict - 1} more)` : ''));
      if (nbr.unknown) add('neighbors_unknown', 'info', 'cables', null, null, `${nbr.unknown} neighbour(s) are not NetBox devices: ${nbr.unresolved.filter((u) => u.code === 'remote_unknown').slice(0, 3).map((u) => u.remote).join(', ')}${nbr.unknown > 3 ? ' …' : ''}`);
      const waiting = nbr.unresolved.length - nbr.unknown;
      if (waiting) add('neighbors_unresolved', 'info', 'cables', null, null, `${waiting} neighbour(s) could not be matched to NetBox interfaces`);
    }
  }

  const sev = new Set(issues.map((i) => i.severity));
  const status = sev.has('conflict') ? 'conflict' : sev.has('drift') ? 'drift' : sev.has('missing') ? 'missing' : 'match';
  return { ...row, status };
}

function summarize(rows) {
  const counts = Object.fromEntries(STATUS_ORDER.map((s) => [s, 0]));
  for (const r of rows) counts[r.status] = (counts[r.status] || 0) + 1;
  return counts;
}

module.exports = { compareDevice, compareModel, platformMatches, osVersionFieldOf, summarize, STATUS_ORDER, OS_VERSION_FIELDS };
