// 8.3.0: an IP that NetBox has on another device becomes "Reassign IP" (needs approval), except
// when the other device also reports it (real duplicate), when it is a shared role or not on an interface.
const { compareInterfaces } = require('./interfaces.compare');
const { planChanges, normalizePolicies, KINDS, NEVER_AUTO } = require('./changeset.plan');
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  PASS ${n}`); } else { fail++; console.log(`  FAIL ${n} ${JSON.stringify(x).slice(0, 600)}`); } };
const nbIf = (id, name) => ({ id, name, type: { value: 'virtual' }, enabled: true, mtu: null, description: '', lag: null, mode: null, untagged_vlan: null, tagged_vlans: [] });
const master = { id: 1, name: 'SW-NEW', serial: 'A', site: { id: 7, slug: 'hq' } };
const facts = (ipv4) => ({ device: { platform: 'ios', members: [] }, interfaces: [{ name: 'Vlan10', kind: 'virtual', admin_enabled: true, ipv4, allowed_vlans: [] }], vlans: [] });
const on = (id, addr, dev, ifId, ifName, extra = {}) => ({ id, address: addr, assigned_object_type: 'dcim.interface', assigned_object_id: ifId, assigned_object: { id: ifId, name: ifName, device: { id: dev.id, name: dev.name } }, ...extra });
const OLD = { id: 50, name: 'SW-OLD' };
const ipsByHost = new Map([
  ['10.1.1.1', [on(901, '10.1.1.1/24', OLD, 500, 'Vlan10')]],
  ['10.1.1.2', [on(902, '10.1.1.2/24', OLD, 501, 'Vlan20')]],
  ['10.1.1.3', [on(903, '10.1.1.3/24', OLD, 502, 'Vlan30', { role: { value: 'hsrp' } })]],
  ['10.1.1.4', [{ id: 904, address: '10.1.1.4/24', assigned_object_type: 'virtualization.vminterface', assigned_object_id: 77, assigned_object: { id: 77, name: 'eth0', virtual_machine: { id: 3, name: 'VM1' } } }]]
]);
const r = compareInterfaces({
  facts: facts(['10.1.1.1/24', '10.1.1.2/24', '10.1.1.3/24', '10.1.1.4/24']),
  nb: master, owners: [master], ifacesByDevice: new Map([[1, [nbIf(12, 'Vlan10')]]]), ipsByHost,
  readHosts: new Map([[50, new Set(['10.1.1.2'])]])
});
const re = r.items.filter((i) => i.kind === 'ip_reassign');
ok('IP on another device -> ip_reassign', re.length === 1 && re[0].ipId === 901 && re[0].from.deviceId === 50 && re[0].from.interfaceId === 500 && re[0].from.interfaceName === 'Vlan10', r.items);
ok('old device was read in this run -> fromRead true', re[0]?.fromRead === true);
ok('both devices report it -> ip_duplicate, no change', r.skipped.some((s) => s.code === 'ip_duplicate' && /10\.1\.1\.2/.test(s.reason)) && !r.items.some((i) => i.ipId === 902));
ok('shared role (hsrp) -> left alone', r.skipped.some((s) => s.code === 'ip_conflict' && /hsrp/.test(s.reason)));
ok('VM interface -> by hand', r.skipped.some((s) => s.code === 'ip_conflict' && /vminterface/.test(s.reason)));
ok('counted apart from other IP changes', r.reassign === 1 && r.ips === 0, { reassign: r.reassign, ips: r.ips });

// old device not read at all
const r2 = compareInterfaces({ facts: facts(['10.1.1.2/24']), nb: master, owners: [master], ifacesByDevice: new Map([[1, [nbIf(12, 'Vlan10')]]]), ipsByHost });
ok('old device not read -> reassign with fromRead false', r2.items[0]?.kind === 'ip_reassign' && r2.items[0].fromRead === false, r2.items);

// planner
const row = { targetId: 't1', name: 'SW-NEW', status: 'drift', issues: [], netbox: { id: 1, name: 'SW-NEW', site: { id: 7, slug: 'hq' } }, device: {}, vlans: [], interfaces: r };
const plan = planChanges([row], {}, {});
const ch = plan.changes.find((c) => c.kind === 'ip.reassign');
ok('planner: ip.reassign change with from + needs approval', ch && ch.policy === 'approve' && ch.proposed.from.deviceName === 'SW-OLD' && /SW-OLD/.test(ch.current), plan.changes);
ok('planner: duplicate goes to skipped', plan.skipped.some((s) => s.code === 'ip_duplicate'));
ok('policy can never be automatic', normalizePolicies({ ip_reassign: 'auto' }).ip_reassign === 'approve' && NEVER_AUTO.has('ip_reassign'));
ok('ignore policy drops it', !planChanges([row], { ip_reassign: 'ignore' }, {}).changes.some((c) => c.kind === 'ip.reassign'));
ok('kind order after the other IP changes, before cables', KINDS['ip.reassign'].order > KINDS['ip.update'].order && KINDS['ip.reassign'].order < KINDS['cable.replace'].order);
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
