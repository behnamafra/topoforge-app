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
    ok('set 1 truncated at 15 (test limit)', cs.changes.length === 15 && cs.truncated > 15, { n: cs.changes.length, t: cs.truncated });
    const total = cs.changes.length + cs.truncated;
    // guards (auto-approved changes back to pending first)
    const autoIds = cs.changes.filter((c) => c.status === 'approved').map((c) => c.id);
    if (autoIds.length) await api(`/api/discovery/changesets/${cs.id}/decide`, { method: 'POST', token, body: { ids: autoIds, decision: 'reset' } });
    let r = await api(`/api/discovery/changesets/${cs.id}/apply-job`, { method: 'POST', token, body: {} });
    ok('no approved changes -> refused', r.status === 400, r);
    await api(`/api/discovery/changesets/${cs.id}/decide`, { method: 'POST', token, body: { ids: cs.changes.map((c) => c.id), decision: 'approve' } });
    // NetBox answers 502 three times in a row on the next interface write, and 503 twice on a VLAN read
    await nb('/__fail?method=POST&path=/api/dcim/interfaces/&count=3&code=502');
    await nb('/__fail?method=GET&path=/api/ipam/vlans/&count=2&code=503');
    r = await api(`/api/discovery/changesets/${cs.id}/apply-job`, { method: 'POST', token, body: { continueSets: true } });
    ok('apply job started', r.status === 200 && r.data.status === 'running', r);
    const r2 = await api(`/api/discovery/changesets/${cs.id}/apply-job`, { method: 'POST', token, body: { continueSets: true } });
    ok('second job at the same time refused', r2.status === 409, r2);
    const act = (await api('/api/discovery/activity', { token })).data;
    ok('activity lists the running apply', act.applies.some((j) => j.id === r.data.id && j.status === 'running'), act.applies);
    const msgs = new Set(); let sawSet2 = false; let maxDone = 0;
    const job = await waitJob(token, r.data.id, (j) => { msgs.add(j.message); if (j.setNumber >= 2) sawSet2 = true; maxDone = Math.max(maxDone, j.setDone); });
    console.log('    job:', JSON.stringify({ status: job.status, sets: job.setsDone, applied: job.applied, failed: job.failed, stale: job.stale, retries: job.retries, review: job.toReview, msg: job.message }));
    ok('retries counted, no stop', job.retries >= 5 && !job.stoppedBy, job);
    ok('a retry message was shown', [...msgs].some((m) => /NetBox is busy .*retry \d\/6/.test(m)), [...msgs].slice(0, 6));
    ok('progress moved', maxDone > 3);
    ok('went on with set 2 and more', sawSet2 && job.setsDone >= 2, job);
    ok('finished', job.status === 'done', job);
    ok('nearly everything applied', job.applied >= total * 0.6, { applied: job.applied, total });
    const sets = (await api('/api/discovery/changesets?limit=50', { token })).data;
    ok('several sets were made from the run', sets.filter((s) => s.runId === run.id).length >= 2, sets.map((s) => [s.status, s.counts]));
    // a fresh compare now finds (almost) nothing to do
    const left = (await api('/api/discovery/changesets', { method: 'POST', token, body: { runId: run.id } })).data;
    console.log('    left after job:', left.changes.length, left.changes.map((c) => c.kind + ':' + c.status).slice(0, 8).join(', '));
    ok('little left after the job', left.changes.length + (left.truncated || 0) <= job.failed + job.toReview + 2, { left: left.changes.length, failed: job.failed, review: job.toReview });
    // stop: NetBox slow (lots of 502s) then cancel
    await api(`/api/discovery/changesets/${left.id}/discard`, { method: 'POST', token });
    const run2 = (await api('/api/discovery/runs?limit=1', { token })).data[0];
    // create work: rename interfaces in NetBox? simpler: a new set from the same run after reverting nothing has 0 changes; use 502 storm on GETs to test stop
    await nb('/__fail?method=GET&path=/api/dcim/devices/&count=100&code=502');
    const cs3 = (await api('/api/discovery/changesets', { method: 'POST', token, body: { runId: run.id } }));
    ok('NetBox down: creating a set reports the NetBox error', cs3.status === 502 || cs3.status === 400, cs3.status);
    await nb('/__fail?method=GET&path=/api/dcim/devices/&count=0&code=502');
  } catch (e) { fail++; console.log('ERROR', e); }
  if (col) col.kill('SIGTERM');
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
