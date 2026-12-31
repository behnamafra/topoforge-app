// @title 9.5.0: link traffic layer
// 9.5.0: link traffic layer
const BASE = 'http://127.0.0.1:3998', NB = 'http://127.0.0.1:8099', ZB = 'http://127.0.0.1:8098';
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  PASS ${n}`); } else { fail++; console.log(`  FAIL ${n} ${JSON.stringify(x).slice(0, 900)}`); } };
async function api(path, { method = 'GET', token, body } = {}) { const r = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); let d = {}; try { d = await r.json(); } catch (_) {} return { status: r.status, data: d }; }
const itemCalls = async () => (await fetch(ZB + '/__calls').then((r) => r.json())).filter((c) => c === 'item.get').length;
(async () => {
  try {
    const token = (await api('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } })).data.token;
    await api('/api/netbox/config', { method: 'POST', token, body: { url: NB, token: 'nb-test-token', autoSyncEnabled: false } });
    await api('/api/users', { method: 'POST', token, body: { username: 'viewer1', password: 'view1234', role: 'viewer' } });
    const vtok = (await api('/api/auth/login', { method: 'POST', body: { username: 'viewer1', password: 'view1234' } })).data.token;
    await api('/api/sites', { method: 'POST', token, body: { id: 'site-t', name: 'Traffic', createdAt: Date.now(), kind: 'custom' } });
    let t = await api('/api/zabbix/site/site-t/link-traffic', { token });
    ok('Zabbix not set up: configured false, no error', t.status === 200 && t.data.configured === false, t);
    await api('/api/zabbix/config', { method: 'POST', token, body: { url: 'http://127.0.0.1:8098', authMode: 'token', token: 'zbx-test', enabled: true } });
    const add = (await api('/api/sites/site-t/custom/devices', { method: 'POST', token, body: { deviceIds: [101, 201, 402] } })).data.added;
    const id = (nb) => add.find((n) => n.netboxDeviceId === nb).id;
    const D = id(101), A = id(201), S = id(402);
    const L = async (lid, body) => api('/api/links', { method: 'POST', token, body: { id: lid, siteId: 'site-t', ...body } });
    await L('l1', { sourceId: D, targetId: S, sourcePort: 'GigabitEthernet1/0/1', targetPort: 'ge-0/0/5' });
    await L('l2', { sourceId: S, targetId: D, sourcePort: 'ge-0/0/5', targetPort: 'Gi1/0/4' });
    await L('l3', { sourceId: A, targetId: S, sourcePort: 'eth0', targetPort: '', capacity: '10M' });
    await L('l4', { sourceId: D, targetId: A, sourcePort: 'TenGigabitEthernet1/1/1', targetPort: 'eth0' });
    await L('l5', { sourceId: D, targetId: S, type: 'port-channel', label: 'Po1', sourcePort: 'Gi1/0/1, Gi1/0/4', sourceMemberPorts: 'Gi1/0/1, Gi1/0/4' });
    await L('l6', { sourceId: D, targetId: A });
    await L('l7', { sourceId: D, targetId: S, sourcePort: 'Gi1/0/2' });
    const c0 = await itemCalls();
    t = await api('/api/zabbix/site/site-t/link-traffic', { token: vtok });
    const x = t.data.links || {};
    ok('viewers can read link traffic', t.status === 200 && t.data.configured, t.status);
    ok('one item.get for the whole site (2 hosts)', (await itemCalls()) - c0 === 1 && t.data.counts.hosts === 2 && t.data.counts.calls === 1, t.data.counts);
    ok('l1: source end, long port name, 45% ok', x.l1?.aToB === 120e6 && x.l1.bToA === 450e6 && x.l1.util === 45 && x.l1.level === 'ok', x.l1);
    ok('l2: device without Zabbix at the source, read from the target, 95% critical', x.l2?.from === 'target' && x.l2.aToB === 950e6 && x.l2.util === 95 && x.l2.level === 'critical', x.l2);
    ok('l3: no Zabbix speed, capacity 10M -> 50% warning', x.l3?.speedBps === 1e7 && x.l3.util === 50 && x.l3.level === 'warning', x.l3);
    ok('l4: TenGigabitEthernet1/1/1 = Te1/1/1, 23%', x.l4?.aToB === 1.1e9 && x.l4.util === 23, x.l4);
    ok('l5: Port-Channel sums members, member list for the tooltip', x.l5?.aToB === 220e6 && x.l5.bToA === 1400e6 && x.l5.speedBps === 2e9 && x.l5.util === 70 && x.l5.members.length === 2, x.l5);
    ok('l6 (no ports) has no traffic', !x.l6);
    ok('l7: interface down', x.l7?.level === 'down', x.l7);
    await api('/api/zabbix/site/site-t/link-traffic', { token });
    ok('cached: a second read within 30 s makes no Zabbix call', (await itemCalls()) - c0 === 1);
    // thresholds
    let th = await api('/api/zabbix/link-traffic/thresholds', { method: 'PUT', token: vtok, body: { warn: 40, crit: 70 } });
    ok('thresholds: admin only', th.status === 403, th.status);
    th = await api('/api/zabbix/link-traffic/thresholds', { method: 'PUT', token, body: { warn: 80, crit: 70 } });
    ok('thresholds: warn must be below crit', th.status === 400, th);
    th = await api('/api/zabbix/link-traffic/thresholds', { method: 'PUT', token, body: { warn: 40, crit: 70 } });
    ok('thresholds saved', th.status === 200 && th.data.warn === 40 && th.data.crit === 70, th);
    t = await api('/api/zabbix/site/site-t/link-traffic', { token });
    ok('new thresholds apply at once (cache cleared): l1 45% -> warning, l5 70% -> critical', t.data.links.l1.level === 'warning' && t.data.links.l5.level === 'critical' && t.data.thresholds.warn === 40, { l1: t.data.links.l1, l5: t.data.links.l5 });
    const nf = await api('/api/zabbix/site/nope/link-traffic', { token });
    ok('unknown site 404', nf.status === 404, nf.status);
    const na = await api('/api/zabbix/site/site-t/link-traffic');
    ok('needs sign-in', na.status === 401, na.status);
  } catch (e) { fail++; console.log('ERROR', e); }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
