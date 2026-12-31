// @title 8.2.0: credentials and driver by brand; FortiGate over the API
// @needs collector
// 8.2.0: credentials and driver by brand; FortiGate over the API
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
async function runAndWait(token, body) {
  let run = (await api('/api/discovery/runs', { method: 'POST', token, body })).data;
  for (let i = 0; i < 300; i++) { run = (await api(`/api/discovery/runs/${run.id}`, { token })).data; if (run.status !== 'running') break; await sleep(600); }
  return run;
}
(async () => {
  let col;
  try {
    const token = (await api('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } })).data.token;
    await api('/api/netbox/config', { method: 'POST', token, body: { url: NB, token: 'nb-test-token', autoSyncEnabled: false } });
    await api('/api/sites', { method: 'POST', token, body: { id: 'site-hq', name: 'HQ', createdAt: Date.now() } });
    const cred = async (b) => (await api('/api/discovery/credentials', { method: 'POST', token, body: b })).data.id;
    const ssh = await cred({ kind: 'ssh', name: 'lab-ssh', username: 'netops', params: { port: 2222 }, secret: { password: 'lab-pass' } });
    const fgt = await cred({ kind: 'api_token', name: 'fgt-api', params: { port: 8443, scheme: 'http' }, secret: { token: 'fgt-lab-token' } });
    const T = {};
    // like an old Import site: every device auto + the same SSH credential
    for (const [name, ip, nbId] of [['DIST-B1-01', '127.0.0.11', 101], ['ACC-FL2-01', '127.0.0.12', 201], ['N9K-CORE-01', '127.0.0.13', 301], ['SRX-EDGE-01', '127.0.0.14', 401], ['FW-DC-01', '127.0.0.15', 501]]) {
      T[name] = (await api('/api/discovery/targets', { method: 'POST', token, body: { name, mgmtIp: ip, driver: 'auto', siteId: 'site-hq', credentialId: ssh, netboxDeviceId: nbId } })).data;
    }
    // a driver chosen by hand must get the right kind of credential
    let r = await api(`/api/discovery/targets/${T['FW-DC-01'].id}`, { method: 'PUT', token, body: { driver: 'fortigate', credentialId: ssh } });
    ok('fortigate + SSH credential refused', r.status === 400 && /API token/.test(r.data.error), r);
    r = await api(`/api/discovery/targets/${T['DIST-B1-01'].id}`, { method: 'PUT', token, body: { driver: 'ios', credentialId: fgt } });
    ok('ios + API token refused', r.status === 400 && /SSH/.test(r.data.error), r);

    col = spawn(process.env.TF_PY, ['-m', 'topoforge_collector', '--backend', BASE, '--workers', '4', '--poll', '0.5'], { cwd: process.env.TF_ROOT + '/collector', env: { ...process.env, TOPOFORGE_CONFIG_DIR: process.env.TF_CFG }, stdio: 'ignore' });
    const run1 = await runAndWait(token, { scope: 'site', siteId: 'site-hq' });
    const rep1 = (await api(`/api/discovery/runs/${run1.id}/report`, { token })).data;
    const fw1 = rep1.rows.find((x) => x.name === 'FW-DC-01');
    console.log('    before rules, FW:', fw1.status, '|', (fw1.error || '').slice(0, 160));
    ok('before: FortiGate not read (SSH credential)', ['failed', 'unreachable', 'error'].includes(fw1.status) || /failed/i.test(fw1.status), fw1.status);

    // rules
    r = await api('/api/discovery/credential-rules', { method: 'PUT', token, body: { rules: { fortigate: { credentialId: ssh } } } });
    ok('rule: FortiGate with SSH refused', r.status === 400 && /API token/.test(r.data.error), r);
    r = await api('/api/discovery/credential-rules', { method: 'PUT', token, body: { rules: { ios: { credentialId: ssh }, nxos: { credentialId: ssh }, junos: { credentialId: ssh }, fortigate: { credentialId: fgt } } } });
    ok('rules saved', r.status === 200 && r.data.rules.fortigate.credentialId === fgt, r);
    const plan = (await api('/api/discovery/credential-rules/plan', { method: 'POST', token, body: { siteId: 'site-hq' } })).data;
    const P = Object.fromEntries(plan.rows.map((x) => [x.name, x]));
    console.log('    plan:', plan.rows.map((x) => `${x.name}: ${x.from.driver}->${x.to.driver} [${x.by}] ${x.to.credentialName}`).join(' | '));
    ok('brands detected from NetBox platform', P['DIST-B1-01'].detected === 'ios' && P['N9K-CORE-01'].detected === 'nxos' && P['SRX-EDGE-01'].detected === 'junos' && P['FW-DC-01'].detected === 'fortigate', plan.rows.map((x) => [x.name, x.detected, x.by]));
    ok('FortiGate gets the API token', P['FW-DC-01'].to.credentialId === fgt && P['FW-DC-01'].changes.includes('credentialId'), P['FW-DC-01']);
    ok('no platform, unknown manufacturer, never read: left alone and explained', P['ACC-FL2-01'].detected === null && !P['ACC-FL2-01'].changes.length && /brand unknown/.test(P['ACC-FL2-01'].problem), P['ACC-FL2-01']);
    r = await api('/api/discovery/credential-rules/apply', { method: 'POST', token, body: { targetIds: plan.rows.map((x) => x.targetId) } });
    ok('applied to 4 targets', r.data.changed === 4 && !r.data.errors.length, r.data);
    const fwT = (await api('/api/discovery/targets', { token })).data.find((t) => t.name === 'FW-DC-01');
    ok('FW target: driver fortigate + token', fwT.driver === 'fortigate' && fwT.credentialId === fgt, fwT);
    const again = (await api('/api/discovery/credential-rules/plan', { method: 'POST', token, body: { siteId: 'site-hq' } })).data;
    ok('second preview: nothing to change', again.rows.every((x) => !x.changes.length), again.rows.map((x) => [x.name, x.changes]));

    const run2 = await runAndWait(token, { scope: 'site', siteId: 'site-hq' });
    const rep2 = (await api(`/api/discovery/runs/${run2.id}/report`, { token })).data;
    const fw2 = rep2.rows.find((x) => x.name === 'FW-DC-01');
    console.log('    after rules, FW:', fw2.status, fw2.device?.hostname, fw2.device?.serial);
    ok('after: FortiGate read over the API', fw2.device?.serial === 'FG1K1FTB00000001' && !['failed', 'unreachable'].includes(fw2.status), fw2.status);
    ok('every target with a brand read', rep2.rows.filter((x) => x.name !== 'ACC-FL2-01').every((x) => x.device), rep2.rows.map((x) => [x.name, x.status]));

    // Import site uses the rules
    await api(`/api/discovery/targets/${T['FW-DC-01'].id}`, { method: 'DELETE', token });
    const Database = require(process.env.TF_BACKEND + '/node_modules/better-sqlite3');
    const db = new Database(process.env.TF_BACKEND + '/database.db');
    db.prepare("INSERT INTO nodes (id, siteId, type, name, description, url, x, y, netboxDeviceId, netboxIp) VALUES ('n-fw', 'site-hq', 'firewall', 'FW-DC-01', '', '', 0, 0, 501, '127.0.0.15/24')").run();
    const imp = (await api('/api/discovery/targets/import-site/site-hq', { method: 'POST', token, body: { driver: 'auto', credentialId: ssh } })).data;
    const fw3 = (await api('/api/discovery/targets', { token })).data.find((t) => t.name === 'FW-DC-01');
    ok('import: FortiGate gets fortigate + token from the rule', imp.created === 1 && imp.ruled === 1 && fw3.driver === 'fortigate' && fw3.credentialId === fgt, { imp, fw3 });
  } catch (e) { fail++; console.log('ERROR', e); }
  if (col) col.kill('SIGTERM');
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
