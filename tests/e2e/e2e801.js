// @title 8.0.1: VLAN name clash renamed; NetBox 500 on one change does not stop the apply; 502 still stops.
// @needs collector
// 8.0.1: VLAN name clash renamed; NetBox 500 on one change does not stop the apply; 502 still stops.
const fs = require('fs'); const { spawn } = require('child_process');
const BASE = 'http://127.0.0.1:3998', NB = 'http://127.0.0.1:8099';
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  PASS ${n}`); } else { fail++; console.log(`  FAIL ${n} ${JSON.stringify(x).slice(0, 700)}`); } };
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
    for (const [name, ip, driver, id] of [['DIST-B1-01', '127.0.0.11', 'ios', 101], ['N9K-CORE-01', '127.0.0.13', 'nxos', 301]]) {
      await api('/api/discovery/targets', { method: 'POST', token, body: { name, mgmtIp: ip, driver, siteId: 'site-hq', credentialId: ssh, netboxDeviceId: id } });
    }
    await api('/api/discovery/policies', { method: 'PUT', token, body: { writeEnabled: true } });
    col = spawn(process.env.TF_PY, ['-m', 'topoforge_collector', '--backend', BASE, '--workers', '4', '--poll', '0.5'], { cwd: process.env.TF_ROOT + '/collector', env: { ...process.env, TOPOFORGE_CONFIG_DIR: process.env.TF_CFG }, stdio: 'ignore' });
    let run = (await api('/api/discovery/runs', { method: 'POST', token, body: { scope: 'site', siteId: 'site-hq' } })).data;
    for (let i = 0; i < 200; i++) { run = (await api(`/api/discovery/runs/${run.id}`, { token })).data; if (run.status !== 'running') break; await sleep(600); }
    ok('run done', run.status === 'done', run);
    const cs = (await api('/api/discovery/changesets', { method: 'POST', token, body: { runId: run.id } })).data;
    ok('changeset carries maxChanges 500', cs.maxChanges === 500, cs.maxChanges);
    const grp = cs.changes.find((c) => c.kind === 'vlangroup.create');
    const vlanCh = cs.changes.filter((c) => c.kind === 'vlan.create');
    ok('VLAN changes planned', grp && vlanCh.length >= 2, cs.counts);
    // 1) the group first
    await api(`/api/discovery/changesets/${cs.id}/decide`, { method: 'POST', token, body: { ids: [grp.id], decision: 'approve' } });
    await api(`/api/discovery/changesets/${cs.id}/apply`, { method: 'POST', token });
    // 2) NetBox already has the name of the first VLAN on another VID
    const clash = vlanCh[0].proposed;
    await nb(`/__addvlan?group=${encodeURIComponent(clash.groupSlug)}&vid=3999&name=${encodeURIComponent(clash.name)}`);
    // 3) the first interface create answers 500
    await nb('/__fail?method=POST&path=/api/dcim/interfaces/&count=1&code=500');
    const pending = (await api(`/api/discovery/changesets/${cs.id}`, { token })).data.changes.filter((c) => c.status === 'pending');
    await api(`/api/discovery/changesets/${cs.id}/decide`, { method: 'POST', token, body: { ids: pending.map((c) => c.id), decision: 'approve' } });
    const ap = (await api(`/api/discovery/changesets/${cs.id}/apply`, { method: 'POST', token })).data;
    const after = (await api(`/api/discovery/changesets/${cs.id}`, { token })).data.changes;
    const v0 = after.find((c) => c.id === vlanCh[0].id);
    console.log('    vlan:', v0.status, v0.result);
    ok('VLAN with a taken name is created with "(vid)"', v0.status === 'applied' && new RegExp(`\\(${clash.vid}\\)`).test(v0.result), v0);
    const st = await nb('/__state');
    ok('NetBox has both VLANs', st.vlans.some((v) => v.vid === clash.vid && v.name.endsWith(`(${clash.vid})`)) && st.vlans.some((v) => v.vid === 3999));
    const failed = after.filter((c) => c.status === 'failed');
    ok('one change failed with the 500 ...', failed.length >= 1 && failed.some((c) => /500/.test(c.result)), failed.map((c) => [c.kind, c.result]));
    ok('... and the apply went on (not stopped)', !ap.stoppedBy && after.filter((c) => c.status === 'applied').length > 5, { stoppedBy: ap.stoppedBy, counts: ap.counts });
    // 4) 502 still stops (stage 2 adds retries)
    const cs2 = (await api('/api/discovery/changesets', { method: 'POST', token, body: { runId: run.id } })).data;
    await api(`/api/discovery/changesets/${cs2.id}/decide`, { method: 'POST', token, body: { ids: cs2.changes.filter((c) => c.status === 'pending').map((c) => c.id), decision: 'approve' } });
    await nb('/__fail?method=GET&path=/api/dcim/devices/&count=50&code=502');
    const ap2 = (await api(`/api/discovery/changesets/${cs2.id}/apply`, { method: 'POST', token })).data;
    ok('502 stops the apply with a clear reason', /502/.test(ap2.stoppedBy || ''), { stoppedBy: ap2.stoppedBy, counts: ap2.counts, err: ap2.error });
    // 5) re-compare rebuilds; status counts available
    await nb('/__fail?method=GET&path=/api/dcim/devices/&count=0&code=502');
    const rep = (await api(`/api/discovery/runs/${run.id}/report?refresh=1`, { token })).data;
    ok('re-compare returns a fresh report', rep.generatedAt > run.finishedAt, [rep.generatedAt, run.finishedAt]);
  } catch (e) { fail++; console.log('ERROR', e); }
  if (col) col.kill('SIGTERM');
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
