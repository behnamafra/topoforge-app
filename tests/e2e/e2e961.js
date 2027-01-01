// @title 9.6.1: ping - several pings per check, down after N failures, TCP ports, one check per address, history
// @env PATH=@FAKES@/bin:/usr/local/bin:/usr/bin:/bin FAKE_PING_DIR=@TMP@/fakeping
// 9.6.1 end-to-end. The fake ping (tests/fakes/bin/ping) logs every call and can drop replies per host.
const fs = require('fs');
const path = require('path');
const BASE = 'http://127.0.0.1:3998';
const DIR = path.join(process.env.TF_TMP || '/tmp', 'fakeping');
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  PASS ${n}`); } else { fail++; console.log(`  FAIL ${n} ${JSON.stringify(x).slice(0, 600)}`); } };
async function api(p, { method = 'GET', token, body } = {}) { const r = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); let d = {}; try { d = await r.json(); } catch (_) {} return { status: r.status, data: d }; }
const calls = () => { try { return fs.readFileSync(path.join(DIR, 'calls'), 'utf8').trim().split('\n').filter(Boolean); } catch (_) { return []; } };
const resetCalls = () => { try { fs.unlinkSync(path.join(DIR, 'calls')); } catch (_) {} };

(async () => {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const token = (await api('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } })).data.token;
    await api('/api/users', { method: 'POST', token, body: { username: 'pingviewer', password: 'view1234', role: 'viewer' } });
    const vtok = (await api('/api/auth/login', { method: 'POST', body: { username: 'pingviewer', password: 'view1234' } })).data.token;
    // automatic checks off; the test runs them by hand
    let c = await api('/api/ping/config', { method: 'PUT', token, body: { enabled: false } });
    ok('defaults: 3 pings, down after 2, TCP ports 443, 80, 22', c.data.config.probes === 3 && c.data.config.downAfter === 2 && c.data.config.tcpPorts.join() === '443,80,22', c.data.config);
    await api('/api/sites', { method: 'POST', token, body: { id: 's1', name: 'S1', createdAt: Date.now() } });
    await api('/api/sites', { method: 'POST', token, body: { id: 's2', name: 'S2', createdAt: Date.now() } });
    const mk = (id, siteId, ip) => api('/api/nodes', { method: 'POST', token, body: { id, siteId, type: 'router', name: id, x: 1, y: 1, netboxIp: ip } });
    await mk('a', 's1', '10.9.0.1/24'); await mk('a2', 's2', '10.9.0.1'); await mk('b', 's1', '10.9.0.2'); await mk('c', 's1', '10.9.0.3');
    fs.writeFileSync(path.join(DIR, 'lossy-10.9.0.2'), '');

    resetCalls();
    let r = await api('/api/ping/run', { method: 'POST', token });
    const cl = calls();
    ok('one check per address: 10.9.0.1 pinged once for two nodes', cl.filter((l) => l.startsWith('10.9.0.1 ')).length === 1 && cl.length === 3, cl);
    ok('3 pings per check', cl.every((l) => l.endsWith(' 3')), cl);
    const st = r.data.statuses;
    ok('both nodes with the same address are up', st.a?.status === 'up' && st.a2?.status === 'up', st.a);
    ok('latency is the average from the summary line', st.a.latencyMs === 3, st.a);
    ok('lost one of three: up, 33% loss', st.b?.status === 'up' && st.b.packetLoss === 33 && /33% packet loss/.test(st.b.error), st.b);

    // one failed check is not "down" yet (auto mode: TCP fallback to 10.9.0.3 also fails, nothing listens there)
    await api('/api/ping/config', { method: 'PUT', token, body: { probeMode: 'icmp' } });
    fs.writeFileSync(path.join(DIR, 'down-10.9.0.3'), '');
    r = await api('/api/ping/run', { method: 'POST', token });
    ok('first failed check: still up, says 1 of 2', r.data.statuses.c.status === 'up' && /1 of 2/.test(r.data.statuses.c.error), r.data.statuses.c);
    r = await api('/api/ping/run', { method: 'POST', token });
    ok('second failed check in a row: down', r.data.statuses.c.status === 'down' && r.data.statuses.c.packetLoss === 100, r.data.statuses.c);
    fs.unlinkSync(path.join(DIR, 'down-10.9.0.3'));
    r = await api('/api/ping/run', { method: 'POST', token });
    ok('back up after one good check', r.data.statuses.c.status === 'up', r.data.statuses.c);

    // settings
    c = await api('/api/ping/config', { method: 'PUT', token, body: { probes: 9, downAfter: 0, tcpPorts: '8443, 443, abc, 70000, 443' } });
    ok('settings are kept in range; bad ports dropped', c.data.config.probes === 5 && c.data.config.downAfter === 1 && c.data.config.tcpPorts.join() === '8443,443', c.data.config);
    c = await api('/api/ping/config', { method: 'PUT', token, body: { tcpPorts: 'none' } });
    ok('an empty port list keeps the old one', c.data.config.tcpPorts.join() === '8443,443', c.data.config);
    ok('viewers cannot change settings', (await api('/api/ping/config', { method: 'PUT', token: vtok, body: { probes: 1 } })).status === 403);
    resetCalls();
    await api('/api/ping/config', { method: 'PUT', token, body: { probes: 1, downAfter: 2 } });
    await api('/api/ping/run', { method: 'POST', token });
    ok('pings per check follows the setting', calls().every((l) => l.endsWith(' 1')), calls());

    // history
    const h = await api('/api/ping/history/b?range=1h', { token: vtok });
    const lat = h.data.latency?.series?.[0]?.points || [];
    ok('history: viewers can read it, latency per minute', h.status === 200 && h.data.host === '10.9.0.2' && lat.length >= 1 && lat[0].length === 4, h.data);
    ok('history: loss and availability', h.data.loss.series[0].points.length >= 1 && h.data.availability === 100 && h.data.samples >= 5, h.data);
    const hc = await api('/api/ping/history/c?range=24h', { token });
    ok('history of the node that was down: availability below 100%', hc.data.availability > 0 && hc.data.availability < 100 && hc.data.loss.series[0].points[0][1] > 0, hc.data);
    ok('history: unknown node gives 404', (await api('/api/ping/history/nope', { token })).status === 404);
    ok('history needs sign-in', (await api('/api/ping/history/b')).status === 401);
  } catch (e) { fail++; console.log('ERROR', e); }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
