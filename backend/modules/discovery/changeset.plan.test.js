// Unit tests of the Phase 2 planner. Run: node backend/modules/discovery/changeset.plan.test.js
const { planChanges, masterPosition, normalizePolicies } = require('./changeset.plan');
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, JSON.stringify(x)); } };
const nb = (id, name, extra = {}) => ({ id, name, serial: '', model: 'M', partNumber: 'P', manufacturer: 'Cisco', osVersionField: 'os_version', osVersion: null, virtualChassis: null, ...extra });
const row = (name, status, issues, device, netbox, extra = {}) => ({ targetId: `t-${name}`, name, status, issues, device, netbox, netboxDeviceId: netbox?.id ?? null, ...extra });
const I = (code, severity = 'drift', device = null) => ({ code, severity, device, message: code });

// duplicates
let r = planChanges([
  row('A', 'drift', [I('os_version_mismatch')], { os_version: '1' }, nb(5, 'SW')),
  row('B', 'drift', [I('os_version_mismatch')], { os_version: '2' }, nb(5, 'SW'))
], {});
ok('two targets on one device -> no change, both skipped', r.changes.length === 0 && r.skipped.filter((s) => s.code === 'duplicate_link').length === 2, r);
r = planChanges([
  row('A', 'match', [], { serial: 'S1' }, nb(5, 'SW')),
  row('U', 'unlinked', [I('unlinked', 'info')], { serial: 'S1' }, null, { suggestedLink: { id: 5, name: 'SW' } })
], {});
ok('link suggestion to an already linked device -> duplicate_target', r.changes.length === 0 && r.skipped[0]?.code === 'duplicate_target', r);
r = planChanges([row('U', 'unlinked', [I('unlinked', 'info')], { serial: 'S1' }, null, { suggestedLink: { id: 5, name: 'SW' } })], {});
ok('free link suggestion -> target.link', r.changes[0]?.kind === 'target.link' && r.changes[0].policy === 'approve');
r = planChanges([
  row('U1', 'unlinked', [I('unlinked', 'info')], { serial: 'S1' }, null, { suggestedLink: { id: 5, name: 'SW' } }),
  row('U2', 'unlinked', [I('unlinked', 'info')], { serial: 'S1' }, null, { suggestedLink: { id: 5, name: 'SW' } })
], {});
ok('two unlinked targets suggesting one device -> both skipped', r.changes.length === 0 && r.skipped.filter((s) => s.code === 'duplicate_target').length === 2, r);
// policies
r = planChanges([row('A', 'drift', [I('os_version_empty', 'info'), I('serial_empty')], { os_version: '1', serial: 'S' }, nb(5, 'SW'))], { serial: 'ignore' });
ok('ignore policy drops serial, OS auto stays', r.changes.length === 1 && r.changes[0].kind === 'device.custom_field' && r.ignored === 1, r);
ok('normalizePolicies rejects junk', normalizePolicies({ serial: 'x', os_version: 'approve' }).serial === 'approve' && normalizePolicies({ os_version: 'approve' }).os_version === 'approve');
// conflicts block serial
r = planChanges([row('A', 'conflict', [I('serial_mismatch'), I('serial_conflict', 'conflict')], { serial: 'S' }, nb(5, 'SW', { serial: 'OLD' }))], {});
ok('serial conflict blocks the serial change', !r.changes.length && r.skipped.some((s) => s.code === 'serial_blocked') && r.skipped.some((s) => s.code === 'serial_conflict'), r);
// stack into existing VC, position taken
const members = [{ position: 1, serial: 'S1', role: 'active' }, { position: 2, serial: 'S2', role: 'member' }, { position: 3, serial: 'S3', role: 'member' }];
r = planChanges([row('ST', 'missing', [I('member_missing', 'missing', 'member 2: S2'), I('member_missing', 'missing', 'member 3: S3')], { serial: 'S1', members },
  nb(5, 'ST', { serial: 'S1', virtualChassis: { id: 9, name: 'ST', members: [{ name: 'ST', serial: 'S1', position: 1 }, { name: 'OLD', serial: 'SX', position: 3 }] } }))], {});
ok('existing VC: member 2 added, position 3 taken -> skipped', r.changes.length === 1 && r.changes[0].kind === 'vc.member_create' && r.changes[0].proposed.name === 'ST-2' && r.skipped.some((s) => s.code === 'position_taken'), r);
// no VC yet: create VC, master keeps its position
r = planChanges([row('HA', 'missing', [I('member_missing', 'missing', 'member 1 (secondary): B')], { serial: 'A', members: [{ position: 0, serial: 'A', role: 'primary' }, { position: 1, serial: 'B', role: 'secondary' }] }, nb(5, 'HA', { serial: 'A' }))], {});
ok('no VC: vc.create then member', r.changes.map((c) => c.kind).join() === 'vc.create,vc.member_create' && r.changes[0].proposed.masterPosition === 0 && r.changes[1].proposed.position === 1, r);
ok('masterPosition falls back to role', masterPosition([{ position: 1, serial: 'X', role: 'member' }, { position: 2, serial: 'Y', role: 'active' }], 'Z') === 2);
// skip states
r = planChanges([row('P', 'pending', [], null, null), row('U', 'unreachable', [], null, nb(5, 'X')), row('N', 'netbox_error', [], {}, null)], {});
ok('pending/unreachable/netbox_error produce nothing', r.changes.length === 0 && r.skipped.length === 0);
// cap
const many = Array.from({ length: 650 }, (_, i) => row(`D${i}`, 'drift', [I('os_version_mismatch')], { os_version: 'v' }, nb(i + 1, `D${i}`)));
r = planChanges(many, {});
ok('cap at 500 changes', r.changes.length === 500 && r.truncated === 150);

// ---- Phase 3
const site = { id: 7, name: 'HQ', slug: 'hq' };
const ifRow = (name, id, items, vlans = [], extra = {}) => row(name, 'drift', [I('interfaces_diff')], { os_version: null }, nb(id, name, { siteRef: site }), {
  vlans, interfaces: { seen: 1, matched: 0, create: 0, update: 0, ips: 0, notSeen: 0, skipped: [], items }, ...extra });
r = planChanges([
  ifRow('SW1', 1, [
    { kind: 'create', name: 'Port-channel1', deviceId: 1, deviceName: 'SW1', proposed: { type: 'lag', mode: 'tagged', untagged: 99, tagged: [10, 20] } },
    { kind: 'update', name: 'Gi1/0/1', deviceId: 1, deviceName: 'SW1', interfaceId: 55, fields: [
      { field: 'description', device: 'PC', netbox: '', group: 'iface_description' },
      { field: 'mode', device: 'access', netbox: null, group: 'iface_vlan' }, { field: 'untagged', device: 10, netbox: null, group: 'iface_vlan' }, { field: 'tagged', device: [], netbox: [], group: 'iface_vlan' }] },
    { kind: 'ip_create', name: 'Vlan10', deviceId: 1, deviceName: 'SW1', address: '10.0.0.1/24', vrf: null }
  ], [{ vid: 10, name: 'USERS' }, { vid: 30, name: 'SPARE' }]),
  ifRow('SW2', 2, [{ kind: 'update', name: 'Gi2', deviceId: 2, deviceName: 'SW2', interfaceId: 66, fields: [{ field: 'untagged', device: 20, netbox: 10, group: 'iface_vlan' }] }], [{ vid: 20, name: 'PRINTERS' }])
], { iface_description: 'ignore' }, { 7: { site, group: { id: 3, name: 'HQ VLANs', slug: 'hq-vlans' }, vids: [10] } });
const kinds = r.changes.map((c) => c.kind);
ok('phase 3 order: VLANs, interfaces, IPs', kinds.join() === 'vlan.create,vlan.create,vlan.create,iface.create,iface.update,iface.update,ip.create', kinds);
ok('VLANs missing from the existing site group only (10 exists)', r.changes.filter((c) => c.kind === 'vlan.create').map((c) => `${c.proposed.vid}:${c.proposed.name}`).join() === '20:PRINTERS,30:SPARE,99:VLAN99', r.changes.filter((c) => c.kind === 'vlan.create').map((c) => c.proposed));
ok('no group create when the site group exists', !kinds.includes('vlangroup.create'));
ok('update split by field group; ignored description dropped', r.changes.filter((c) => c.kind === 'iface.update').every((c) => c.policy === 'approve' && !('description' in c.proposed.set)) && r.ignored === 1);
ok('interface change shows the owner device', r.changes.find((c) => c.kind === 'iface.create').netboxName === 'SW1' && r.changes.find((c) => c.kind === 'iface.create').proposed.siteId === 7);
r = planChanges([ifRow('SW1', 1, [{ kind: 'create', name: 'Gi1', deviceId: 1, deviceName: 'SW1', proposed: { type: '1000base-t', mode: 'access', untagged: 5, tagged: [] } }])], {}, {});
ok('no site group yet -> group create first, then VLAN', r.changes.slice(0, 2).map((c) => c.kind).join() === 'vlangroup.create,vlan.create' && r.changes[0].proposed.slug === 'hq-vlans');
r = planChanges([ifRow('SW1', 1, [], [], { interfaces: { seen: 1, matched: 1, create: 0, update: 0, ips: 0, notSeen: 0, skipped: [{ name: 'Vlan5', reason: 'IP x on other', code: 'ip_conflict' }], items: [] } })], {}, {});
ok('IP conflict is skipped, not changed', r.changes.length === 0 && r.skipped.some((s) => s.code === 'ip_conflict'));
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
