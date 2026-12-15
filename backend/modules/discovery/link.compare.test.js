// Unlinked targets: link suggestion by serial, then name, then management IP (node link.compare.test.js)
const { compareDevice } = require('./inventory.compare');
const { planChanges } = require('./changeset.plan');
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) pass++; else { fail++; console.log('FAIL', n, JSON.stringify(x || '').slice(0, 400)); } };
const target = (extra = {}) => ({ id: 't1', name: 'acc-fl2-01', mgmtIp: '10.0.0.12', netboxDeviceId: null, ...extra });
const facts = (dev) => ({ kind: 'facts', device: { hostname: 'ACC-FL2-01.corp.local', serial: 'FOC1', members: [], ...dev } });
const idx = (o = {}) => ({ devices: new Map(), bySerial: new Map(), vcMembers: new Map(), byName: new Map(), byIp: new Map(), ...o });
const run = (t, f, index) => compareDevice({ target: t, job: { status: 'done' }, facts: f, nb: null, index });
const D = (id, name, serial = '') => ({ id, name, serial });

let r = run(target(), facts(), idx({ bySerial: new Map([['FOC1', [D(5, 'ACC-FL2-01', 'FOC1')]]]) }));
ok('serial match', r.status === 'unlinked' && r.suggestedLink?.by === 'serial' && r.suggestedLink.id === 5, r.suggestedLink);

r = run(target(), facts(), idx({ byName: new Map([['acc-fl2-01', [D(7, 'ACC-FL2-01')]]]) }));
ok('name match (short hostname, case-insensitive)', r.suggestedLink?.by === 'name' && r.suggestedLink.id === 7, r.suggestedLink);
ok('name match message', /same name/.test(r.issues[0].message) && /NetBox has no serial/.test(r.issues[0].message), r.issues[0].message);

r = run(target({ name: 'x' }), facts({ hostname: 'y' }), idx({ byIp: new Map([['10.0.0.12', [D(9, 'EDGE-1')]]]) }));
ok('IP match', r.suggestedLink?.by === 'ip' && r.suggestedLink.id === 9, r.suggestedLink);

r = run(target(), facts(), idx({ byName: new Map([['acc-fl2-01', [D(7, 'ACC-FL2-01'), D(8, 'acc-fl2-01')]]]) }));
ok('two devices with the name -> no suggestion', !r.suggestedLink && /Several/.test(r.issues[0].message), r.issues[0].message);

r = run(target(), facts(), idx({ bySerial: new Map([['FOC1', [D(5, 'A', 'FOC1'), D(6, 'B', 'FOC1')]]]), byName: new Map([['acc-fl2-01', [D(7, 'ACC-FL2-01')]]]) }));
ok('serial ambiguous wins over name -> no suggestion', !r.suggestedLink && /2 NetBox devices have serial/.test(r.issues[0].message), r.issues[0].message);

r = run(target(), facts(), idx());
ok('nothing matches -> tells where to link by hand', !r.suggestedLink && /Targets > Edit > NetBox device/.test(r.issues[0].message), r.issues[0].message);

// planner: name / IP links never automatic, serial follows the policy
const rowName = run(target(), facts(), idx({ byName: new Map([['acc-fl2-01', [D(7, 'ACC-FL2-01')]]]) }));
const rowSerial = { ...run(target({ id: 't2', name: 'b' }), facts({ hostname: 'b', serial: 'S2' }), idx({ bySerial: new Map([['S2', [D(11, 'B', 'S2')]]]) })) };
let p = planChanges([rowName, rowSerial], { link: 'auto' });
const byT = (id) => p.changes.find((c) => c.targetId === id);
ok('name link stays approve even with policy auto', byT('t1')?.policy === 'approve' && byT('t1').proposed.by === 'name', p.changes);
ok('serial link follows policy auto', byT('t2')?.policy === 'auto', p.changes);
p = planChanges([run(target(), facts(), idx())], {});
ok('no match -> skipped with help text', p.skipped[0]?.code === 'unlinked' && /Targets > Edit/.test(p.skipped[0].message), p.skipped);

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
