/**
 * Phase 2 planner: Phase 1 report rows + field policies -> proposed NetBox changes (pure, no I/O).
 *
 * Every change carries what NetBox had when the report was built ("current"), so the apply step
 * can refuse to overwrite something a person changed in the meantime (status "stale").
 * Nothing is deleted, with one exception: cable.replace (Phase 4) removes the old direct cable(s)
 * of a port, and only after explicit approval (its policy can never be "auto").
 * Serial conflicts, hostname and platform differences are never changed.
 */

// Apply order follows NetBox dependencies: link first, plain fields, type, then VC, then new devices.
const KINDS = {
  'target.link': { order: 10, policy: 'link', label: 'Link target to NetBox device' },
  'device.custom_field': { order: 20, policy: 'os_version', label: 'OS version' },
  'device.serial': { order: 30, policy: 'serial', label: 'Serial' },
  'device.device_type': { order: 40, policy: 'device_type', label: 'Device type (model)' },
  'vc.create': { order: 50, policy: 'members', label: 'Create virtual chassis' },
  'vc.member_create': { order: 60, policy: 'members', label: 'Add member to virtual chassis' },
  'device.create': { order: 70, policy: 'fex', label: 'Create device (FEX)' },
  // Phase 3
  'vlangroup.create': { order: 72, policy: 'vlan', label: 'Create site VLAN group' },
  'vlan.create': { order: 74, policy: 'vlan', label: 'Create VLAN' },
  'iface.create': { order: 80, policy: 'iface_create', label: 'Create interface' },
  'iface.update': { order: 85, policy: null, label: 'Update interface' }, // policy = the field group
  'ip.create': { order: 90, policy: 'ip', label: 'Create IP address' },
  'ip.assign': { order: 91, policy: 'ip', label: 'Assign IP address' },
  'ip.move': { order: 92, policy: 'ip', label: 'Move IP address' },
  'ip.update': { order: 93, policy: 'ip', label: 'Change IP prefix length' },
  // 8.3.0: an IP that NetBox has on another device (old device, replaced box, typo)
  'ip.reassign': { order: 94, policy: 'ip_reassign', label: 'Reassign IP from another device' },
  // Phase 4 (interfaces must exist first; replacements free their ports before new cables)
  'cable.replace': { order: 95, policy: 'cable_replace', label: 'Replace cable' },
  'cable.create': { order: 96, policy: 'cable_create', label: 'Create cable' }
};

const POLICY_KEYS = ['os_version', 'serial', 'device_type', 'members', 'fex', 'link',
  'vlan', 'iface_create', 'iface_description', 'iface_attrs', 'iface_lag', 'iface_vlan', 'ip', 'ip_reassign',
  'cable_create', 'cable_replace'];
const POLICY_VALUES = ['auto', 'approve', 'ignore'];
// Decided 2026-12-14: OS version automatic; serial, model and new members need approval.
const DEFAULT_POLICIES = {
  os_version: 'auto', serial: 'approve', device_type: 'approve', members: 'approve', fex: 'approve', link: 'approve',
  // Phase 3 (decided 2026-12-14: new interfaces and descriptions need approval; device is the source)
  vlan: 'approve', iface_create: 'approve', iface_description: 'approve', iface_attrs: 'approve', iface_lag: 'approve', iface_vlan: 'approve', ip: 'approve',
  ip_reassign: 'approve', // 8.3.0: takes the address away from another device, never automatic
  // Phase 4 (decided 2026-12-14: new cables and replacements need approval)
  cable_create: 'approve', cable_replace: 'approve'
};
// Deleting a cable and taking an IP away from another device are never automatic
const NEVER_AUTO = new Set(['cable_replace', 'ip_reassign']);
const MAX_CHANGES = Number(process.env.TOPOFORGE_CHANGESET_MAX) || 500; // changes per set (env for tests and very large networks)

function normalizePolicies(input = {}) {
  const out = { ...DEFAULT_POLICIES };
  for (const k of POLICY_KEYS) if (POLICY_VALUES.includes(input[k])) out[k] = input[k];
  for (const k of NEVER_AUTO) if (out[k] === 'auto') out[k] = 'approve';
  return out;
}

const sameSerial = (a, b) => Boolean(a) && Boolean(b) && String(a).trim().toUpperCase() === String(b).trim().toUpperCase();

/** Which member of a stack / cluster / HA pair the existing NetBox device is. */
function masterPosition(members, nbSerial) {
  const bySerial = members.find((m) => sameSerial(m.serial, nbSerial));
  if (bySerial) return bySerial.position;
  const lead = members.find((m) => ['active', 'master', 'primary'].includes(m.role));
  return (lead || members[0]).position;
}

/**
 * @param {Array} rows      Phase 1 report rows
 * @param {object} policies field policies (normalizePolicies)
 * @returns {{changes: Array, skipped: Array, ignored: number, truncated: number}}
 */
function planChanges(rows, policies, vlanSites = {}) {
  const pol = normalizePolicies(policies);
  const changes = [];
  const skipped = [];
  let ignored = 0;
  const push = (row, kind, field, current, proposed, extra = {}) => {
    let policy = pol[extra.policyKey || KINDS[kind].policy];
    delete extra.policyKey;
    // a link found by name or IP (not by serial) is never automatic
    if (extra.forceApprove) {
      if (policy === 'auto') policy = 'approve';
      delete extra.forceApprove;
    }
    if (policy === 'ignore') {
      ignored++;
      return;
    }
    changes.push({
      kind,
      policy,
      targetId: row.targetId,
      targetName: row.name,
      netboxDeviceId: row.netbox?.id ?? null,
      netboxName: row.netbox?.name ?? null,
      field,
      current: current ?? null,
      proposed,
      ...extra
    });
  };
  const skip = (row, code, message) => skipped.push({ targetId: row.targetId, targetName: row.name, code, message });

  // Two targets on one NetBox device = one physical box reached twice (or a wrong link).
  // Their facts could disagree, so nothing is written for that device until a person fixes it.
  const linkedBy = new Map();
  for (const row of rows) {
    const id = row.netbox?.id;
    if (id) linkedBy.set(id, [...(linkedBy.get(id) || []), row.name]);
  }

  const suggested = new Map();
  for (const row of rows) {
    if (row.status === 'unlinked' && row.suggestedLink) suggested.set(row.suggestedLink.id, [...(suggested.get(row.suggestedLink.id) || []), row.name]);
  }

  const vlanNeeds = new Map(); // siteId -> { site, names: Map(vid -> name) }
  const cableKeys = new Set(); // both ends of a link report it: one change

  for (const row of rows) {
    if (['pending', 'unreachable', 'netbox_error'].includes(row.status)) continue;
    const dupes = row.netbox?.id ? linkedBy.get(row.netbox.id) : null;
    if (dupes && dupes.length > 1) {
      skip(row, 'duplicate_link', `Targets ${dupes.map((n) => `"${n}"`).join(' and ')} are all linked to NetBox device "${row.netbox.name}"; keep one, then run again`);
      continue;
    }
    const dev = row.device || {};
    const nb = row.netbox;
    const codes = new Set(row.issues.map((i) => i.code));

    if (row.status === 'unlinked') {
      const taken = row.suggestedLink ? linkedBy.get(row.suggestedLink.id) : null;
      const rivals = row.suggestedLink ? suggested.get(row.suggestedLink.id) : null;
      if (!taken && rivals && rivals.length > 1) skip(row, 'duplicate_target', `Targets ${rivals.map((n) => `"${n}"`).join(' and ')} all have the serial of NetBox device "${row.suggestedLink.name}"; keep one target, then run again`);
      else if (taken) skip(row, 'duplicate_target', `NetBox device "${row.suggestedLink.name}" (same serial) is already linked to target "${taken[0]}"; this target is probably a duplicate`);
      else if (row.suggestedLink) {
        const by = row.suggestedLink.by || 'serial';
        push(row, 'target.link', 'netbox_device_id', row.netboxDeviceId, { id: row.suggestedLink.id, name: row.suggestedLink.name, by }, by === 'serial' ? {} : { forceApprove: true });
      } else skip(row, 'unlinked', row.linkHelp || 'Not linked and no NetBox device matches its serial, name or IP; link it in Targets > Edit > NetBox device');
      continue;
    }
    if (!nb) continue;

    // conflicts are reported, never changed
    for (const i of row.issues.filter((x) => ['serial_conflict', 'member_conflict'].includes(x.code))) skip(row, i.code, i.message);
    for (const i of row.issues.filter((x) => x.code === 'vc_member_not_seen')) skip(row, i.code, `${i.message}. Nothing is deleted; check the stack by hand.`);

    if ((codes.has('os_version_mismatch') || codes.has('os_version_empty')) && nb.osVersionField && dev.os_version) {
      push(row, 'device.custom_field', nb.osVersionField, nb.osVersion ?? null, dev.os_version);
    }
    if ((codes.has('serial_empty') || codes.has('serial_mismatch')) && dev.serial) {
      if (codes.has('serial_conflict')) skip(row, 'serial_blocked', `Serial ${dev.serial} is on another NetBox device; resolve the conflict first`);
      else push(row, 'device.serial', 'serial', nb.serial || '', dev.serial);
    }
    if (codes.has('model_mismatch') && dev.model) {
      push(row, 'device.device_type', 'device_type', nb.partNumber || nb.model, { model: dev.model, manufacturer: dev.vendor || nb.manufacturer || null });
    }

    const missing = row.issues.filter((i) => i.code === 'member_missing');
    if (missing.length) {
      const members = dev.members || [];
      const missingSerials = new Set(
        members.filter((m) => missing.some((i) => String(i.device || '').includes(m.serial))).map((m) => m.serial)
      );
      const stackMissing = members.filter((m) => m.role !== 'fex' && missingSerials.has(m.serial));
      const fexMissing = members.filter((m) => m.role === 'fex' && missingSerials.has(m.serial));
      const base = nb.name;

      if (stackMissing.length) {
        const vc = nb.virtualChassis;
        const masterPos = masterPosition(members, nb.serial);
        if (!vc) push(row, 'vc.create', 'virtual_chassis', null, { name: base, masterPosition: masterPos });
        for (const m of stackMissing) {
          const taken = vc?.members.find((x) => x.position === m.position);
          if (taken) {
            skip(row, 'position_taken', `Position ${m.position} in virtual chassis "${vc.name}" belongs to "${taken.name}" (${taken.serial || 'no serial'}); fix by hand`);
            continue;
          }
          if (!vc && m.position === masterPos) continue; // the existing device becomes this position
          push(row, 'vc.member_create', 'members', null, { name: `${base}-${m.position}`, serial: m.serial, model: m.model || null, position: m.position, role: m.role || null });
        }
      }
      for (const m of fexMissing) {
        push(row, 'device.create', 'fex', null, { name: `${base}-FEX${m.position}`, serial: m.serial, model: m.model || null, fex: m.position });
      }
    }

    // ---- Phase 3: interfaces, IPs, VLANs
    const ifc = row.interfaces;
    if (ifc) {
      const site = nb.siteRef;
      const need = (vid, name) => {
        if (!site || !Number.isInteger(Number(vid)) || Number(vid) < 1 || Number(vid) > 4094) return; // NetBox VLAN IDs: 1-4094
        if (!vlanNeeds.has(site.id)) vlanNeeds.set(site.id, { site, names: new Map() });
        const names = vlanNeeds.get(site.id).names;
        if (!names.get(vid)) names.set(vid, name || null);
      };
      for (const v of row.vlans || []) need(v.vid, v.name);
      const shown = (x) => ({ policyKey: undefined, netboxDeviceId: x.deviceId, netboxName: x.deviceName });
      for (const it of ifc.items) {
        const ref = { deviceId: it.deviceId, deviceName: it.deviceName, interface: it.name, siteId: site?.id ?? null };
        if (it.kind === 'create') {
          need(it.proposed.untagged);
          (it.proposed.tagged || []).forEach((v) => need(v));
          push(row, 'iface.create', it.name, null, { ...ref, ...it.proposed }, shown(it));
        } else if (it.kind === 'update') {
          const groups = new Map();
          for (const f of it.fields) {
            if (f.field === 'untagged') need(f.device);
            if (f.field === 'tagged') (f.device || []).forEach((v) => need(v));
            if (!groups.has(f.group)) groups.set(f.group, []);
            groups.get(f.group).push(f);
          }
          for (const [group, fields] of groups) {
            push(row, 'iface.update', it.name,
              Object.fromEntries(fields.map((f) => [f.field, f.netbox])),
              { ...ref, interfaceId: it.interfaceId, set: Object.fromEntries(fields.map((f) => [f.field, f.device])) },
              { ...shown(it), policyKey: group });
          }
        } else if (it.kind === 'ip_create') {
          push(row, 'ip.create', it.name, null, { ...ref, address: it.address, vrf: it.vrf }, shown(it));
        } else if (it.kind === 'ip_assign' || it.kind === 'ip_move') {
          push(row, it.kind === 'ip_assign' ? 'ip.assign' : 'ip.move', it.name, it.current, { ...ref, ipId: it.ipId, address: it.address }, shown(it));
        } else if (it.kind === 'ip_update') {
          push(row, 'ip.update', it.name, it.current, { ...ref, ipId: it.ipId, address: it.address }, shown(it));
        } else if (it.kind === 'ip_reassign') {
          push(row, 'ip.reassign', it.name, it.current, { ...ref, ipId: it.ipId, address: it.address, from: it.from, fromRead: it.fromRead }, shown(it));
        }
      }
      for (const x of ifc.skipped.filter((k) => ['ip_conflict', 'ip_duplicate'].includes(k.code))) skip(row, x.code, `${x.name}: ${x.reason}`);
    }

    // ---- Phase 4: cables from LLDP/CDP
    const nbr = row.neighbors;
    if (nbr) {
      for (const it of nbr.items) {
        if (cableKeys.has(it.key)) continue;
        cableKeys.add(it.key);
        const label = `${it.a.deviceName}:${it.a.ifaceName} ↔ ${it.b.deviceName}:${it.b.ifaceName}`;
        const shown = { netboxDeviceId: it.a.deviceId, netboxName: it.a.deviceName };
        if (it.kind === 'create') {
          push(row, 'cable.create', label, null, { a: it.a, b: it.b, protocol: it.protocol }, shown);
        } else if (it.kind === 'replace') {
          push(row, 'cable.replace', label, it.oldCables, { a: it.a, b: it.b, protocol: it.protocol, deleteCableIds: it.oldCables.map((c) => c.id) }, shown);
        } else if (it.kind === 'conflict') {
          skip(row, 'cable_conflict', it.reason);
        }
      }
    }
  }

  // VLANs per site: one group per site, VLANs the devices define or use that the group lacks
  for (const [siteId, { site, names }] of vlanNeeds) {
    const existing = vlanSites?.[siteId] || vlanSites?.[String(siteId)];
    const vids = new Set(existing?.vids || []);
    const missing = [...names].filter(([vid]) => !vids.has(vid)).sort((a, b) => a[0] - b[0]);
    if (!missing.length) continue;
    const pseudo = { targetId: null, name: site.name };
    const groupName = `${site.name} VLANs`;
    const slug = `${site.slug}-vlans`;
    if (!existing?.group) push(pseudo, 'vlangroup.create', 'vlan_group', null, { siteId: site.id, siteName: site.name, name: groupName, slug }, { netboxName: site.name });
    for (const [vid, name] of missing) {
      push(pseudo, 'vlan.create', `VLAN ${vid}`, null, { siteId: site.id, siteName: site.name, groupSlug: slug, vid, name: name || `VLAN${vid}` }, { netboxName: site.name });
    }
  }

  changes.sort((a, b) => KINDS[a.kind].order - KINDS[b.kind].order);
  const truncated = Math.max(0, changes.length - MAX_CHANGES);
  return { changes: changes.slice(0, MAX_CHANGES), skipped, ignored, truncated };
}

module.exports = { planChanges, normalizePolicies, masterPosition, KINDS, POLICY_KEYS, POLICY_VALUES, DEFAULT_POLICIES, MAX_CHANGES, NEVER_AUTO };
