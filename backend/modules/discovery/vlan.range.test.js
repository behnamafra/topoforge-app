// 8.0.1: VLAN IDs outside 1-4094 never reach a change set (node vlan.range.test.js)
const { devView, validVid } = require('./interfaces.compare');
const { planChanges } = require('./changeset.plan');
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) pass++; else { fail++; console.log('FAIL', n, JSON.stringify(x ?? '').slice(0, 300)); } };

ok('validVid', validVid(1) && validVid(4094) && validVid('20') && !validVid(0) && !validVid(4095) && !validVid('x') && !validVid(null));
let v = devView({ name: 'Ethernet1/1', mode: 'tagged', native_vlan: 0, allowed_vlans: [0, 10, 20, 4095] });
ok('trunk: native 0 dropped, allowed filtered', v.untagged === null && JSON.stringify(v.tagged) === '[10,20]', v);
v = devView({ name: 'Ethernet1/2', mode: 'access', access_vlan: 0 });
ok('access 0 -> no untagged VLAN', v.untagged === null, v);
v = devView({ name: 'Ethernet1/3', mode: 'access', access_vlan: 30 });
ok('access 30 kept', v.untagged === 30, v);

// planner: vlans list with 0 and an interface needing 0 -> no VLAN 0 change
const site = { id: 7, name: 'HQ', slug: 'hq' };
const row = {
  targetId: 't1', name: 'N5K', status: 'drift', netboxDeviceId: 1, issues: [],
  netbox: { id: 1, name: 'N5K', siteRef: site },
  vlans: [{ vid: 0, name: 'VLAN0000' }, { vid: 10, name: 'VLAN0010' }],
  interfaces: { items: [{ kind: 'create', name: 'Ethernet1/1', deviceId: 1, deviceName: 'N5K', proposed: { untagged: 0, tagged: [0, 10] } }], skipped: [] }
};
const p = planChanges([row], {});
const vl = p.changes.filter((c) => c.kind === 'vlan.create').map((c) => c.proposed.vid);
ok('only VLAN 10 is created', JSON.stringify(vl) === '[10]', p.changes.map((c) => [c.kind, c.proposed?.vid]));

// report: the dropped IDs are named once, as info (status unchanged)
const { compareDevice } = require('./inventory.compare');
const nb = { id: 1, name: 'N5K', serial: 'FOC1', device_type: { model: 'N5K-C5672UP', part_number: 'N5K-C5672UP' }, site: site, custom_fields: {} };
const r = compareDevice({ target: { id: 't1', name: 'N5K', mgmtIp: '10.0.0.1', netboxDeviceId: 1 }, job: { status: 'done' },
  facts: { kind: 'facts', device: { hostname: 'N5K', serial: 'FOC1', model: 'N5K-C5672UP', members: [] }, vlans: [{ vid: 0 }, { vid: 10 }], interfaces: [{ name: 'Ethernet1/1', mode: 'tagged', native_vlan: 0, allowed_vlans: [4095] }] },
  nb, index: { devices: new Map([[1, nb]]), bySerial: new Map([['FOC1', [nb]]]), vcMembers: new Map() } });
const iss = r.issues.find((i) => i.code === 'vlan_out_of_range');
ok('report names VLAN 0 and 4095 as info', iss && iss.severity === 'info' && /0, 4095|4095, 0/.test(iss.device), r.issues);
ok('row.vlans keeps only 10', JSON.stringify(r.vlans.map((x) => x.vid)) === '[10]', r.vlans);

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
