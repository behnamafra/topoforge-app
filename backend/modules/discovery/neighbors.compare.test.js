/* Phase 4 unit tests: node backend/modules/discovery/neighbors.compare.test.js */
const { compareNeighbors } = require('./neighbors.compare');
const { planChanges, normalizePolicies } = require('./changeset.plan');

let pass = 0;
let fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, JSON.stringify(x)); } };

const D = (id, name, extra = {}) => ({ id, name, serial: '', ...extra });
const I = (id, devId, name, extra = {}) => ({ id, name, device: { id: devId }, type: { value: '1000base-t' }, cable: null, link_peers: [], ...extra });
const cable = (id, peer, type = 'dcim.interface', endpoints = null) => ({
  cable: { id }, link_peers_type: type, link_peers: [peer],
  connected_endpoints_type: endpoints ? 'dcim.interface' : type === 'dcim.interface' ? 'dcim.interface' : null,
  connected_endpoints: endpoints || (type === 'dcim.interface' ? [peer] : [])
});

const dist = D(101, 'DIST-B1-01', { virtual_chassis: { id: 10 } });
const dist2 = D(102, 'DIST-B1-01-2', { virtual_chassis: { id: 10 } });
const core = D(301, 'N9K-CORE-01', { serial: 'FDO22150ABC' });
const fw = D(501, 'FW-DC-01');
const acc = D(201, 'ACC-FL2-01');
const spare = D(402, 'SRX-OLD-SPARE');
const twinA = D(601, 'TWIN'); const twinB = D(602, 'twin.corp');
const ifaces = new Map([
  [101, [I(1, 101, 'GigabitEthernet1/0/49'), I(2, 101, 'GigabitEthernet1/0/1', cable(900, { id: 60, name: 'ge-0/0/5', device: { name: 'SRX-OLD-SPARE' } })),
    I(3, 101, 'GigabitEthernet1/0/2'), I(4, 101, 'Port-channel1', { type: { value: 'lag' } }), I(5, 101, 'GigabitEthernet1/0/10', cable(910, { id: 70, name: '1', device: { name: 'PP-01' } }, 'dcim.frontport', [{ id: 31, name: 'Ethernet1/10' }])),
    I(6, 101, 'GigabitEthernet1/0/11', cable(911, { id: 71, name: '2', device: { name: 'PP-01' } }, 'dcim.frontport', [{ id: 99, name: 'x' }])),
    I(7, 101, 'GigabitEthernet1/0/12'), I(8, 101, 'GigabitEthernet1/0/3'), I(9, 101, 'GigabitEthernet1/0/4'), I(10, 101, 'GigabitEthernet1/0/5'),
    I(11, 101, 'GigabitEthernet1/0/6'), I(12, 101, 'GigabitEthernet1/0/7'), I(13, 101, 'GigabitEthernet1/0/8')]],
  [102, [I(20, 102, 'GigabitEthernet2/0/49')]],
  [301, [I(30, 301, 'Ethernet1/1'), I(31, 301, 'Ethernet1/10'), I(32, 301, 'Ethernet1/11'), I(33, 301, 'Ethernet1/12', cable(920, { id: 80, name: 'Gi0/2', device: { name: 'ACC-FL2-01' } }))]],
  [501, [I(50, 501, 'port1')]],
  [201, [I(40, 201, 'GigabitEthernet0/24', cable(930, { id: 20, name: 'GigabitEthernet2/0/49', device: { name: 'DIST-B1-01-2' } })), I(80, 201, 'GigabitEthernet0/2', cable(920, { id: 33, name: 'Ethernet1/12', device: { name: 'N9K-CORE-01' } }))]],
  [402, [I(60, 402, 'ge-0/0/5', cable(900, { id: 2, name: 'GigabitEthernet1/0/1', device: { name: 'DIST-B1-01' } }))]]
]);
// Gi2/0/49 <-> ACC Gi0/24 already cabled (930)
ifaces.get(102)[0] = I(20, 102, 'GigabitEthernet2/0/49', cable(930, { id: 40, name: 'GigabitEthernet0/24', device: { name: 'ACC-FL2-01' } }));

const remote = {
  byName: new Map([['dist-b1-01', [dist]], ['n9k-core-01', [core]], ['fw-dc-01', [fw]], ['acc-fl2-01', [acc]], ['twin', [twinA, twinB]]]),
  bySerial: new Map([['FDO22150ABC', [core]]]),
  byIp: new Map([['10.0.0.1', fw]]),
  vcMembers: new Map([[10, [dist, dist2]]])
};
const N = (local_if, remote_name, remote_if, extra = {}) => ({ protocol: 'cdp', local_if, remote_name, remote_if, ...extra });
const facts = {
  device: { platform: 'ios' },
  neighbors: [
    N('GigabitEthernet1/0/49', 'N9K-CORE-01', 'Ethernet1/1'),
    { ...N('GigabitEthernet1/0/49', 'N9K-CORE-01', 'Ethernet1/1'), protocol: 'lldp' }, // same link twice
    N('GigabitEthernet2/0/49', 'ACC-FL2-01', 'GigabitEthernet0/24'), // already cabled, member port
    N('GigabitEthernet1/0/1', 'FW-DC-01', 'port1'), // has direct cable to spare -> replace
    N('GigabitEthernet1/0/10', 'N9K-CORE-01', 'Ethernet1/10'), // through patch panel, right end -> match
    N('GigabitEthernet1/0/11', 'N9K-CORE-01', 'Ethernet1/11'), // patch panel to elsewhere -> conflict
    N('GigabitEthernet1/0/12', 'N9K-CORE-01', 'Ethernet1/12'), // remote has direct cable to ACC -> replace (remote side)
    N('GigabitEthernet1/0/2', 'AP-LOBBY-01', 'GigabitEthernet0', { remote_mgmt_ip: '10.10.20.31' }),
    N('GigabitEthernet1/0/3', 'N9K-CORE-02', 'Ethernet1/9', { remote_serial: 'FDO22150ABC' }), // name unknown, serial known
    N('GigabitEthernet1/0/4', 'fw-unknown-name', 'port1', { remote_mgmt_ip: '10.0.0.1' }), // IP fallback
    N('GigabitEthernet1/0/5', 'N9K-CORE-01', 'Ethernet9/9'),
    N('GigabitEthernet1/0/6', 'TWIN', 'Gi0/1'),
    N('GigabitEthernet1/0/7', 'ESX-01', 'vmnic0'), N('GigabitEthernet1/0/7', 'ESX-02', 'vmnic0'), // shared segment
    N('Port-channel1', 'N9K-CORE-01', 'port-channel10'),
    N('GigabitEthernet3/0/1', 'N9K-CORE-01', 'Ethernet1/1')
  ]
};
const r = compareNeighbors({ facts, owners: [dist, dist2], ifacesByDevice: ifaces, remote });
const byLocal = (name, kind) => r.items.find((i) => i.a.ifaceName === name && (!kind || i.kind === kind));
console.log('compareNeighbors');
ok('create when both ports are free (one item for CDP + LLDP)', byLocal('GigabitEthernet1/0/49', 'create') && r.items.filter((i) => i.a.ifaceName === 'GigabitEthernet1/0/49').length === 1);
ok('existing direct cable on a stack member port = match', !byLocal('GigabitEthernet2/0/49'));
const rep = byLocal('GigabitEthernet1/0/1', 'replace');
ok('direct cable to another device -> replace with old cable described', rep && rep.oldCables[0].id === 900 && rep.oldCables[0].to === 'SRX-OLD-SPARE:ge-0/0/5', rep);
ok('patch panel leading to the right port = match', !byLocal('GigabitEthernet1/0/10'));
const pc = byLocal('GigabitEthernet1/0/11');
ok('patch panel to another port = conflict, never replace', pc?.kind === 'conflict' && /Patch cabling is never changed/.test(pc.reason), pc);
const rr = byLocal('GigabitEthernet1/0/12');
ok('remote side cabled elsewhere -> replace that cable', rr?.kind === 'replace' && rr.oldCables.map((c) => c.id).join() === '920', rr);
ok('serial fallback when name is unknown', r.unresolved.some((u) => u.remote === 'N9K-CORE-02' && u.code === 'remote_port_unknown'));
ok('management IP fallback finds FW-DC-01', r.items.some((i) => i.a.ifaceName === 'GigabitEthernet1/0/4' && i.b.deviceName === 'FW-DC-01'));
ok('two neighbours on one port = shared segment, reported once, nothing proposed', r.unresolved.filter((u) => u.code === 'multiple_neighbors').length === 1 && !r.items.some((i) => i.a.ifaceName === 'GigabitEthernet1/0/7'));
ok('device not in NetBox reported, nothing proposed', r.unresolved.some((u) => u.code === 'remote_unknown' && u.remote === 'AP-LOBBY-01' && u.mgmtIp === '10.10.20.31'));
ok('unknown remote port reported', r.unresolved.some((u) => u.code === 'remote_port_unknown' && /Ethernet9\/9/.test(u.reason)));
ok('two NetBox devices with the same short name = ambiguous', r.unresolved.some((u) => u.code === 'remote_ambiguous'));
ok('LAG ports are skipped (members carry the cables)', !r.items.some((i) => i.a.ifaceName === 'Port-channel1') && !r.unresolved.some((u) => u.local === 'Port-channel1'));
ok('local port not in NetBox yet', r.unresolved.some((u) => u.code === 'local_unknown' && u.local === 'GigabitEthernet3/0/1'));
ok('counts', r.create === 2 && r.replace === 2 && r.conflict === 1 && r.matched === 2 && r.unknown === 1, { c: r.create, rp: r.replace, cf: r.conflict, m: r.matched, u: r.unknown });

console.log('planner');
const row = (name, id, items) => ({ targetId: `t-${id}`, name, status: 'drift', issues: [], device: {}, netbox: { id, name }, neighbors: { items } });
const other = compareNeighbors({
  facts: { device: { platform: 'nxos' }, neighbors: [N('Ethernet1/1', 'DIST-B1-01', 'GigabitEthernet1/0/49')] },
  owners: [core], ifacesByDevice: ifaces, remote
});
ok('the other end proposes the same link', other.items[0]?.key === byLocal('GigabitEthernet1/0/49').key);
const plan = planChanges([row('DIST-B1-01', 101, r.items), row('N9K-CORE-01', 301, other.items)], {});
const kinds = plan.changes.map((c) => c.kind);
ok('one change per physical link', kinds.filter((k) => k === 'cable.create').length === 2 && kinds.filter((k) => k === 'cable.replace').length === 2, kinds);
ok('replacements before creations', kinds.indexOf('cable.replace') < kinds.indexOf('cable.create'));
const pr = plan.changes.find((c) => c.kind === 'cable.replace' && c.proposed.a.ifaceName === 'GigabitEthernet1/0/1');
ok('replace carries the cable ids to delete and the old cables as "current"', pr.proposed.deleteCableIds.join() === '900' && pr.current[0].id === 900 && pr.policy === 'approve');
ok('conflict goes to skipped', plan.skipped.some((s) => s.code === 'cable_conflict'));
ok('cable_replace can never be auto', normalizePolicies({ cable_replace: 'auto' }).cable_replace === 'approve' && normalizePolicies({ cable_create: 'auto' }).cable_create === 'auto');
const ign = planChanges([row('DIST-B1-01', 101, r.items)], { cable_replace: 'ignore' });
ok('ignore policy drops replacements', !ign.changes.some((c) => c.kind === 'cable.replace') && ign.ignored === 2);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
