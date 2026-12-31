// 9.5.0: link traffic (node linktraffic.test.js)
const { computeLinkTraffic, interfacesFromItems, capacityBps } = require('./linktraffic.calc');
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) pass++; else { fail++; console.log('FAIL', n, JSON.stringify(x ?? '').slice(0, 400)); } };
const it = (key, name, v, tagIf) => ({ key_: key, name, lastvalue: String(v), lastclock: '1700000000', state: '0', tags: tagIf ? [{ tag: 'interface', value: tagIf }] : [] });
const A = interfacesFromItems([
  it('net.if.in[ifHCInOctets.1]', 'Interface Gi1/0/1(): Bits received', 450e6, 'Gi1/0/1'),
  it('net.if.out[ifHCOutOctets.1]', 'Interface Gi1/0/1(): Bits sent', 120e6, 'Gi1/0/1'),
  it('net.if.speed[ifHighSpeed.1]', 'Interface Gi1/0/1(): Speed', 1e9, 'Gi1/0/1'),
  it('net.if.in[ifHCInOctets.2]', 'Interface Gi1/0/2(): Bits received', 300e6, 'Gi1/0/2'),
  it('net.if.out[ifHCOutOctets.2]', 'Interface Gi1/0/2(): Bits sent', 900e6, 'Gi1/0/2'),
  it('net.if.speed[ifHighSpeed.2]', 'Interface Gi1/0/2(): Speed', 1e9, 'Gi1/0/2'),
  it('net.if.status[ifOperStatus.3]', 'Interface Gi1/0/3(): Operational status', 2, 'Gi1/0/3'),
  it('net.if.in[ifHCInOctets.3]', 'Interface Gi1/0/3(): Bits received', 0, 'Gi1/0/3'),
  it('net.if.in.errors[ifInErrors.1]', 'Interface Gi1/0/1(): errors', 5, 'Gi1/0/1')
]);
const B = interfacesFromItems([it('net.if.in["eth0"]', 'Interface eth0: Bits received', 5e6), it('net.if.out["eth0"]', 'Interface eth0: Bits sent', 1e6)]);
ok('interfaces keyed by normalised name, errors ignored', A.has('gi1/0/1') && A.get('gi1/0/1').speedBps === 1e9 && B.has('eth0'), [...A.keys()]);
ok('capacity text', capacityBps('10G') === 1e10 && capacityBps('100M') === 1e8 && capacityBps('2.5 Gbps') === 2.5e9 && capacityBps('') === null && capacityBps('x') === null);
const ifs = new Map([['a', A], ['b', B]]);
const th = { warn: 50, crit: 80 };
const r = computeLinkTraffic([
  { id: 'l1', sourceId: 'a', targetId: 'x', sourcePort: 'GigabitEthernet1/0/1', targetPort: 'ge-0/0/5' },
  { id: 'l2', sourceId: 'x', targetId: 'a', sourcePort: 'ge-0/0/5', targetPort: 'Gi1/0/2' },
  { id: 'l3', sourceId: 'b', targetId: 'x', sourcePort: 'eth0', targetPort: '', capacity: '10M' },
  { id: 'l4', sourceId: 'a', targetId: 'x', type: 'port-channel', label: 'Po1', sourcePort: 'Gi1/0/1, Gi1/0/2', sourceMemberPorts: 'Gi1/0/1, Gi1/0/2' },
  { id: 'l5', sourceId: 'a', targetId: 'b', sourcePort: '', targetPort: '' },
  { id: 'l6', sourceId: 'a', targetId: 'b', sourcePort: 'Gi1/0/9', targetPort: '' },
  { id: 'l7', sourceId: 'a', targetId: 'x', sourcePort: 'Gi1/0/3' }
], ifs, th);
ok('from the source end: out = A to B', r.l1 && r.l1.aToB === 120e6 && r.l1.bToA === 450e6 && r.l1.util === 45 && r.l1.level === 'ok' && r.l1.from === 'source', r.l1);
ok('from the target end when the source has none: in/out swapped', r.l2 && r.l2.aToB === 300e6 && r.l2.bToA === 900e6 && r.l2.util === 90 && r.l2.level === 'critical' && r.l2.from === 'target', r.l2);
ok('no Zabbix speed: link capacity is used', r.l3 && r.l3.speedBps === 1e7 && r.l3.util === 50 && r.l3.level === 'warning', r.l3);
ok('Port-Channel sums its members', r.l4 && r.l4.aToB === 1020e6 && r.l4.bToA === 750e6 && r.l4.speedBps === 2e9 && r.l4.util === 51 && r.l4.members.length === 2, r.l4);
ok('links without ports, or ports not in Zabbix: left out', !r.l5 && !r.l6);
ok('a port that is down shows as down', r.l7 && r.l7.level === 'down', r.l7);
const lagIfs = new Map([['a', interfacesFromItems([it('net.if.in[x.9]', 'Interface Po1(): in', 7e8, 'Po1'), it('net.if.out[x.9]', 'Interface Po1(): out', 2e8, 'Po1'), it('net.if.speed[x.9]', 'Interface Po1(): speed', 2e9, 'Po1')])]]);
const r2 = computeLinkTraffic([{ id: 'p', sourceId: 'a', targetId: 'x', type: 'port-channel', label: 'Port-channel1', sourceMemberPorts: 'Gi1/0/1' }], lagIfs, th);
ok('Port-Channel uses its LAG interface when Zabbix has it', r2.p && r2.p.aToB === 2e8 && r2.p.bToA === 7e8 && r2.p.speedBps === 2e9 && r2.p.util === 35, r2.p);
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
