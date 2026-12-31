// @title 8.4.0: last topology update per site + "Read device now" / "Refresh from NetBox"
// @needs collector
// 8.4.0: last topology update per site + "Read device now" / "Refresh from NetBox"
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
async function waitRead(token, id) {
  for (let i = 0; i < 300; i++) {
    const d = (await api(`/api/discovery/device-reads/${id}`, { token })).data;
    if (['done', 'failed'].includes(d.status)) return d;
    await sleep(300);
  }
  return null;
}
(async () => {
  let col;
  try {
    const token = (await api('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } })).data.token;
    await api('/api/netbox/config', { method: 'POST', token, body: { url: NB, token: 'nb-test-token', autoSyncEnabled: false } });
    await api('/api/sites', { method: 'POST', token, body: { id: 'site-hq', name: 'HQ', createdAt: Date.now(), netboxSiteSlug: 'hq', netboxSiteId: 7 } });
    await api('/api/users', { method: 'POST', token, body: { username: 'viewer1', password: 'view1234', role: 'viewer' } });
    const vtok = (await api('/api/auth/login', { method: 'POST', body: { username: 'viewer1', password: 'view1234' } })).data.token;

    let st = (await api('/api/sites/sync-status?siteId=site-hq', { token: vtok })).data;
    ok('viewer can read status; never synced yet', st.lastAt === null && st.auto && st.auto.enabled === false, st);

    const s1 = await api('/api/netbox/sync-site/site-hq', { method: 'POST', token });
    ok('manual sync ok', s1.status === 200 && s1.data.nodes.length > 0, s1.status);
    st = (await api('/api/sites/sync-status?siteId=site-hq', { token })).data;
    ok('status: ok, manual, by admin, devices added', st.ok === true && st.trigger === 'manual' && st.by === 'admin' && st.summary.nodes.added === s1.data.nodes.length && st.lastOkAt === st.lastAt && st.durationMs >= 0, st);
    await sleep(20);
    await api('/api/netbox/sync-site/site-hq', { method: 'POST', token });
    st = (await api('/api/sites/sync-status?siteId=site-hq', { token })).data;
    ok('second sync: no changes', st.summary.nodes.added === 0 && st.summary.nodes.updated === 0 && st.summary.nodes.removed === 0 && st.summary.links.added === 0, st.summary);
    const goodAt = st.lastOkAt;

    await nb('/__fail?method=GET&path=/api/dcim/devices/&count=1&code=500');
    const s3 = await api('/api/netbox/sync-site/site-hq', { method: 'POST', token });
    st = (await api('/api/sites/sync-status?siteId=site-hq', { token })).data;
    ok('failed sync recorded; last good time kept', s3.status >= 400 && st.ok === false && st.error && st.lastOkAt === goodAt && st.lastAt > goodAt, st);
    const act = (await api('/api/discovery/activity', { token })).data;
    ok('activity lists the site syncs (manual + failed)', (act.siteSyncs || []).some((s) => s.siteId === 'site-hq' && s.ok === false && s.siteName === 'HQ'), act.siteSyncs);
    await sleep(100);
    await api('/api/netbox/sync-site/site-hq', { method: 'POST', token });

    const nodes = (await api('/api/nodes', { token })).data;
    const dist = nodes.find((n) => n.name === 'DIST-B1-01');
    const srx = nodes.find((n) => n.name === 'SRX-EDGE-01');
    const rn = await api(`/api/netbox/sync-node/${dist.id}`, { method: 'POST', token });
    st = (await api('/api/sites/sync-status?siteId=site-hq', { token })).data;
    ok('refresh from NetBox on a device', rn.status === 200 && rn.data.node?.id === dist.id && st.trigger === 'device' && st.device === 'DIST-B1-01' && st.ok, { s: rn.status, st });
    const rv = await api(`/api/netbox/sync-node/${dist.id}`, { method: 'POST', token: vtok });
    ok('viewer cannot refresh', rv.status === 403, rv.status);

    // Read device now
    const ssh = (await api('/api/discovery/credentials', { method: 'POST', token, body: { kind: 'ssh', name: 'lab-ssh', username: 'netops', params: { port: 2222 }, secret: { password: 'lab-pass' } } })).data.id;
    await api('/api/discovery/targets', { method: 'POST', token, body: { name: 'DIST-B1-01', mgmtIp: '127.0.0.11', driver: 'ios', siteId: 'site-hq', credentialId: ssh, netboxDeviceId: 101 } });
    const noTarget = await api('/api/discovery/device-reads', { method: 'POST', token, body: { nodeId: srx.id } });
    ok('device without a target -> clear 404', noTarget.status === 404 && /not a Device Discovery target/.test(noTarget.data.error), noTarget);
    const noCol = await api('/api/discovery/device-reads', { method: 'POST', token, body: { nodeId: dist.id } });
    ok('no collector online -> 409', noCol.status === 409 && /No collector/.test(noCol.data.error), noCol);
    const viewerRead = await api('/api/discovery/device-reads', { method: 'POST', token: vtok, body: { nodeId: dist.id } });
    ok('viewer cannot read a device', viewerRead.status === 403, viewerRead.status);

    await api('/api/discovery/policies', { method: 'PUT', token, body: { writeEnabled: true, policies: { iface_description: 'auto' } } });
    col = spawn(process.env.TF_PY, ['-m', 'topoforge_collector', '--backend', BASE, '--workers', '2', '--poll', '0.5'], { cwd: process.env.TF_ROOT + '/collector', env: { ...process.env, TOPOFORGE_CONFIG_DIR: process.env.TF_CFG }, stdio: 'ignore' });
    await sleep(2500);
    const r1 = await api('/api/discovery/device-reads', { method: 'POST', token, body: { nodeId: dist.id } });
    ok('read started', r1.status === 200 && r1.data.status === 'reading' && r1.data.runId, r1);
    const again = await api('/api/discovery/device-reads', { method: 'POST', token, body: { nodeId: dist.id } });
    ok('second click while reading -> same read', again.data.id === r1.data.id && again.data.already === true, again.data);
    const d1 = await waitRead(token, r1.data.id);
    console.log('    ', JSON.stringify({ status: d1?.status, applied: d1?.applied, toReview: d1?.toReview, warn: d1?.warn, error: d1?.error }));
    ok('read done: automatic changes written, the rest left to review', d1?.status === 'done' && d1.applied > 0 && d1.toReview > 0 && d1.changesetId, d1);
    const cs = (await api(`/api/discovery/changesets/${d1.changesetId}`, { token })).data;
    ok('change set partial: only auto changes applied', cs.status === 'partial' && cs.changes.filter((c) => c.status === 'applied').every((c) => c.policy === 'auto'), { status: cs.status });
    const st2 = (await api('/api/sites/sync-status?siteId=site-hq', { token })).data;
    ok('topology refreshed after the read', st2.trigger === 'read' && st2.device === 'DIST-B1-01' && st2.ok && st2.lastAt >= d1.createdAt, st2);
    const act2 = (await api('/api/discovery/activity', { token })).data;
    ok('activity: the read is listed; the refresh after it is not listed twice', act2.deviceReads.some((d) => d.id === r1.data.id) && !act2.siteSyncs.some((s) => s.trigger === 'read'), act2.siteSyncs);

    // a change set is open now (the one above is partial, not draft) -> make a draft by hand, then read again
    const runs = (await api('/api/discovery/runs', { token })).data;
    await api('/api/discovery/changesets', { method: 'POST', token, body: { runId: runs[0].id } });
    const r2 = await api('/api/discovery/device-reads', { method: 'POST', token, body: { nodeId: dist.id } });
    const d2 = await waitRead(token, r2.data.id);
    ok('open change set -> nothing written, says why', d2?.status === 'done' && d2.applied === 0 && /change set is open/.test(d2.warn), d2);

    // device that cannot be read
    const acc = nodes.find((n) => n.name === 'ACC-FL2-01');
    await api('/api/discovery/targets', { method: 'POST', token, body: { name: 'ACC-FL2-01', mgmtIp: '127.0.0.99', driver: 'ios', siteId: 'site-hq', credentialId: ssh, netboxDeviceId: 201 } });
    const r3 = await api('/api/discovery/device-reads', { method: 'POST', token, body: { nodeId: acc.id } });
    const d3 = await waitRead(token, r3.data.id);
    ok('unreachable device -> failed with the collector error', d3?.status === 'failed' && d3.error && d3.error.length > 5, d3);
  } catch (e) { fail++; console.log('ERROR', e); }
  if (col) col.kill('SIGTERM');
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
