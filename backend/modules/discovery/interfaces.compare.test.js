// Unit tests of the Phase 3 interface comparison. Run: node backend/modules/discovery/interfaces.compare.test.js
const { compareInterfaces, nbType } = require('./interfaces.compare');
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, JSON.stringify(x)); } };
const vc = { id: 10, name: 'ST' };
const master = { id: 1, name: 'ST', serial: 'A', virtual_chassis: vc, vc_position: 1, site: { id: 7 } };
const member2 = { id: 2, name: 'ST-2', serial: 'B', virtual_chassis: vc, vc_position: 2 };
const nbIf = (id, name, extra = {}) => ({ id, name, description: '', enabled: true, mtu: null, lag: null, mode: null, untagged_vlan: null, tagged_vlans: [], ...extra });
const f = (name, extra = {}) => ({ name, kind: 'physical', admin_enabled: true, ipv4: [], allowed_vlans: [], ...extra });
const facts = (interfaces, extra = {}) => ({ device: { platform: 'ios', members: [{ position: 1, serial: 'A' }, { position: 2, serial: 'B' }, { position: 3, serial: 'C' }], ...extra }, interfaces });

let r = compareInterfaces({
  facts: facts([
    f('GigabitEthernet1/0/1', { description: 'PC', mode: 'access', access_vlan: 10 }),
    f('GigabitEthernet2/0/49', { lag: 'Port-channel1', mode: 'tagged', native_vlan: 99, allowed_vlans: [20, 10] }),
    f('GigabitEthernet3/0/1'),
    { name: 'Port-channel1', kind: 'lag', admin_enabled: true, ipv4: [], allowed_vlans: [] },
    { name: 'Vlan10', kind: 'virtual', admin_enabled: true, ipv4: ['10.0.0.1/24', '127.0.0.1/8'], allowed_vlans: [] }
  ]),
  nb: master,
  owners: [master, member2],
  ifacesByDevice: new Map([[1, [nbIf(11, 'GigabitEthernet1/0/1', { mode: { value: 'access' }, untagged_vlan: { vid: 10 } }), nbIf(12, 'Vlan10'), nbIf(13, 'GigabitEthernet1/0/2')]], [2, []]]),
  ipsByHost: new Map()
});
const by = Object.fromEntries(r.items.map((i) => [`${i.kind}:${i.name}`, i]));
ok('LAG created first', r.items[0].name === 'Port-channel1' && r.items[0].kind === 'create' && r.items[0].proposed.type === 'lag', r.items[0]);
ok('description difference -> update with group', by['update:GigabitEthernet1/0/1']?.fields.map((x) => `${x.field}/${x.group}`).join() === 'description/iface_description');
ok('stack member 2 interface goes to member device ST-2', by['create:GigabitEthernet2/0/49']?.deviceId === 2 && by['create:GigabitEthernet2/0/49'].proposed.tagged.join() === '10,20' && by['create:GigabitEthernet2/0/49'].proposed.untagged === 99);
ok('member 3 not in NetBox -> skipped, not put on master', r.skipped.some((s) => s.name === 'GigabitEthernet3/0/1' && /member 3/.test(s.reason)) && !by['create:GigabitEthernet3/0/1']);
ok('IP create on existing SVI, loopback 127 ignored', by['ip_create:Vlan10']?.address === '10.0.0.1/24' && r.ips === 1);
ok('not seen counted (Gi1/0/2), nothing deleted', r.notSeen === 1);
ok('matched Vlan10 itself', r.matched === 1);

// IP cases
const ipsByHost = new Map([
  ['10.0.0.1', [{ id: 90, address: '10.0.0.1/16', assigned_object_type: 'dcim.interface', assigned_object_id: 12, assigned_object: { name: 'Vlan10', device: { id: 1, name: 'ST' } } }]],
  ['10.9.9.9', [{ id: 91, address: '10.9.9.9/24', assigned_object_type: 'dcim.interface', assigned_object_id: 777, assigned_object: { name: 'Gi0/1', device: { id: 99, name: 'OTHER' } } }]],
  ['10.8.8.8', [{ id: 92, address: '10.8.8.8/24', assigned_object_id: null }]]
]);
r = compareInterfaces({
  facts: facts([{ name: 'Vlan10', kind: 'virtual', admin_enabled: true, ipv4: ['10.0.0.1/24', '10.9.9.9/24', '10.8.8.8/24'], allowed_vlans: [] }]),
  nb: master, owners: [master], ifacesByDevice: new Map([[1, [nbIf(12, 'Vlan10')]]]), ipsByHost
});
const k = r.items.map((i) => i.kind).join();
ok('mask change -> ip_update; other device -> ip_reassign (8.3.0); unassigned -> ip_assign', k === 'ip_update,ip_reassign,ip_assign', r.items);
ok('IP on another device -> reassign from OTHER, not a skip', r.items.some((i) => i.kind === 'ip_reassign' && i.from.deviceName === 'OTHER') && !r.skipped.some((s) => s.code === 'ip_conflict'));

// FEX ownership (NX-OS)
const n9k = { id: 5, name: 'N9K', serial: 'X', site: { id: 7 } };
const fex101 = { id: 6, name: 'N9K-FEX101', serial: 'S101' };
r = compareInterfaces({
  facts: { device: { platform: 'nxos', members: [{ position: 101, serial: 'S101', role: 'fex' }, { position: 102, serial: 'S102', role: 'fex' }] },
    interfaces: [f('Ethernet101/1/1'), f('Ethernet102/1/1'), f('Ethernet1/1')] },
  nb: n9k, owners: [n9k, fex101], ifacesByDevice: new Map(), ipsByHost: new Map()
});
ok('FEX 101 port -> FEX device, FEX 102 missing -> skipped', r.items.find((i) => i.name === 'Ethernet101/1/1')?.deviceId === 6 && r.skipped.some((s) => /FEX 102/.test(s.reason)) && r.items.find((i) => i.name === 'Ethernet1/1')?.deviceId === 5);
ok('MTU 1500 vs empty NetBox is not a difference', compareInterfaces({ facts: facts([f('Gi9', { mtu: 1500 })]), nb: { ...master, virtual_chassis: null }, owners: [master], ifacesByDevice: new Map([[1, [nbIf(1, 'Gi9')]]]), ipsByHost: new Map() }).matched === 1);
ok('nbType by name/speed', nbType({ name: 'TenGigabitEthernet1/1/1', kind: 'physical' }) === '10gbase-x-sfpp' && nbType({ name: 'port1', kind: 'physical', speed_mbps: 1000 }) === '1000base-t' && nbType({ name: 'x', kind: 'lag' }) === 'lag');
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
