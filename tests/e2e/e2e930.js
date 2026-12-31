// @title 9.3.0: item mapping per template, item browser, acknowledge
// 9.3.0: item mapping per template, item browser, acknowledge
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
    const dist = nodes.find((n) => n.name === 'DIST-B1-01'), acc = nodes.find((n) => n.name === 'ACC-FL2-01');

    let a = (await api(`/api/zabbix/node/${acc.id}/health`, { token })).data;
    ok('before mapping: ACC memory/temperature unknown, templates listed', a.memory === null && a.temperature === null && a.templates.join() === 'Custom Linux', { m: a.memory, t: a.temperature, tpl: a.templates });
    const v = await api('/api/zabbix/panel-items', { token: vtok });
    ok('mapping is admin only', v.status === 403, v.status);
    let bad = await api('/api/zabbix/panel-items', { method: 'PUT', token, body: { rules: [{ template: '', metric: 'disk', key: 'x' }] } });
    ok('bad metric refused', bad.status === 400 && /metric/.test(bad.data.error), bad);
    bad = await api('/api/zabbix/panel-items', { method: 'PUT', token, body: { rules: [{ template: '', metric: 'cpu', key: '' }] } });
    ok('empty key refused', bad.status === 400, bad);
    const br = (await api(`/api/zabbix/node/${acc.id}/items?q=custom`, { token })).data;
    ok('item browser: numeric items, templates, which ones are already shown', br.templates[0] === 'Custom Linux' && br.items.some((i) => i.key === 'custom.mem.used[pct]' && i.metric === null) && br.items.some((i) => i.key === 'custom.cpu.load' && i.metric === 'cpu'), br);
    const save = await api('/api/zabbix/panel-items', { method: 'PUT', token, body: { rules: [
      { template: 'Custom Linux', metric: 'memory', key: 'custom.mem.used[pct]' },
      { template: 'custom linux', metric: 'temperature', key: 'custom.temp[*]' },
      { template: 'Other Template', metric: 'cpu', key: 'system.cpu.util[*]' }
    ] } });
    ok('rules saved', save.status === 200 && save.data.rules.length === 3, save);
    a = (await api(`/api/zabbix/node/${acc.id}/health`, { token })).data;
    ok('mapped memory (exact key) and temperature (pattern, template case-insensitive)', a.memory?.value === 70 && a.temperature?.value === 55 && a.mapped.memory && a.mapped.temperature && !a.mapped.cpu, { m: a.memory, t: a.temperature, mapped: a.mapped });
    ok('unmapped CPU still found automatically', a.cpu?.value === 12, a.cpu);
    const d = (await api(`/api/zabbix/node/${dist.id}/health`, { token })).data;
    ok('rule of another template does not touch DIST', d.cpu?.value === 61 && d.cpu.count === 2 && !d.mapped.cpu, { cpu: d.cpu, mapped: d.mapped });
    const hs = (await api(`/api/zabbix/node/${acc.id}/history?metric=memory&range=1h`, { token })).data;
    ok('history follows the mapping', hs.series.length === 1 && hs.series[0].itemid === '22', hs.series?.map((x) => x.itemid));
    // mapping takes over a metric: only mapped items count
    await api('/api/zabbix/panel-items', { method: 'PUT', token, body: { rules: [{ template: 'Cisco IOS by SNMP', metric: 'cpu', key: 'system.cpu.util[cpmCPUTotal5minRev.1]' }] } });
    const d2 = (await api(`/api/zabbix/node/${dist.id}/health`, { token })).data;
    ok('a mapped metric uses only the mapped items', d2.cpu?.value === 23.5 && d2.cpu.count === 1 && d2.mapped.cpu, d2.cpu);

    // acknowledge
    const va = await api('/api/zabbix/problems/901/ack', { method: 'POST', token: vtok, body: {} });
    ok('viewer cannot acknowledge', va.status === 403, va.status);
    const ack = await api('/api/zabbix/problems/901/ack', { method: 'POST', token, body: { message: 'looking into it' } });
    const acks = await fetch('http://127.0.0.1:8098/__acks').then((r) => r.json());
    ok('acknowledge with a message: action 2+4, message says who', ack.status === 200 && acks[0].action === 6 && /looking into it \(TopoForge: admin\)/.test(acks[0].message), { ack, acks });
    const after = (await api(`/api/zabbix/node/${dist.id}/health`, { token })).data;
    ok('panel shows it acknowledged right away (cache cleared)', after.problems.find((p) => p.id === '901').acknowledged === true);
    const cl = await api('/api/zabbix/problems/901/ack', { method: 'POST', token, body: { close: true } });
    ok('close not allowed -> clear 409', cl.status === 409 && /manual close/.test(cl.data.error), cl);
    const perm = await api('/api/zabbix/problems/999/ack', { method: 'POST', token, body: {} });
    ok('no write permission -> clear 403', perm.status === 403 && /read-write/.test(perm.data.error), perm);
    const badid = await api('/api/zabbix/problems/abc/ack', { method: 'POST', token, body: {} });
    ok('bad id refused', badid.status === 400, badid.status);
  } catch (e) { fail++; console.log('ERROR', e); }
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
