// @title 9.1.0: device panel (Zabbix health/problems/history, details) — viewers too
// 9.1.0: device panel (Zabbix health/problems/history, details) — viewers too
const BASE = 'http://127.0.0.1:3998', NB = 'http://127.0.0.1:8099';
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  PASS ${n}`); } else { fail++; console.log(`  FAIL ${n} ${JSON.stringify(x).slice(0, 700)}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, { method = 'GET', token, body } = {}) { const r = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); let d = {}; try { d = await r.json(); } catch (_) {} return { status: r.status, data: d }; }
(async () => {
  try {
    const token = (await api('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } })).data.token;
    await api('/api/netbox/config', { method: 'POST', token, body: { url: NB, token: 'nb-test-token', autoSyncEnabled: false } });
    await api('/api/sites', { method: 'POST', token, body: { id: 'site-hq', name: 'HQ', createdAt: Date.now(), netboxSiteSlug: 'hq', netboxSiteId: 7 } });
    await api('/api/netbox/sync-site/site-hq', { method: 'POST', token });
    await api('/api/users', { method: 'POST', token, body: { username: 'viewer1', password: 'view1234', role: 'viewer' } });
    const vtok = (await api('/api/auth/login', { method: 'POST', body: { username: 'viewer1', password: 'view1234' } })).data.token;
    const nodes = (await api('/api/nodes', { token })).data;
    const dist = nodes.find((n) => n.name === 'DIST-B1-01'), acc = nodes.find((n) => n.name === 'ACC-FL2-01'), fw = nodes.find((n) => n.name === 'FW-DC-01');

    let h = (await api(`/api/zabbix/node/${dist.id}/health`, { token: vtok })).data;
    ok('Zabbix not set up -> configured:false (viewer can ask)', h.configured === false, h);
    await api('/api/zabbix/config', { method: 'POST', token, body: { url: 'http://127.0.0.1:8098', authMode: 'token', token: 'zbx-test', enabled: true } });

    h = (await api(`/api/zabbix/node/${dist.id}/health`, { token: vtok })).data;
    ok('matched (Zabbix sync or by IP)', h.matched && h.host.availability === 'up', h);
    ok('CPU = busiest of 2', h.cpu?.value === 61 && h.cpu.count === 2 && h.cpu.units === '%', h.cpu);
    ok('memory, hottest sensor, uptime', h.memory?.value === 48.2 && h.temperature?.value === 47 && h.temperature.count === 2 && h.uptimeSec === 12 * 86400 + 3 * 3600, h);
    ok('ICMP: up, latency in ms, loss', h.reachable === true && Math.abs(h.latency.value - 4.2) < 1e-9 && h.latency.units === 'ms' && h.loss.value === 0, { r: h.reachable, l: h.latency, loss: h.loss });
    ok('problems: worst first, severity labels', h.problems.length === 2 && h.problems[0].id === '902' && h.problems[0].severityLabel === 'High' && h.problems[0].acknowledged === true, h.problems);
    ok('inventory from Zabbix + links to the Zabbix web UI', h.inventory.serial === 'ZBXSERIAL1' && /zabbix\.php\?action=latest\.view&hostids%5B%5D=10101/.test(h.links.latest), { inv: h.inventory, links: h.links });
    ok('interface traffic items not taken as metrics', !JSON.stringify(h).includes('Bits received'));

    const a = (await api(`/api/zabbix/node/${acc.id}/health`, { token })).data;
    ok('custom template: CPU found by tag component:cpu; matched by name; unavailable', a.matched && /name/.test(a.matchedBy) && a.cpu?.value === 12 && a.memory === null && a.host.availability === 'down' && /Timeout/.test(a.host.interfaceError), a);
    // a node the Zabbix sync did not match, found on demand by IP
    const srx = nodes.find((n) => n.name === 'SRX-OLD-SPARE');
    await fetch(BASE + `/api/nodes/${srx.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ name: srx.name, type: srx.type, url: srx.url || '', description: 'mgmt 127.0.0.11' }) });
    const sx = (await api(`/api/zabbix/node/${srx.id}/health`, { token })).data;
    ok('not matched by the sync -> found by IP on demand', sx.matched && /ip 127\.0\.0\.11/.test(sx.matchedBy), sx);
    const f = (await api(`/api/zabbix/node/${fw.id}/health`, { token })).data;
    ok('not in Zabbix -> matched:false with the reason', f.configured && !f.matched && /No Zabbix host/.test(f.reason), f);

    let hs = (await api(`/api/zabbix/node/${dist.id}/history?metric=cpu&range=1h`, { token: vtok })).data;
    ok('history 1h: two CPU lines, busiest first, <= 240 points', hs.series.length === 2 && hs.series[0].itemid === '2' && hs.series[0].points.length > 30 && hs.series[0].points.length <= 240 && hs.units === '%', { n: hs.series?.length, p: hs.series?.[0]?.points.length });
    hs = (await api(`/api/zabbix/node/${dist.id}/history?metric=memory&range=24h`, { token })).data;
    ok('history 24h: bucketed to <= 240 points with min/max', hs.series[0].points.length <= 240 && hs.series[0].points.length > 200 && hs.series[0].points.every((p) => p[2] <= p[1] && p[1] <= p[3]), hs.series?.[0]?.points.length);
    hs = (await api(`/api/zabbix/node/${dist.id}/history?metric=latency&range=7d`, { token })).data;
    ok('history 7d: from trends, latency in ms', hs.series[0].points.length >= 160 && hs.series[0].points.length <= 170 && hs.units === 'ms' && hs.series[0].points[0][1] > 1000, { n: hs.series?.[0]?.points.length, p0: hs.series?.[0]?.points[0] });
    const bad = await api(`/api/zabbix/node/${dist.id}/history?metric=disk&range=1h`, { token });
    ok('unknown metric refused', bad.status === 400, bad);
    const bad2 = await api(`/api/zabbix/node/${dist.id}/history?metric=cpu&range=1y`, { token });
    ok('unknown range refused', bad2.status === 400, bad2);
    const calls0 = (await fetch('http://127.0.0.1:8098/__calls').then((r) => r.json())).length;
    await api(`/api/zabbix/node/${dist.id}/health`, { token });
    const calls1 = (await fetch('http://127.0.0.1:8098/__calls').then((r) => r.json())).length;
    ok('health cached (no new Zabbix calls within 15 s)', calls1 === calls0, { calls0, calls1 });

    const d = (await api(`/api/nodes/${dist.id}/details`, { token: vtok })).data;
    ok('details for a viewer: NetBox link, site, neighbors', d.netbox?.url === `${NB}/dcim/devices/101/` && d.site?.name === 'HQ' && Array.isArray(d.neighbors), d);
    const nf = await api('/api/nodes/nope/details', { token });
    ok('unknown device -> 404', nf.status === 404);
    const noauth = await api(`/api/zabbix/node/${dist.id}/health`);
    ok('needs sign-in', noauth.status === 401, noauth.status);
  } catch (e) { fail++; console.log('ERROR', e); }
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
