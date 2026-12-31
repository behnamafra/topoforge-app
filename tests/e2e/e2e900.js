// @title Phase 6 (9.0.0): site schedules, alerts, automation settings
// @needs collector
// Phase 6 (9.0.0): site schedules, alerts, automation settings
const { spawn } = require('child_process');
const Database = require(process.env.TF_BACKEND + '/node_modules/better-sqlite3');
const BASE = 'http://127.0.0.1:3998', NB = 'http://127.0.0.1:8099';
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  PASS ${n}`); } else { fail++; console.log(`  FAIL ${n} ${JSON.stringify(x).slice(0, 900)}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, { method = 'GET', token, body } = {}) {
  const r = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let data = {}; try { data = await r.json(); } catch (_) {}
  return { status: r.status, data };
}
const db = new Database(process.env.TF_BACKEND + '/database.db');
db.pragma('busy_timeout = 5000');
async function waitSched(token, siteId, after, pred = (r) => r && !['reading', 'applying', 'refreshing'].includes(r.status)) {
  for (let i = 0; i < 300; i++) {
    const h = (await api(`/api/discovery/schedules/${siteId}/history`, { token })).data;
    const r = h.find((x) => x.createdAt >= after);
    if (pred(r)) return r;
    await sleep(400);
  }
  return null;
}
(async () => {
  let col;
  try {
    const token = (await api('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } })).data.token;
    await api('/api/netbox/config', { method: 'POST', token, body: { url: NB, token: 'nb-test-token', autoSyncEnabled: false } });
    await api('/api/sites', { method: 'POST', token, body: { id: 'site-hq', name: 'HQ', createdAt: Date.now(), netboxSiteSlug: 'hq', netboxSiteId: 7 } });
    await api('/api/sites', { method: 'POST', token, body: { id: 'site-empty', name: 'Empty', createdAt: Date.now() } });
    await api('/api/netbox/sync-site/site-hq', { method: 'POST', token });
    const ssh = (await api('/api/discovery/credentials', { method: 'POST', token, body: { kind: 'ssh', name: 'lab-ssh', username: 'netops', params: { port: 2222 }, secret: { password: 'lab-pass' } } })).data.id;
    const dist = (await api('/api/discovery/targets', { method: 'POST', token, body: { name: 'DIST-B1-01', mgmtIp: '127.0.0.11', driver: 'ios', siteId: 'site-hq', credentialId: ssh, netboxDeviceId: 101 } })).data;
    const acc = (await api('/api/discovery/targets', { method: 'POST', token, body: { name: 'ACC-FL2-01', mgmtIp: '127.0.0.99', driver: 'ios', siteId: 'site-hq', credentialId: ssh, netboxDeviceId: 201 } })).data;
    await api('/api/discovery/policies', { method: 'PUT', token, body: { writeEnabled: true, policies: { iface_description: 'auto' } } });

    let list = (await api('/api/discovery/schedules', { token })).data;
    const hq = list.schedules.find((s) => s.siteId === 'site-hq');
    ok('schedules list: every site, off by default, targets counted, time zone', list.schedules.length === 2 && !hq.enabled && hq.targets === 2 && hq.readyTargets === 2 && list.timeZone, list);
    let bad = await api('/api/discovery/schedules/site-hq', { method: 'PUT', token, body: { enabled: true, mode: 'daily', time: '25:00' } });
    ok('bad time refused', bad.status === 400 && /HH:MM/.test(bad.data.error), bad);
    bad = await api('/api/discovery/schedules/site-hq', { method: 'PUT', token, body: { enabled: true, mode: 'weekly', time: '01:00', weekdays: [] } });
    ok('weekly without days refused', bad.status === 400, bad);
    const t0 = Date.now();
    const iv = (await api('/api/discovery/schedules/site-hq', { method: 'PUT', token, body: { enabled: true, mode: 'interval', intervalHours: 6, writeAuto: true } })).data;
    ok('interval saved, next run in 6 h', iv.enabled && iv.mode === 'interval' && Math.abs(iv.nextRunAt - (t0 + 6 * 3600e3)) < 5000 && iv.description === 'every 6 h', iv);

    // no collector: the due schedule is skipped with an alert
    const t1 = Date.now();
    db.prepare("UPDATE discovery_schedules SET next_run_at = ? WHERE site_id = 'site-hq'").run(Date.now() - 1000);
    const sk = await waitSched(token, 'site-hq', t1);
    ok('due without a collector -> skipped', sk?.status === 'skipped' && /collector/.test(sk.error) && sk.trigger === 'schedule', sk);
    let alerts = (await api('/api/discovery/alerts', { token })).data;
    ok('schedule alert raised', alerts.some((a) => a.kind === 'schedule' && a.siteId === 'site-hq' && a.siteName === 'HQ'), alerts);
    const nextAfter = (await api('/api/discovery/schedules', { token })).data.schedules.find((s) => s.siteId === 'site-hq').nextRunAt;
    ok('next run planned again after the due one', nextAfter > Date.now() + 5 * 3600e3, nextAfter);
    const rn = await api('/api/discovery/schedules/site-hq/run', { method: 'POST', token });
    ok('Run now without a collector -> 409', rn.status === 409, rn);

    col = spawn(process.env.TF_PY, ['-m', 'topoforge_collector', '--backend', BASE, '--workers', '2', '--poll', '0.5'], { cwd: process.env.TF_ROOT + '/collector', env: { ...process.env, TOPOFORGE_CONFIG_DIR: process.env.TF_CFG }, stdio: 'ignore' });
    await sleep(2500);

    // due again -> scheduled pipeline
    const t2 = Date.now();
    db.prepare("UPDATE discovery_schedules SET next_run_at = ? WHERE site_id = 'site-hq'").run(Date.now() - 1000);
    const r1 = await waitSched(token, 'site-hq', t2);
    console.log('    ', JSON.stringify(r1));
    ok('scheduled run: 1 read, 1 failed, automatic changes written, rest to review', r1?.status === 'done' && r1.readOk === 1 && r1.readFailed === 1 && r1.applied > 0 && r1.toReview > 0 && r1.trigger === 'schedule', r1);
    const run = (await api(`/api/discovery/runs/${r1.runId}`, { token })).data;
    ok('inventory run requested by "schedule"', run.requestedBy === 'schedule' && run.scope === 'site', run);
    const cs = (await api(`/api/discovery/changesets/${r1.changesetId}`, { token })).data;
    ok('only automatic changes applied', cs.changes.filter((c) => c.status === 'applied').every((c) => c.policy === 'auto') && cs.changes.some((c) => c.status === 'pending'), cs.status);
    const ss = (await api('/api/sites/sync-status?siteId=site-hq', { token })).data;
    ok('topology updated after the scheduled read', ss.trigger === 'schedule' && ss.ok && ss.lastAt >= t2, ss);
    alerts = (await api('/api/discovery/alerts', { token })).data;
    const rf = alerts.find((a) => a.kind === 'read_failed');
    ok('read_failed alert for ACC (error), with the collector error', rf && rf.targetId === acc.id && rf.severity === 'error' && rf.detail && rf.targetName === 'ACC-FL2-01', alerts);
    ok('review alert with the count', alerts.some((a) => a.kind === 'review' && a.count === r1.toReview && a.severity === 'info'), alerts);
    ok('schedule alert resolved by the good run', !alerts.some((a) => a.kind === 'schedule' && a.siteId === 'site-hq'), alerts.map((a) => a.kind));
    const act = (await api('/api/discovery/activity', { token })).data;
    ok('activity lists the scheduled run', act.scheduleRuns.some((s) => s.id === r1.id && s.siteName === 'HQ'), act.scheduleRuns);

    // acknowledge, then it fails again -> back
    let sum = (await api('/api/discovery/alerts/summary', { token })).data;
    const open0 = sum.open;
    sum = (await api(`/api/discovery/alerts/${rf.id}/ack`, { method: 'POST', token })).data;
    ok('ack lowers the open count', sum.open === open0 - 1 && sum.acknowledged >= 1, sum);
    // the change set of the first run is partial (not open): run again
    const t3 = Date.now();
    const rn2 = await api('/api/discovery/schedules/site-hq/run', { method: 'POST', token });
    ok('Run now starts a run', rn2.status === 200 && rn2.data.trigger === 'manual:admin', rn2);
    const again = await api('/api/discovery/schedules/site-hq/run', { method: 'POST', token });
    ok('second Run now while running -> 409', again.status === 409, again.status);
    const r2 = await waitSched(token, 'site-hq', t3);
    ok('manual run done', r2?.status === 'done', r2);
    alerts = (await api('/api/discovery/alerts?status=all', { token })).data;
    const rf2 = alerts.find((a) => a.id === rf.id);
    ok('failed again (Run now reads as "schedule") -> count 2, open again', rf2.count === 2 && rf2.status === 'open', rf2);

    // a set an earlier scheduled run left (nobody decided in it) does not block the next run
    const t3b = Date.now();
    await api('/api/discovery/schedules/site-hq/run', { method: 'POST', token });
    const r3 = await waitSched(token, 'site-hq', t3b);
    const prev = (await api(`/api/discovery/changesets/${r2.changesetId}`, { token })).data;
    ok('next scheduled run replaces the untouched set of the previous one', r3?.status === 'done' && !r3.warn && prev.status === 'discarded' && r3.changesetId !== r2.changesetId, { r3, prev: prev.status });
    // a person decided something: that set stays and blocks writing, with the reason
    const cs3 = (await api(`/api/discovery/changesets/${r3.changesetId}`, { token })).data;
    const pend3 = cs3.changes.find((c) => c.status === 'pending');
    await api(`/api/discovery/changesets/${r3.changesetId}/decide`, { method: 'POST', token, body: { ids: [pend3.id], decision: 'reject' } });
    const t3c = Date.now();
    await api('/api/discovery/schedules/site-hq/run', { method: 'POST', token });
    const r4 = await waitSched(token, 'site-hq', t3c);
    const kept = (await api(`/api/discovery/changesets/${r3.changesetId}`, { token })).data;
    ok('set with a person\'s decision is kept; run says why nothing was written', kept.status !== 'discarded' && (r4.applied === 0) && (kept.status === 'partial' || /change set is open/.test(r4.warn)), { kept: kept.status, r4 });
    await api(`/api/discovery/changesets/${r3.changesetId}/discard`, { method: 'POST', token }).catch(() => {});

    // stale
    await api('/api/discovery/automation', { method: 'PUT', token, body: { staleDays: 1 } });
    const badCfg = await api('/api/discovery/automation', { method: 'PUT', token, body: { staleDays: 0 } });
    ok('stale days out of range refused', badCfg.status === 400, badCfg);
    db.prepare('UPDATE discovery_targets SET last_seen_at = ? WHERE id = ?').run(Date.now() - 3 * 86400e3, dist.id);
    db.prepare('UPDATE discovery_targets SET created_at = ? WHERE id = ?').run(Date.now() - 5 * 86400e3, acc.id);
    await api('/api/discovery/alerts/check', { method: 'POST', token });
    alerts = (await api('/api/discovery/alerts', { token })).data;
    ok('stale: DIST not read for 3 days, ACC never read', alerts.some((a) => a.kind === 'stale' && a.targetId === dist.id && /3 days/.test(a.title)) && alerts.some((a) => a.kind === 'stale' && a.targetId === acc.id && /never read/.test(a.title)), alerts.filter((a) => a.kind === 'stale').map((a) => a.title));
    ok('new devices alert from the neighbours found', alerts.some((a) => a.kind === 'new_devices' && a.count > 0), alerts.map((a) => a.kind));
    // a good read clears DIST's stale alert
    const tr = (await api('/api/discovery/runs', { method: 'POST', token, body: { scope: 'target', targetId: dist.id } })).data;
    for (let i = 0; i < 100; i++) { if ((await api(`/api/discovery/runs/${tr.id}`, { token })).data.status !== 'running') break; await sleep(300); }
    alerts = (await api('/api/discovery/alerts', { token })).data;
    ok('good read resolves the stale alert', !alerts.some((a) => a.kind === 'stale' && a.targetId === dist.id) && alerts.some((a) => a.kind === 'stale' && a.targetId === acc.id), alerts.filter((a) => a.kind === 'stale').map((a) => a.title));
    const resolved = (await api('/api/discovery/alerts?status=resolved', { token })).data;
    ok('resolved list keeps it', resolved.some((a) => a.kind === 'stale' && a.targetId === dist.id && a.resolvedAt), resolved.map((a) => a.kind));

    // site without targets: skipped with an alert; missed run far in the past: skipped, not run
    await api('/api/discovery/schedules/site-empty', { method: 'PUT', token, body: { enabled: true, mode: 'daily', time: '03:00' } });
    const t4 = Date.now();
    db.prepare("UPDATE discovery_schedules SET next_run_at = ? WHERE site_id = 'site-empty'").run(Date.now() - 1000);
    const e1 = await waitSched(token, 'site-empty', t4);
    ok('site without targets -> skipped', e1?.status === 'skipped' && /No targets/.test(e1.error), e1);
    const t5 = Date.now();
    db.prepare("UPDATE discovery_schedules SET next_run_at = ? WHERE site_id = 'site-hq'").run(Date.now() - 20 * 3600e3);
    const m1 = await waitSched(token, 'site-hq', t5);
    ok('run missed by 20 h -> recorded as missed, not run', m1?.status === 'skipped' && /Missed/.test(m1.error) && !m1.runId, m1);
    const off = (await api('/api/discovery/schedules/site-empty', { method: 'PUT', token, body: { enabled: false } })).data;
    alerts = (await api('/api/discovery/alerts', { token })).data;
    ok('turning a schedule off clears its alert and next run', !off.enabled && off.nextRunAt === null && !alerts.some((a) => a.kind === 'schedule' && a.siteId === 'site-empty'), off);
    const all = (await api('/api/discovery/alerts/ack-all', { method: 'POST', token })).data;
    ok('acknowledge all', all.open === 0, all);
  } catch (e) { fail++; console.log('ERROR', e); }
  if (col) col.kill('SIGTERM');
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
