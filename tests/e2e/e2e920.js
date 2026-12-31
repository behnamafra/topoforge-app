// @title 9.2.0: device panel interfaces + links
// 9.2.0: device panel interfaces + links
const BASE = 'http://127.0.0.1:3998', NB = 'http://127.0.0.1:8099';
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  PASS ${n}`); } else { fail++; console.log(`  FAIL ${n} ${JSON.stringify(x).slice(0, 700)}`); } };
async function api(path, { method = 'GET', token, body } = {}) { const r = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); let d = {}; try { d = await r.json(); } catch (_) {} return { status: r.status, data: d }; }
(async () => {
  try {
    const token = (await api('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } })).data.token;
    await api('/api/netbox/config', { method: 'POST', token, body: { url: NB, token: 'nb-test-token', autoSyncEnabled: false } });
    await api('/api/sites', { method: 'POST', token, body: { id: 'site-hq', name: 'HQ', createdAt: Date.now(), netboxSiteSlug: 'hq', netboxSiteId: 7 } });
    await api('/api/netbox/sync-site/site-hq', { method: 'POST', token });
    await api('/api/users', { method: 'POST', token, body: { username: 'viewer1', password: 'view1234', role: 'viewer' } });
    const vtok = (await api('/api/auth/login', { method: 'POST', body: { username: 'viewer1', password: 'view1234' } })).data.token;
    await api('/api/zabbix/config', { method: 'POST', token, body: { url: 'http://127.0.0.1:8098', authMode: 'token', token: 'zbx-test', enabled: true } });
    const nodes = (await api('/api/nodes', { token })).data;
    const dist = nodes.find((n) => n.name === 'DIST-B1-01'), acc = nodes.find((n) => n.name === 'ACC-FL2-01'), n9k = nodes.find((n) => n.name === 'N9K-CORE-01');
    await api('/api/links', { method: 'POST', token, body: { id: 'l-up', siteId: 'site-hq', sourceId: dist.id, targetId: n9k.id, sourcePort: 'GigabitEthernet1/0/1', targetPort: 'Ethernet1/1', capacity: '1G' } });
    await api('/api/links', { method: 'POST', token, body: { id: 'l-acc', siteId: 'site-hq', sourceId: acc.id, targetId: dist.id, sourcePort: 'eth0', targetPort: 'TenGigabitEthernet1/1/1', type: 'port-channel' } });

    const f = (await api(`/api/zabbix/node/${dist.id}/interfaces`, { token: vtok })).data;
    const names = f.interfaces.map((i) => i.name);
    // the shared fake Zabbix also has Gi1/0/4 (busy, used by the link traffic test): order is checked without it
    const core = names.filter((n) => n !== 'Gi1/0/4');
    ok('interfaces grouped by the "interface" tag, busiest first', f.matched && core.join(',') === 'Te1/1/1,Gi1/0/1,Gi1/0/3,Gi1/0/2' && names.indexOf('Gi1/0/4') === 1, names);
    const byName = (n) => f.interfaces.find((i) => i.name === n);
    const te = byName('Te1/1/1'), gi1 = byName('Gi1/0/1'), gi2 = byName('Gi1/0/2');
    ok('rates, speed, utilisation of the busiest direction', te.inBps === 2.3e9 && te.outBps === 1.1e9 && te.speedBps === 10e9 && te.util === 23, te);
    ok('alias from the description tag, errors/s', gi1.alias === 'Uplink to core' && gi1.inErrors === 0.5 && gi1.status === 'up' && gi1.util === 45, gi1);
    ok('oper status down', gi2.status === 'down' && gi2.inBps === 0, gi2);
    const a = (await api(`/api/zabbix/node/${acc.id}/interfaces`, { token })).data;
    ok('agent keys without tags: grouped by key argument, name from the key', a.interfaces.length === 1 && a.interfaces[0].name === 'eth0' && a.interfaces[0].inBps === 5e6 && a.interfaces[0].status === null && a.interfaces[0].util === null, a.interfaces);
    const h = (await api(`/api/zabbix/node/${dist.id}/interface-history?key=${encodeURIComponent(gi1.key)}&range=24h`, { token: vtok })).data;
    ok('interface history: In and Out lines in bps, <= 240 points', h.series.length === 2 && h.series[0].name === 'In' && h.series[1].name === 'Out' && h.units === 'bps' && h.speedBps === 1e9 && h.series[0].points.length <= 240 && h.series[0].points.length > 200, { n: h.series?.length, names: h.series?.map((s) => s.name), p: h.series?.[0]?.points.length });
    const h7 = (await api(`/api/zabbix/node/${dist.id}/interface-history?key=${encodeURIComponent(te.key)}&range=7d`, { token })).data;
    ok('7 days from trends', h7.series[0].points.length >= 160, h7.series?.[0]?.points.length);
    const nf = await api(`/api/zabbix/node/${dist.id}/interface-history?key=nope&range=1h`, { token });
    ok('unknown interface -> 404', nf.status === 404, nf);
    const d = (await api(`/api/nodes/${dist.id}/details`, { token: vtok })).data;
    const up = d.neighbors.find((x) => x.linkId === 'l-up'), lag = d.neighbors.find((x) => x.linkId === 'l-acc');
    ok('links: both directions, local port on this side, LAG flag', up.localPort === 'GigabitEthernet1/0/1' && up.remotePort === 'Ethernet1/1' && up.name === 'N9K-CORE-01' && lag.localPort === 'TenGigabitEthernet1/1/1' && lag.remotePort === 'eth0' && lag.lag === true, d.neighbors);
  } catch (e) { fail++; console.log('ERROR', e); }
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
