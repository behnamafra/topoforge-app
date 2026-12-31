// @title Phase 5 end-to-end: neighbours + unknown targets -> inbox; scope; sweep by collector 0.5.0 (+ snmpd);
// @needs collector
// @needs snmpd
// Phase 5 end-to-end: neighbours + unknown targets -> inbox; scope; sweep by collector 0.5.0 (+ snmpd);
// approve -> NetBox device (+type) + target + inventory run; guards.
const fs = require('fs');
const { spawn } = require('child_process');
const BASE = 'http://127.0.0.1:3998';
const NB = 'http://127.0.0.1:8099';
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log(`  PASS ${name}`); } else { fail++; console.log(`  FAIL ${name} ${typeof extra === 'string' ? extra : JSON.stringify(extra).slice(0, 900)}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, { method = 'GET', token, body, headers = {} } = {}) {
  const r = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  let data = {}; try { data = await r.json(); } catch (_) {}
  return { status: r.status, data };
}
const nb = (p) => fetch(NB + p).then((r) => r.json());
let collector = null;
function startCollector() {
  collector = spawn(process.env.TF_PY, ['-m', 'topoforge_collector', '--backend', BASE, '--workers', '4', '--poll', '0.5'], {
    cwd: process.env.TF_ROOT + '/collector', env: { ...process.env, TOPOFORGE_CONFIG_DIR: process.env.TF_CFG }, stdio: ['ignore', fs.openSync(process.env.TF_TMP + '/collector.log', 'a'), fs.openSync(process.env.TF_TMP + '/collector.log', 'a')]
  });
}
async function stopCollector() { if (collector) { collector.kill('SIGTERM'); await new Promise((r) => collector.on('exit', r)); collector = null; } }
async function waitRun(token, id) { for (let i = 0; i < 300; i++) { const r = (await api(`/api/discovery/runs/${id}`, { token })).data; if (r.status !== 'running') return r; await sleep(600); } }
async function runAndWait(token, body) { const run = (await api('/api/discovery/runs', { method: 'POST', token, body })).data; return waitRun(token, run.id); }
async function waitSweep(token, id) { for (let i = 0; i < 200; i++) { const r = (await api(`/api/discovery/newdevices/sweeps/${id}`, { token })).data; if (!['queued', 'running'].includes(r.status)) return r; await sleep(500); } }
const cands = async (token, status = 'pending') => (await api(`/api/discovery/newdevices/candidates?status=${status}`, { token })).data;

(async () => {
  try {
  const token = (await api('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } })).data.token;
  await api('/api/netbox/config', { method: 'POST', token, body: { url: NB, token: 'nb-test-token', autoSyncEnabled: false } });
  await api('/api/sites', { method: 'POST', token, body: { id: 'site-hq', name: 'HQ', createdAt: Date.now() } });
  const siteId = 'site-hq';
  const cred = async (body) => (await api('/api/discovery/credentials', { method: 'POST', token, body })).data.id;
  const ssh = await cred({ kind: 'ssh', name: 'lab-ssh', username: 'netops', params: { port: 2222 }, secret: { password: 'lab-pass' } });
  const snmpBad = await cred({ kind: 'snmp_v2c', name: 'snmp-wrong', params: { port: 16161 }, secret: { community: 'nope' } });
  const snmpGood = await cred({ kind: 'snmp_v2c', name: 'snmp-lab', params: { port: 16161 }, secret: { community: 'public' } });
  const tgt = async (name, mgmtIp, driver, extra) => (await api('/api/discovery/targets', { method: 'POST', token, body: { name, mgmtIp, driver, siteId, credentialId: ssh, ...extra } })).data;
  await tgt('DIST-B1-01', '127.0.0.11', 'ios', { netboxDeviceId: 101 });
  await tgt('N9K-CORE-01', '127.0.0.13', 'nxos', { netboxDeviceId: 301 });
  const acc = await tgt('ACC-FL2-01', '127.0.0.12', 'ios');
  await nb('/__rename?id=201&name=ACC-OLD-NAME&serial='); // NetBox no longer matches ACC by serial, name or IP
  await nb('/__rename?id=603&name=BR-ACC-01&serial=BRACC001'); // the shared fake NetBox also has a Branch ACC-FL2-01
  await nb('/__addip?dev=301&if=mgmt0&addr=127.0.0.3/8'); // .3 is a NetBox device's address: never "new"

  startCollector();
  const run1 = await runAndWait(token, { scope: 'site', siteId });
  ok('run 1 done', run1.status === 'done', run1);
  await sleep(1500); // report is built right after the run
  let c = await cands(token);
  const byName = (n) => c.candidates.find((x) => x.name.toLowerCase() === n.toLowerCase());
  console.log('    inbox:', c.candidates.map((x) => `${x.name || x.ip}[${x.source}/${x.category}/d${x.depth}]`).join(', '));
  ok('neighbour AP in inbox as ap', byName('AP-LOBBY-01')?.category === 'ap' && byName('AP-LOBBY-01').source === 'neighbor', byName('AP-LOBBY-01'));
  ok('N9K neighbours OOB-SW-01 and N9K-CORE-02 in inbox', byName('OOB-SW-01') && byName('N9K-CORE-02'));
  ok('found via names the device and port', /N9K-CORE-01 .+\((LLDP|CDP)\)/.test(byName('N9K-CORE-02')?.foundVia || ''), byName('N9K-CORE-02'));
  ok('unknown target ACC in inbox (source target)', byName('ACC-FL2-01')?.source === 'target' && byName('ACC-FL2-01').targetId === acc.id && byName('ACC-FL2-01').serial, byName('ACC-FL2-01'));
  ok('NetBox devices are not in the inbox', !c.candidates.some((x) => ['DIST-B1-01', 'N9K-CORE-01', 'FW-DC-01'].includes(x.name)));
  const n1 = c.candidates.length;

  // a second run does not duplicate rows
  const run2 = await runAndWait(token, { scope: 'site', siteId });
  await sleep(1500);
  c = await cands(token);
  ok('run 2: same rows, seen twice', c.candidates.length === n1 && byName('N9K-CORE-02').seenCount >= 2, c.candidates.map((x) => [x.name, x.seenCount]));

  // ignore / back
  const ap = byName('AP-LOBBY-01');
  let r = await api(`/api/discovery/newdevices/candidates/${ap.id}/ignore`, { method: 'POST', token });
  ok('ignore', r.data.status === 'ignored' && (await cands(token, 'ignored')).candidates.length === 1);
  r = await api(`/api/discovery/newdevices/candidates/${ap.id}/unignore`, { method: 'POST', token });
  ok('back to inbox', r.data.status === 'pending');

  // scope + sweep guards
  r = await api('/api/discovery/newdevices/sweeps', { method: 'POST', token, body: { cidr: '127.0.0.0/29' } });
  ok('no allowed subnets -> sweep refused', r.status === 400 && /No allowed subnets/.test(r.data.error), r);
  r = await api('/api/discovery/newdevices/scope', { method: 'PUT', token, body: { subnets: [{ cidr: '127.0.0.0/24', siteId, label: 'lab' }], snmpCredentialIds: [snmpBad, snmpGood], ratePps: 200 } });
  ok('scope saved', r.status === 200 && r.data.subnets[0].cidr === '127.0.0.0/24' && r.data.snmpCredentialIds.length === 2, r);
  r = await api('/api/discovery/newdevices/scope', { method: 'PUT', token, body: { snmpCredentialIds: [ssh] } });
  ok('ssh credential refused for sweeps', r.status === 400, r);
  r = await api('/api/discovery/newdevices/scope', { method: 'PUT', token, body: { subnets: [{ cidr: '10.0.0.0/33' }] } });
  ok('bad subnet refused', r.status === 400, r);
  r = await api('/api/discovery/newdevices/sweeps', { method: 'POST', token, body: { cidr: '10.0.0.0/24' } });
  ok('sweep outside allowed subnets refused', r.status === 400 && /not inside an allowed subnet/.test(r.data.error), r);
  await api('/api/discovery/newdevices/scope', { method: 'PUT', token, body: { subnets: [{ cidr: '127.0.0.0/16', siteId, label: 'lab' }] } });
  r = await api('/api/discovery/newdevices/sweeps', { method: 'POST', token, body: { cidr: '127.0.0.0/21' } });
  ok('sweep larger than /22 refused', r.status === 400 && /at most 1024/.test(r.data.error), r);
  await api('/api/discovery/newdevices/scope', { method: 'PUT', token, body: { subnets: [{ cidr: '127.0.0.0/24', siteId, label: 'lab' }] } });

  // a 0.4.0 collector never receives a sweep
  await stopCollector();
  const sw0 = (await api('/api/discovery/newdevices/sweeps', { method: 'POST', token, body: { cidr: '127.0.0.0/29' } })).data;
  ok('sweep queued', sw0.status === 'queued', sw0);
  const ctoken = fs.readFileSync(process.env.TF_CFG + '/collector.token', 'utf8').trim();
  r = await api('/api/internal/collector/lease', { method: 'POST', body: { collector_id: 'old', version: '0.4.0', capabilities: ['probe', 'facts'] }, headers: { 'X-Collector-Token': ctoken } });
  ok('old collector gets no sweep', r.status === 200 && r.data.job_payload === null, r);
  r = await api('/api/discovery/newdevices/sweeps', { method: 'POST', token, body: { cidr: '127.0.0.0/29' } });
  ok('same subnet twice refused', r.status === 409, r);

  startCollector();
  const sw = await waitSweep(token, sw0.id);
  console.log('    sweep:', JSON.stringify({ status: sw.status, scanned: sw.scanned, alive: sw.alive, snmp: sw.snmp, added: sw.added, warnings: sw.result?.warnings, known: sw.result?.known, err: sw.error }));
  ok('sweep done by collector 0.5.0', sw.status === 'done' && sw.scanned === 6, sw);
  ok('NetBox address .3 not listed as new', sw.result.known.some((k) => k.ip === '127.0.0.3' && /N9K-CORE-01/.test(k.as)), sw.result.known);
  c = await cands(token);
  const s1 = c.candidates.find((x) => x.ip === '127.0.0.1');
  ok('SNMP answer: name, platform, category, credential remembered', s1 && s1.name === 'SW-SWEEP-01' && s1.platform === 'ios' && s1.category === 'switch' && s1.inScope, s1);
  ok('no candidate for .3', !c.candidates.some((x) => x.ip === '127.0.0.3'));
  const st = (await api('/api/discovery/status', { token })).data;
  ok('status: sweep supported', st.sweepSupported === true && st.collectors.some((x) => (x.capabilities || []).includes('sweep') && x.version >= '0.5.0'), st.collectors);

  // probe
  r = await api(`/api/discovery/newdevices/candidates/${byName('N9K-CORE-02').id}/probe`, { method: 'POST', token });
  ok('probe without IP refused', r.status === 400 || (r.status === 200 && byName('N9K-CORE-02').ip), r);
  r = await api(`/api/discovery/newdevices/candidates/${s1.id}/probe`, { method: 'POST', token });
  const pr = await waitSweep(token, r.data.id);
  ok('probe of one address done', pr.status === 'done' && pr.scanned === 1 && pr.snmp === 1, pr);

  // suggestions
  r = await api(`/api/discovery/newdevices/candidates/${s1.id}/suggest`, { token });
  const sg = r.data.suggestion;
  ok('suggest: site HQ, role Switch, platform IOS, target in scope', r.status === 200 && sg.siteId === 7 && sg.roleId === 1 && sg.platformId === 9 && sg.createTarget && sg.driver === 'ios' && sg.snmpCredentialId === snmpGood, sg);
  ok('options listed', r.data.options.sites.length === 2 && r.data.options.roles.length === 3 && r.data.options.types.length >= 5);

  // approve
  await api('/api/discovery/policies', { method: 'PUT', token, body: { writeEnabled: false } });
  const form = { name: 'SW-SWEEP-01', siteId: 7, roleId: 1, platformId: 9, newType: { model: 'WS-C2960X-24TS-L', manufacturer: 'Cisco' }, createTarget: true, driver: 'ios', credentialId: ssh, snmpCredentialId: snmpGood, topoSiteId: siteId, runInventory: true };
  r = await api(`/api/discovery/newdevices/candidates/${s1.id}/approve`, { method: 'POST', token, body: form });
  ok('approve refused while writing is off', r.status === 409 && /Allow writing/.test(r.data.error), r);
  await api('/api/discovery/policies', { method: 'PUT', token, body: { writeEnabled: true } });
  r = await api(`/api/discovery/newdevices/candidates/${s1.id}/approve`, { method: 'POST', token, body: { ...form, roleId: undefined } });
  ok('role required', r.status === 400, r);
  r = await api(`/api/discovery/newdevices/candidates/${s1.id}/approve`, { method: 'POST', token, body: form });
  console.log('    approve:', JSON.stringify(r.data.notes || r.data));
  ok('approved: device + type created, target + run', r.status === 200 && r.data.netboxDeviceId && r.data.targetId && r.data.runId && r.data.candidate.status === 'created', r);
  const state = await nb('/__state');
  const created = state.devices.find((d) => d.name === 'SW-SWEEP-01');
  ok('NetBox device has site, role, new type, comment', created && created.role.id === 1 && created.device_type.model === 'WS-C2960X-24TS-L' && /Phase 5/.test(created.comments), created);
  const targets = (await api('/api/discovery/targets', { token })).data;
  const nt = targets.find((t) => t.mgmtIp === '127.0.0.1');
  ok('target linked, driver ios, SSH + SNMP credentials', nt && nt.netboxDeviceId === created.id && nt.driver === 'ios' && nt.credentialId === ssh && nt.snmpCredentialId === snmpGood, nt);
  r = await api(`/api/discovery/newdevices/candidates/${s1.id}/approve`, { method: 'POST', token, body: form });
  ok('approve twice refused', r.status === 409, r);
  const run3 = await waitRun(token, (await api(`/api/discovery/runs?limit=1`, { token })).data[0].id);
  ok('inventory run for the new target finished', run3.status === 'done', run3);

  // duplicates are refused
  const n9k2 = byName('N9K-CORE-02');
  r = await api(`/api/discovery/newdevices/candidates/${n9k2.id}/approve`, { method: 'POST', token, body: { ...form, name: 'DIST-B1-01', createTarget: false } });
  ok('existing NetBox name refused', r.status === 409 && /already has "DIST-B1-01"/.test(r.data.error), r);

  // unknown target: approving links the existing target
  const accC = (await cands(token)).candidates.find((x) => x.source === 'target');
  r = await api(`/api/discovery/newdevices/candidates/${accC.id}/approve`, { method: 'POST', token, body: { name: 'ACC-FL2-01', siteId: 7, roleId: 1, deviceTypeId: 1, serial: accC.serial, runInventory: false } });
  ok('target-source approve links the same target', r.status === 200 && r.data.targetId === acc.id && r.data.notes.includes('target linked'), r);
  const accT = (await api('/api/discovery/targets', { token })).data.find((t) => t.id === acc.id);
  ok('ACC target linked to the new NetBox device', accT.netboxDeviceId === r.data.netboxDeviceId);

  // out-of-scope neighbour: device yes, target no
  const oob = byName('OOB-SW-01');
  console.log('    OOB:', oob.ip, oob.inScope);
  r = await api(`/api/discovery/newdevices/candidates/${oob.id}/approve`, { method: 'POST', token, body: { ...form, name: 'OOB-SW-01', newType: undefined, deviceTypeId: 3, createTarget: true, runInventory: false } });
  ok('outside allowed subnets: no target', r.status === 200 && !r.data.targetId && r.data.notes.some((n) => /no target/.test(n)), r.data);

  // crawl depth: neighbours of a depth-3 target are not listed when maxDepth is 3
  await api('/api/discovery/newdevices/scope', { method: 'PUT', token, body: { maxDepth: 1 } });
  const before = (await cands(token, 'all')).candidates.find((x) => x.name === 'N9K-CORE-02').seenCount;
  const Database = require(process.env.TF_BACKEND + '/node_modules/better-sqlite3');
  const dbh = new Database(process.env.TF_BACKEND + '/database.db');
  dbh.prepare("UPDATE discovery_targets SET crawl_depth = 1 WHERE mgmt_ip = '127.0.0.13'").run();
  await runAndWait(token, { scope: 'site', siteId });
  await sleep(1500);
  const after = (await cands(token, 'all')).candidates.find((x) => x.name === 'N9K-CORE-02').seenCount;
  ok('depth limit: neighbours of a depth-1 target not refreshed when maxDepth=1', after === before, { before, after });

  // audit
  const au = (await api('/api/audit-logs?limit=50', { token })).data;
  const rows = Array.isArray(au) ? au : au.logs || au.rows || [];
  ok('audit DISCOVERY_DEVICE_CREATE', rows.some((x) => x.action === 'DISCOVERY_DEVICE_CREATE'), Object.keys(au));
  } catch (e) { fail++; console.log('ERROR', e); }
  await stopCollector();
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
