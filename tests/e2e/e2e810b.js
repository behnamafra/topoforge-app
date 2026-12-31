// @title 8.1.0: background apply job — retries on 502, progress, next sets of the run, stop, activity, restart.
// @needs collector
// @env TOPOFORGE_CHANGESET_MAX=15 TOPOFORGE_APPLY_RETRY_MS=200
// 8.1.0: background apply job — retries on 502, progress, next sets of the run, stop, activity, restart.
const { spawn } = require('child_process');
const BASE = 'http://127.0.0.1:3998', NB = 'http://127.0.0.1:8099';
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  PASS ${n}`); } else { fail++; console.log(`  FAIL ${n} ${JSON.stringify(x).slice(0, 800)}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, { method = 'GET', token, body } = {}) {
  const r = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let data = {}; try { data = await r.json(); } catch (_) {}
  return { status: r.status, data };
}
const nb = (p) => fetch(NB + p).then((r) => r.json());
async function waitJob(token, id, seen) {
  for (let i = 0; i < 600; i++) {
    const j = (await api(`/api/discovery/apply-jobs/${id}`, { token })).data;
    if (seen) seen(j);
    if (j.status !== 'running') return j;
    await sleep(250);
  }
}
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
    col.kill('SIGTERM'); col = null;
    const cs = (await api('/api/discovery/changesets', { method: 'POST', token, body: { runId: run.id } })).data;
    await api(`/api/discovery/changesets/${cs.id}/decide`, { method: 'POST', token, body: { ids: cs.changes.map((c) => c.id), decision: 'approve' } });
    // NetBox keeps answering 502 on writes: the job waits and retries; Stop ends it cleanly
    await nb('/__fail?method=POST&path=/api/&count=1000&code=502');
    await nb('/__fail?method=PATCH&path=/api/&count=1000&code=502');
    let r = await api(`/api/discovery/changesets/${cs.id}/apply-job`, { method: 'POST', token, body: { continueSets: true } });
    await sleep(1500);
    let j = (await api(`/api/discovery/apply-jobs/${r.data.id}`, { token })).data;
    ok('busy NetBox: job waits and says so', j.status === 'running' && /NetBox is busy/.test(j.message), j.message);
    await api(`/api/discovery/apply-jobs/${r.data.id}/cancel`, { method: 'POST', token });
    j = await waitJob(token, r.data.id);
    ok('stop -> cancelled', j.status === 'cancelled', j);
    const after = (await api(`/api/discovery/changesets/${cs.id}`, { token })).data;
    ok('changes not applied stay approved', after.counts.approved >= cs.changes.length - 2 && !after.counts.failed, after.counts);
    // the job outlives the browser but not a backend restart: it is marked stopped, approvals kept
    await nb('/__fail?method=POST&path=/api/&count=0&code=502');
    r = await api(`/api/discovery/changesets/${cs.id}/apply-job`, { method: 'POST', token, body: {} });
    ok('apply again after stop', r.status === 200, r);
    const fs = require('fs'); fs.writeFileSync(process.env.TF_TMP + '/jobid', r.data.id);
  } catch (e) { fail++; console.log('ERROR', e); }
  if (col) col.kill('SIGTERM');
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
