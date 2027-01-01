// @title 9.7.0: config archive - backup over SSH/API, versions only on change, secrets hidden, diff, alerts, schedule, retention
// @needs collector
// 9.7.0 end-to-end: the collector (0.6.0) backs up the fake devices; $TF_TMP/fakedev/<ip>.cfg changes a device's configuration.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const BASE = 'http://127.0.0.1:3998';
const LIVE = path.join(process.env.TF_TMP, 'fakedev');
const REC = path.join(process.env.TF_ROOT, 'collector', 'tests', 'recorded_config');
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  PASS ${n}`); } else { fail++; console.log(`  FAIL ${n} ${JSON.stringify(x).slice(0, 700)}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(p, { method = 'GET', token, body } = {}) { const r = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); const txt = await r.text(); let d = {}; try { d = JSON.parse(txt); } catch (_) { d = { raw: txt }; } return { status: r.status, data: d, headers: r.headers }; }
let col = null;
function startCollector() {
  col = spawn(process.env.TF_PY, ['-m', 'topoforge_collector', '--backend', BASE, '--workers', '4', '--poll', '0.5'], {
    cwd: process.env.TF_ROOT + '/collector', env: { ...process.env, TOPOFORGE_CONFIG_DIR: process.env.TF_CFG },
    stdio: ['ignore', fs.openSync(process.env.TF_TMP + '/collector970.log', 'a'), fs.openSync(process.env.TF_TMP + '/collector970.log', 'a')]
  });
}
async function waitJobs(token, ids) {
  const out = {};
  for (let i = 0; i < 240; i++) {
    for (const id of ids) if (!out[id] || ['queued', 'running'].includes(out[id].status)) out[id] = (await api(`/api/configs/jobs/${id}`, { token })).data;
    if (ids.every((id) => !['queued', 'running'].includes(out[id].status))) return out;
    await sleep(500);
  }
  return out;
}
const backup = async (token, body) => (await api('/api/configs/backup', { method: 'POST', token, body })).data;

(async () => {
  try {
    fs.mkdirSync(LIVE, { recursive: true });
    for (const f of fs.readdirSync(LIVE)) fs.unlinkSync(path.join(LIVE, f)); // devices back to their recorded configs
    const token = (await api('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } })).data.token;
    await api('/api/users', { method: 'POST', token, body: { username: 'cfgviewer', password: 'view1234', role: 'viewer' } });
    const vtok = (await api('/api/auth/login', { method: 'POST', body: { username: 'cfgviewer', password: 'view1234' } })).data.token;
    await api('/api/sites', { method: 'POST', token, body: { id: 'site-hq', name: 'HQ', createdAt: Date.now() } });
    const cred = async (body) => (await api('/api/discovery/credentials', { method: 'POST', token, body })).data.id;
    const ssh = await cred({ kind: 'ssh', name: 'lab-ssh', username: 'netops', params: { port: 2222 }, secret: { password: 'lab-pass' } });
    const fgt = await cred({ kind: 'api_token', name: 'fgt-api', params: { port: 8443, scheme: 'http' }, secret: { token: 'fgt-lab-token' } });
    const snmp = await cred({ kind: 'snmp_v2c', name: 'snmp', params: { port: 16161 }, secret: { community: 'public' } });
    const T = {};
    for (const [name, ip, driver, c] of [['ACC-FL2-01', '127.0.0.12', 'ios', ssh], ['N9K-CORE-01', '127.0.0.13', 'nxos', ssh], ['SRX-EDGE-01', '127.0.0.14', 'junos', ssh], ['FW-DC-01', '127.0.0.15', 'fortigate', fgt]]) {
      T[name] = (await api('/api/discovery/targets', { method: 'POST', token, body: { name, mgmtIp: ip, driver, siteId: 'site-hq', credentialId: c } })).data;
    }
    T.SNMPONLY = (await api('/api/discovery/targets', { method: 'POST', token, body: { name: 'SNMP-ONLY', mgmtIp: '127.0.0.16', driver: 'auto', siteId: 'site-hq', snmpCredentialId: snmp } })).data;
    // a topology node linked to the IOS switch (device panel)
    const Database = require(process.env.TF_BACKEND + '/node_modules/better-sqlite3');
    const db = new Database(process.env.TF_BACKEND + '/database.db');
    db.prepare("INSERT INTO nodes (id, siteId, type, name, description, url, x, y, netboxIp) VALUES ('n-acc', 'site-hq', 'switch_l2', 'ACC-FL2-01', '', '', 0, 0, '127.0.0.12/24')").run();

    // ---------------- before a collector 0.6.0
    let r = await api('/api/configs/backup', { method: 'POST', token, body: { nodeId: 'n-acc' } });
    ok('no collector 0.6.0 online: back up from the panel says so', r.status === 409 && /0\.6\.0/.test(r.data.error), r);
    ok('viewers cannot use the configs API', (await api('/api/configs/targets', { token: vtok })).status === 403);
    startCollector();
    for (let i = 0; i < 40; i++) { if ((await api('/api/discovery/status', { token })).data.configSupported) break; await sleep(500); }
    ok('status: configSupported with collector 0.6.0', (await api('/api/discovery/status', { token })).data.configSupported === true);

    // ---------------- first backup of the site
    let q = await backup(token, { siteId: 'site-hq' });
    ok('site backup: 4 queued, the SNMP-only device skipped with the reason', q.queued === 4 && q.skipped.length === 1 && /SNMP/.test(q.skipped[0].reason), q);
    const again = await backup(token, { siteId: 'site-hq' });
    ok('asking again while queued does not queue twice', again.jobs.every((j, i) => j.id === q.jobs[i].id), again);
    let jobs = await waitJobs(token, q.jobs.map((j) => j.id));
    ok('all four backups done (IOS, NX-OS, Junos over SSH; FortiGate over the API)', Object.values(jobs).every((j) => j.status === 'done'), Object.values(jobs).map((j) => [j.status, j.error]));
    let list = (await api('/api/configs/targets?siteId=site-hq', { token })).data.targets;
    const byName = (n) => list.find((x) => x.name === n);
    ok('device list: one version each, SNMP-only cannot back up', ['ACC-FL2-01', 'N9K-CORE-01', 'SRX-EDGE-01', 'FW-DC-01'].every((n) => byName(n).versions === 1 && byName(n).lastOkAt) && byName('SNMP-ONLY').canBackUp === false, list);

    // stored encrypted
    const enc = db.prepare('SELECT text_enc, format FROM config_snapshots').all();
    ok('stored encrypted (no readable text in the database)', enc.length === 4 && enc.every((x) => x.text_enc.startsWith('enc:v1:') && !x.text_enc.includes('hostname')), enc.map((x) => x.text_enc.slice(0, 12)));
    ok('formats: ios, nxos, junos-set, fortios', ['ios', 'nxos', 'junos-set', 'fortios'].every((f) => enc.some((x) => x.format === f)));

    // ---------------- view: secrets hidden
    const accSnaps = (await api(`/api/configs/targets/${T['ACC-FL2-01'].id}/snapshots`, { token })).data;
    const v1 = (await api(`/api/configs/snapshots/${accSnaps.snapshots[0].id}`, { token })).data;
    ok('IOS view: secrets hidden, the rest readable', !/HsrpKey2026|Publ1cR0|VpnPsk2026|hx5rVt7r|0822455D0A16/.test(v1.text) && /hostname ACC-FL2-01/.test(v1.text) && v1.maskedCount >= 10, v1.maskedCount);
    const fwSnaps = (await api(`/api/configs/targets/${T['FW-DC-01'].id}/snapshots`, { token })).data;
    const fw1 = (await api(`/api/configs/snapshots/${fwSnaps.snapshots[0].id}`, { token })).data;
    ok('FortiGate view: ENC values, SNMP community and private key hidden', !/SH2nlSm9|FgtCommunity|abcdefghABCDEFGH|kQ9tYq1c/.test(fw1.text) && /LAN-to-WAN/.test(fw1.text), fw1.text.slice(0, 300));
    // download: full text, audit log
    const dl = await fetch(`${BASE}/api/configs/snapshots/${accSnaps.snapshots[0].id}/download`, { headers: { Authorization: `Bearer ${token}` } });
    const dlText = await dl.text();
    ok('download: the device\'s own text as a file', dl.status === 200 && /attachment; filename="ACC-FL2-01-\d{8}-\d{4}\.txt"/.test(dl.headers.get('content-disposition')) && dlText.includes('HsrpKey2026'), dl.headers.get('content-disposition'));
    ok('viewers cannot download', (await fetch(`${BASE}/api/configs/snapshots/${accSnaps.snapshots[0].id}/download`, { headers: { Authorization: `Bearer ${vtok}` } })).status === 403);
    const audit = JSON.stringify((await api('/api/audit-logs?limit=100', { token })).data);
    ok('audit log: download and backup recorded, no secret in it', audit.includes('CONFIG_DOWNLOAD') && audit.includes('CONFIG_BACKUP') && !/HsrpKey2026|Publ1cR0/.test(audit));

    // ---------------- no change: no new version (FortiGate ENC values change on every backup)
    const ios = fs.readFileSync(path.join(REC, 'ios_running.txt'), 'utf8');
    fs.writeFileSync(path.join(LIVE, '127.0.0.12.cfg'), ios.replace('09:12:44', '11:00:00').replace('36029056', '36029999'));
    fs.writeFileSync(path.join(LIVE, '127.0.0.15.cfg'), fs.readFileSync(path.join(REC, 'fortios_backup.conf'), 'utf8').replace('SH2nlSm9', 'XY9qwe12').replace('1987654321012345', '1987654321099999'));
    q = await backup(token, { targetIds: [T['ACC-FL2-01'].id, T['FW-DC-01'].id] });
    jobs = await waitJobs(token, q.jobs.map((j) => j.id));
    list = (await api('/api/configs/targets?siteId=site-hq', { token })).data.targets;
    ok('unchanged configuration (only timestamps / re-encrypted secrets): still one version', byName('ACC-FL2-01') && list.find((x) => x.name === 'ACC-FL2-01').versions === 1 && list.find((x) => x.name === 'FW-DC-01').versions === 1, list.map((x) => [x.name, x.versions]));
    const seen = (await api(`/api/configs/targets/${T['ACC-FL2-01'].id}/snapshots`, { token })).data.snapshots[0];
    ok('the version was seen again (reads 2)', seen.reads === 2 && seen.lastSeenAt > seen.collectedAt, seen);
    let al = (await api('/api/discovery/alerts', { token })).data;
    ok('no change alert yet', !al.some((a) => a.kind === 'config_changed'), al.map((a) => a.key));

    // ---------------- a one-line change
    fs.writeFileSync(path.join(LIVE, '127.0.0.12.cfg'), ios.replace(' switchport access vlan 10', ' switchport access vlan 30'));
    q = await backup(token, { nodeId: 'n-acc' });
    jobs = await waitJobs(token, q.jobs.map((j) => j.id));
    const snaps = (await api(`/api/configs/targets/${T['ACC-FL2-01'].id}/snapshots`, { token })).data.snapshots;
    ok('changed: a second version with +1 −1', snaps.length === 2 && snaps[0].added === 1 && snaps[0].removed === 1, snaps);
    const d = (await api(`/api/configs/diff?a=${snaps[1].id}&b=${snaps[0].id}`, { token })).data;
    const changed = d.hunks.flatMap((h) => h.lines.filter((l) => l.t !== ' ').map((l) => l.t + l.text));
    ok('diff of a one-line change shows that line', d.hunks.length === 1 && JSON.stringify(changed) === JSON.stringify(['- switchport access vlan 10', '+ switchport access vlan 30']), changed);
    const d2 = (await api(`/api/configs/diff?a=${snaps[1].id}`, { token })).data;
    ok('diff with only "a": against the next version', d2.to.id === snaps[0].id && d2.added === 1);
    ok('diff of two devices refused', (await api(`/api/configs/diff?a=${snaps[0].id}&b=${fwSnaps.snapshots[0].id}`, { token })).status === 400);
    al = (await api('/api/discovery/alerts', { token })).data;
    const ca = al.find((a) => a.key === `config_changed:${T['ACC-FL2-01'].id}`);
    ok('alert: configuration changed (+1 −1)', ca && ca.severity === 'info' && /\+1 −1/.test(ca.title), al.map((a) => a.title));
    const sum = (await api('/api/configs/node/n-acc/summary', { token: vtok })).data;
    ok('device panel summary for viewers: versions and last change, no text', sum.versions === 2 && sum.lastChangedAt && sum.lastChange.added === 1 && !JSON.stringify(sum).includes('hostname'), sum);

    // ---------------- failure on a schedule raises an alert; a good backup resolves it
    fs.writeFileSync(path.join(LIVE, '127.0.0.13.cfg'), '% Permission denied\n');
    await api('/api/discovery/schedules/site-hq', { method: 'PUT', token, body: { enabled: false, backupConfigs: true } });
    const sch = (await api('/api/discovery/schedules', { token })).data.schedules.find((s) => s.siteId === 'site-hq');
    ok('schedule: "Back up configs" is saved', sch.backupConfigs === true, sch);
    await api('/api/discovery/schedules/site-hq/run', { method: 'POST', token });
    let nxJob = null;
    for (let i = 0; i < 120; i++) {
      nxJob = db.prepare("SELECT * FROM config_jobs WHERE target_id = ? AND requested_by = 'schedule' ORDER BY created_at DESC LIMIT 1").get(T['N9K-CORE-01'].id);
      if (nxJob && !['queued', 'running'].includes(nxJob.status)) break;
      await sleep(500);
    }
    ok('scheduled run queued the config backups; the refused one failed', nxJob && nxJob.status === 'failed' && /refused|almost nothing/.test(nxJob.error), nxJob);
    al = (await api('/api/discovery/alerts', { token })).data;
    ok('alert: configuration backup failed', al.some((a) => a.key === `config_failed:${T['N9K-CORE-01'].id}` && a.severity === 'warning'), al.map((a) => a.key));
    fs.unlinkSync(path.join(LIVE, '127.0.0.13.cfg'));
    q = await backup(token, { targetIds: [T['N9K-CORE-01'].id] });
    await waitJobs(token, q.jobs.map((j) => j.id));
    al = (await api('/api/discovery/alerts', { token })).data;
    ok('a good backup resolves it', !al.some((a) => a.key === `config_failed:${T['N9K-CORE-01'].id}`), al.map((a) => a.key));

    // ---------------- retention: versions older than configKeepDays go, the newest configKeepMin stay
    const au = await api('/api/discovery/automation', { method: 'PUT', token, body: { configKeepDays: 7, configKeepMin: 2 } });
    ok('automation: config retention settings', au.data.configKeepDays === 7 && au.data.configKeepMin === 2, au.data);
    ok('retention settings are checked', (await api('/api/discovery/automation', { method: 'PUT', token, body: { configKeepMin: 0 } })).status === 400);
    const old = Date.now() - 30 * 86400000;
    const tid = T['SRX-EDGE-01'].id;
    const base = db.prepare('SELECT * FROM config_snapshots WHERE target_id = ?').get(tid);
    for (let i = 1; i <= 4; i++) {
      db.prepare('INSERT INTO config_snapshots (id, target_id, collected_at, last_seen_at, reads, hash, format, size, line_count, added, removed, driver, text_enc) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, 0, 0, ?, ?)')
        .run(`old-${i}`, tid, old - i * 86400000, old - i * 86400000, `h${i}`, base.format, base.size, base.line_count, base.driver, base.text_enc);
    }
    fs.writeFileSync(path.join(LIVE, '127.0.0.14.cfg'), fs.readFileSync(path.join(REC, 'junos_set.txt'), 'utf8') + 'set system ntp server 10.0.0.1\n');
    q = await backup(token, { targetIds: [tid] });
    await waitJobs(token, q.jobs.map((j) => j.id));
    const left = db.prepare('SELECT id FROM config_snapshots WHERE target_id = ? ORDER BY collected_at DESC').all(tid).map((x) => x.id);
    ok('retention: the old versions are gone, the recent two stay', left.length === 2 && !left.some((x) => x.startsWith('old-')), left);

    // ---------------- 9.7.1: deleting the target keeps its versions (Configs > Deleted devices, e2e971)
    await api(`/api/discovery/targets/${tid}`, { method: 'DELETE', token });
    ok('deleting a target keeps its configuration versions', db.prepare('SELECT COUNT(*) AS c FROM config_snapshots WHERE target_id = ?').get(tid).c === 2);
  } catch (e) { fail++; console.log('ERROR', e); }
  if (col) col.kill('SIGTERM');
  try { for (const f of fs.readdirSync(LIVE)) fs.unlinkSync(path.join(LIVE, f)); } catch (_) { /* none */ }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
