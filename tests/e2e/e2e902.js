// @title 9.0.2: background auto-sync runs while the collector polls; a real topology edit pauses it
// @needs collector
// 9.0.2: background auto-sync runs while the collector polls; a real topology edit pauses it
const { spawn } = require('child_process');
const BASE = 'http://127.0.0.1:3998', NB = 'http://127.0.0.1:8099';
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  PASS ${n}`); } else { fail++; console.log(`  FAIL ${n} ${JSON.stringify(x).slice(0, 500)}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, { method = 'GET', token, body } = {}) { const r = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); let d = {}; try { d = await r.json(); } catch (_) {} return { status: r.status, data: d }; }
(async () => {
  let col;
  try {
    const token = (await api('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } })).data.token;
    await api('/api/sites', { method: 'POST', token, body: { id: 'site-hq', name: 'HQ', createdAt: Date.now(), netboxSiteSlug: 'hq', netboxSiteId: 7 } });
    await sleep(46000); // the site creation above is an edit: let its pause run out
    col = spawn(process.env.TF_PY, ['-m', 'topoforge_collector', '--backend', BASE, '--workers', '1', '--poll', '0.5'], { cwd: process.env.TF_ROOT + '/collector', env: { ...process.env, TOPOFORGE_CONFIG_DIR: process.env.TF_CFG }, stdio: 'ignore' });
    await sleep(3000);
    const t0 = Date.now();
    await api('/api/netbox/config', { method: 'POST', token, body: { url: NB, token: 'nb-test-token', autoSyncEnabled: true, syncIntervalSec: 5 } });
    let st;
    for (let i = 0; i < 30; i++) { st = (await api('/api/sites/sync-status?siteId=site-hq', { token })).data; if (st.trigger === 'auto' && st.lastAt > t0) break; await sleep(1000); }
    ok('automatic sync runs while the collector polls', st.trigger === 'auto' && st.ok && st.lastAt > t0, st);
    const as = (await api('/api/netbox/auto-sync-status', { token })).data;
    ok('auto-sync status: last pass time, no skip reason', as.lastAutoSyncAllAt > t0 && as.lastSkip === '', as);
    const nodes = (await api('/api/nodes', { token })).data;
    const n = nodes.find((x) => x.siteId === 'site-hq');
    await api(`/api/nodes/${n.id}`, { method: 'PUT', token, body: { ...n, x: n.x + 40 } });
    await sleep(7000);
    const as2 = (await api('/api/netbox/auto-sync-status', { token })).data;
    ok('a real topology edit pauses it (45 s)', /paused/.test(as2.lastSkip), as2);
  } catch (e) { fail++; console.log('ERROR', e); }
  if (col) col.kill('SIGTERM');
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
