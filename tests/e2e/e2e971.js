// @title 9.7.1: deleted devices keep their config history (view, diff, download), time left, same name continues it, Delete history
// @needs collector
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const BASE = 'http://127.0.0.1:3998';
const LIVE = path.join(process.env.TF_TMP, 'fakedev');
const REC = path.join(process.env.TF_ROOT, 'collector', 'tests', 'recorded_config');
const DAY = 86400000;
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  PASS ${n}`); } else { fail++; console.log(`  FAIL ${n} ${JSON.stringify(x).slice(0, 700)}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(p, { method = 'GET', token, body } = {}) { const r = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); let d = {}; try { d = await r.json(); } catch (_) {} return { status: r.status, data: d }; }
let col = null;
async function waitJobs(token, ids) {
  for (let i = 0; i < 240; i++) {
    const js = await Promise.all(ids.map((id) => api(`/api/configs/jobs/${id}`, { token }).then((r) => r.data)));
    if (js.every((j) => !['queued', 'running'].includes(j.status))) return js;
    await sleep(500);
  }
  return [];
}
const backup = async (token, targetIds) => { const q = (await api('/api/configs/backup', { method: 'POST', token, body: { targetIds } })).data; return waitJobs(token, q.jobs.map((j) => j.id)); };
const near = (a, b) => Math.abs(a - b) < 60000;

(async () => {
  try {
    fs.mkdirSync(LIVE, { recursive: true });
    for (const f of fs.readdirSync(LIVE)) fs.unlinkSync(path.join(LIVE, f));
    const token = (await api('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } })).data.token;
    await api('/api/users', { method: 'POST', token, body: { username: 'cfgviewer2', password: 'view1234', role: 'viewer' } });
    const vtok = (await api('/api/auth/login', { method: 'POST', body: { username: 'cfgviewer2', password: 'view1234' } })).data.token;
    await api('/api/sites', { method: 'POST', token, body: { id: 'site-hq', name: 'HQ', createdAt: Date.now() } });
    const ssh = (await api('/api/discovery/credentials', { method: 'POST', token, body: { kind: 'ssh', name: 'lab-ssh', username: 'netops', params: { port: 2222 }, secret: { password: 'lab-pass' } } })).data.id;
    const mk = async (name, ip) => (await api('/api/discovery/targets', { method: 'POST', token, body: { name, mgmtIp: ip, driver: 'ios', siteId: 'site-hq', credentialId: ssh } })).data;
    const Database = require(process.env.TF_BACKEND + '/node_modules/better-sqlite3');
    const db = new Database(process.env.TF_BACKEND + '/database.db');
    col = spawn(process.env.TF_PY, ['-m', 'topoforge_collector', '--backend', BASE, '--workers', '2', '--poll', '0.5'], { cwd: process.env.TF_ROOT + '/collector', env: { ...process.env, TOPOFORGE_CONFIG_DIR: process.env.TF_CFG }, stdio: 'ignore' });
    for (let i = 0; i < 40; i++) { if ((await api('/api/discovery/status', { token })).data.configSupported) break; await sleep(500); }

    // two versions of ACC, one of DIST
    const ios = fs.readFileSync(path.join(REC, 'ios_running.txt'), 'utf8');
    let acc = await mk('ACC-FL2-01', '127.0.0.12');
    const dist = await mk('DIST-B1-01', '127.0.0.11');
    await backup(token, [acc.id, dist.id]);
    fs.writeFileSync(path.join(LIVE, '127.0.0.12.cfg'), ios.replace(' switchport access vlan 10', ' switchport access vlan 30'));
    await backup(token, [acc.id]);
    let s = (await api(`/api/configs/targets/${acc.id}/snapshots`, { token })).data;
    ok('live device: two versions, both kept (newest 10 always stay)', s.snapshots.length === 2 && s.snapshots.every((x) => x.expiresAt === null) && s.deleted === false && s.keepDays === 90 && s.keepMin === 10, s);

    // ---------------- delete the target: history stays
    const oldId = acc.id;
    await api(`/api/discovery/targets/${oldId}`, { method: 'DELETE', token });
    let t = (await api('/api/configs/targets?siteId=site-hq', { token })).data;
    const del = t.deleted.find((x) => x.targetId === oldId);
    ok('deleted device listed under Deleted devices', !t.targets.some((x) => x.targetId === oldId) && del && del.name === 'ACC-FL2-01' && del.versions === 2 && del.mgmtIp === '127.0.0.12', t.deleted);
    const lastSeen = db.prepare('SELECT MAX(last_seen_at) AS m FROM config_snapshots WHERE target_id = ?').get(oldId).m;
    ok('time left: all versions go 90 days after the last backup', near(del.purgeAt, lastSeen + 90 * DAY), [del.purgeAt, lastSeen]);
    s = (await api(`/api/configs/targets/${oldId}/snapshots`, { token })).data;
    ok('versions of a deleted device: deleted, purgeAt, no "kept" minimum', s.deleted === true && s.deletedAt && near(s.purgeAt, del.purgeAt) && s.snapshots.every((x) => x.expiresAt > Date.now()), s);
    const v = (await api(`/api/configs/snapshots/${s.snapshots[0].id}`, { token })).data;
    ok('view still works, secrets hidden', /switchport access vlan 30/.test(v.text) && !/HsrpKey2026/.test(v.text));
    const d = (await api(`/api/configs/diff?a=${s.snapshots[1].id}&b=${s.snapshots[0].id}`, { token })).data;
    ok('diff still works', d.added === 1 && d.removed === 1);
    const dl = await fetch(`${BASE}/api/configs/snapshots/${s.snapshots[0].id}/download`, { headers: { Authorization: `Bearer ${token}` } });
    ok('download still works, named after the device', dl.status === 200 && /ACC-FL2-01-/.test(dl.headers.get('content-disposition')));
    const b = await api('/api/configs/backup', { method: 'POST', token, body: { targetIds: [oldId] } });
    ok('no backup of a deleted device', b.data.queued === 0);

    // ---------------- Delete history: rules
    ok('Delete history: viewers refused', (await api(`/api/configs/deleted/${oldId}`, { method: 'DELETE', token: vtok })).status === 403);
    const live = await api(`/api/configs/deleted/${dist.id}`, { method: 'DELETE', token });
    ok('Delete history of a live target refused', live.status === 409 && /still a Discovery target/.test(live.data.error), live);

    // ---------------- a new target with the same name continues the history
    acc = await mk('  acc-fl2-01 ', '127.0.0.12');
    s = (await api(`/api/configs/targets/${acc.id}/snapshots`, { token })).data;
    t = (await api('/api/configs/targets?siteId=site-hq', { token })).data;
    ok('same name (case and spaces ignored): history continues under the new target', s.snapshots.length === 2 && !t.deleted.length && s.deleted === false, { n: s.snapshots.length, deleted: t.deleted });
    await backup(token, [acc.id]);
    s = (await api(`/api/configs/targets/${acc.id}/snapshots`, { token })).data;
    ok('next backup compares with the old history: unchanged, no new version', s.snapshots.length === 2 && s.snapshots[0].reads === 2, s.snapshots.map((x) => x.reads));
    let audit = JSON.stringify((await api('/api/audit-logs?limit=100', { token })).data);
    ok('audit log: history continued', audit.includes('CONFIG_HISTORY_CONTINUED'));

    // ---------------- Delete history of a deleted device
    await api(`/api/discovery/targets/${acc.id}`, { method: 'DELETE', token });
    const dh = await api(`/api/configs/deleted/${acc.id}`, { method: 'DELETE', token });
    t = (await api('/api/configs/targets?siteId=site-hq', { token })).data;
    ok('Delete history: versions and the deleted entry gone', dh.status === 200 && dh.data.versions === 2 && !t.deleted.length && db.prepare('SELECT COUNT(*) AS c FROM config_snapshots WHERE target_id = ?').get(acc.id).c === 0, dh.data);
    audit = JSON.stringify((await api('/api/audit-logs?limit=100', { token })).data);
    ok('audit log: history deleted, with the device name', /CONFIG_HISTORY_DELETED/.test(audit) && /acc-fl2-01/i.test(audit));

    // ---------------- retention removes a deleted device completely when its time is up
    await api(`/api/discovery/targets/${dist.id}`, { method: 'DELETE', token });
    db.prepare('UPDATE config_snapshots SET collected_at = ?, last_seen_at = ? WHERE target_id = ?').run(Date.now() - 40 * DAY, Date.now() - 40 * DAY, dist.id);
    t = (await api('/api/configs/targets?siteId=site-hq', { token })).data;
    ok('time left follows the retention setting', t.deleted.length === 1 && t.deleted[0].purgeAt > Date.now(), t.deleted);
    await api('/api/discovery/automation', { method: 'PUT', token, body: { configKeepDays: 30 } });
    t = (await api('/api/configs/targets?siteId=site-hq', { token })).data;
    ok('retention time up: the deleted device is removed completely (applied when the setting is saved)', !t.deleted.length && db.prepare('SELECT COUNT(*) AS c FROM config_snapshots WHERE target_id = ?').get(dist.id).c === 0 && !db.prepare('SELECT 1 FROM config_devices WHERE target_id = ?').get(dist.id), t.deleted);
  } catch (e) { fail++; console.log('ERROR', e); }
  if (col) col.kill('SIGTERM');
  try { for (const f of fs.readdirSync(LIVE)) fs.unlinkSync(path.join(LIVE, f)); } catch (_) { /* none */ }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
