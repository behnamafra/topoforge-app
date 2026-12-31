// @title 8.3.0: Reassign IP from another device (needs approval, clears primary IP of the old device, stale-safe)
// @needs collector
// 8.3.0: Reassign IP from another device (needs approval, clears primary IP of the old device, stale-safe)
const { spawn } = require('child_process');
const BASE = 'http://127.0.0.1:3998', NB = 'http://127.0.0.1:8099';
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  PASS ${n}`); } else { fail++; console.log(`  FAIL ${n} ${JSON.stringify(x).slice(0, 900)}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, { method = 'GET', token, body } = {}) {
  const r = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let data = {}; try { data = await r.json(); } catch (_) {}
  return { status: r.status, data };
}
const nb = (p) => fetch(NB + p).then((r) => r.json());
(async () => {
  let col;
  try {
    const token = (await api('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } })).data.token;
    await api('/api/netbox/config', { method: 'POST', token, body: { url: NB, token: 'nb-test-token', autoSyncEnabled: false } });
    await api('/api/sites', { method: 'POST', token, body: { id: 'site-hq', name: 'HQ', createdAt: Date.now() } });
    const ssh = (await api('/api/discovery/credentials', { method: 'POST', token, body: { kind: 'ssh', name: 'lab-ssh', username: 'netops', params: { port: 2222 }, secret: { password: 'lab-pass' } } })).data.id;
    for (const [name, ip, driver, id] of [['DIST-B1-01', '127.0.0.11', 'ios', 101], ['ACC-FL2-01', '127.0.0.12', 'ios', 201], ['SRX-EDGE-01', '127.0.0.14', 'junos', 401]]) {
      await api('/api/discovery/targets', { method: 'POST', token, body: { name, mgmtIp: ip, driver, siteId: 'site-hq', credentialId: ssh, netboxDeviceId: id } });
    }
    // NetBox: SRX address on the old spare (also its primary IP); ACC address on DIST (which is read and does not have it)
    const spareIp = await nb('/__addip?dev=402&if=irb.0&addr=10.100.0.1/24');
    await nb(`/__primary?dev=402&ip=${spareIp.id}`);
    const distIp = await nb('/__addip?dev=101&if=Vlan77&addr=10.20.2.11/24');
    const pol = await api('/api/discovery/policies', { method: 'PUT', token, body: { policies: { ip_reassign: 'auto' } } });
    ok('policy ip_reassign cannot be automatic', pol.status === 400 && /takes IP addresses away/.test(pol.data.error), pol);
    await api('/api/discovery/policies', { method: 'PUT', token, body: { writeEnabled: true } });
    col = spawn(process.env.TF_PY, ['-m', 'topoforge_collector', '--backend', BASE, '--workers', '4', '--poll', '0.5'], { cwd: process.env.TF_ROOT + '/collector', env: { ...process.env, TOPOFORGE_CONFIG_DIR: process.env.TF_CFG }, stdio: 'ignore' });
    let run = (await api('/api/discovery/runs', { method: 'POST', token, body: { scope: 'site', siteId: 'site-hq' } })).data;
    for (let i = 0; i < 200; i++) { run = (await api(`/api/discovery/runs/${run.id}`, { token })).data; if (run.status !== 'running') break; await sleep(600); }
    ok('run done', run.status === 'done', run);
    const rep = (await api(`/api/discovery/runs/${run.id}/report`, { token })).data;
    const srxRow = rep.rows.find((r) => r.name === 'SRX-EDGE-01');
    ok('report: SRX has an ip_reassign issue naming SRX-OLD-SPARE', srxRow.issues.some((i) => i.code === 'ip_reassign' && /SRX-OLD-SPARE/.test(i.netbox)), srxRow.issues);
    const cs = (await api('/api/discovery/changesets', { method: 'POST', token, body: { runId: run.id } })).data;
    const re = cs.changes.filter((c) => c.kind === 'ip.reassign');
    const fromSpare = re.find((c) => c.proposed.address === '10.100.0.1/24');
    const fromDist = re.find((c) => c.proposed.address === '10.20.2.11/24');
    ok('reassign changes (SRX, ACC), all need approval', fromSpare && fromDist && re.every((c) => c.status === 'pending' && c.policy === 'approve'), re.map((c) => [c.proposed.address, c.status, c.policy]));
    ok('from = old device + interface; fromRead tells read/not read', fromSpare?.proposed.from.deviceName === 'SRX-OLD-SPARE' && fromSpare.proposed.fromRead === false && fromDist?.proposed.from.interfaceName === 'Vlan77' && fromDist.proposed.fromRead === true, re.map((c) => c.proposed));
    ok('no ip_conflict skip left for these', !cs.skipped.some((s) => s.code === 'ip_conflict' && /10\.100\.0\.1|10\.20\.2\.11/.test(s.message)), cs.skipped);
    // someone moves the DIST one meanwhile -> stale
    await nb(`/__moveip?ip=${distIp.id}&dev=402&if=Vlan88`);
    const pend = cs.changes.filter((c) => c.status === 'pending');
    await api(`/api/discovery/changesets/${cs.id}/decide`, { method: 'POST', token, body: { ids: pend.map((c) => c.id), decision: 'approve' } });
    const ap = (await api(`/api/discovery/changesets/${cs.id}/apply`, { method: 'POST', token })).data;
    const after = (await api(`/api/discovery/changesets/${cs.id}`, { token })).data.changes;
    const a1 = after.find((c) => c.id === fromSpare.id), a2 = after.find((c) => c.id === fromDist.id);
    console.log('    ', a1.status, a1.result, '|', a2.status, a2.result);
    ok('reassign applied; primary IP of the old device cleared first', a1.status === 'applied' && /cleared primary IPv4 of SRX-OLD-SPARE/.test(a1.result), a1);
    ok('moved meanwhile -> stale, nothing written', a2.status === 'stale' && /SRX-OLD-SPARE/.test(a2.result), a2);
    const st = await nb('/__state');
    const ipNow = st.ips.find((a) => a.id === spareIp.id);
    ok('NetBox: address now on SRX-EDGE-01', ipNow.assigned_object?.device?.name === 'SRX-EDGE-01', ipNow);
    ok('NetBox: SRX-OLD-SPARE has no primary IPv4', st.devices.find((d) => d.id === 402).primary_ip4 === null);
    ok('apply not stopped', !ap.stoppedBy, ap.stoppedBy);
    // apply job: never auto-approves a reassign on later sets
    const { KINDS, NEVER_AUTO } = require(process.env.TF_ROOT + '/backend/modules/discovery/changeset.plan.js');
    ok('apply job treats reassign as needing a person', NEVER_AUTO.has(KINDS['ip.reassign'].policy));
  } catch (e) { fail++; console.log('ERROR', e); }
  if (col) col.kill('SIGTERM');
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
