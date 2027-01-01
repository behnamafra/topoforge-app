// @title 9.6.0: sessions (sign out other devices, password change, admin), TLS check + CA file, localhost only, secrets check
// 9.6.0 end-to-end
const https = require('https');
const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const { execFileSync } = require('child_process');
const BASE = 'http://127.0.0.1:3998', NB = 'http://127.0.0.1:8099';
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  PASS ${n}`); } else { fail++; console.log(`  FAIL ${n} ${JSON.stringify(x).slice(0, 600)}`); } };
async function api(p, { method = 'GET', token, body } = {}) { const r = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); let d = {}; try { d = await r.json(); } catch (_) {} return { status: r.status, data: d }; }
const login = async (u, p) => (await api('/api/auth/login', { method: 'POST', body: { username: u, password: p } })).data.token;
const TMP = process.env.TF_TMP || fs.mkdtempSync(path.join(os.tmpdir(), 'e960-'));

(async () => {
  try {
    // ---------------- sessions
    const a1 = await login('admin', 'admin123');
    const a2 = await login('admin', 'admin123');
    const a3 = await login('admin', 'admin123');
    await api('/api/users', { method: 'POST', token: a1, body: { username: 'viewer1', password: 'view1234', role: 'viewer' } });
    const v1 = await login('viewer1', 'view1234');
    const v2 = await login('viewer1', 'view1234');
    let users = (await api('/api/users', { token: a1 })).data;
    ok('users list shows how many devices each user is signed in on', users.find((u) => u.username === 'admin').activeSessions === 3 && users.find((u) => u.username === 'viewer1').activeSessions === 2, users);
    const mine = await api('/api/auth/sessions', { token: a1 });
    ok('own sessions, current one marked', mine.data.sessions.length === 3 && mine.data.sessions.filter((s) => s.current).length === 1, mine.data);
    const lo = await api('/api/auth/logout-others', { method: 'POST', token: a1 });
    ok('sign out other devices: 2 ended', lo.data.ended === 2, lo.data);
    const gone = await api('/api/sites', { token: a2 });
    ok('an ended device gets 401 with the reason', gone.status === 401 && /another session/.test(gone.data.error), gone);
    ok('this device stays signed in', (await api('/api/sites', { token: a1 })).status === 200);
    const vid = users.find((u) => u.username === 'viewer1').id;
    const vs = await api(`/api/users/${vid}/sessions`, { token: a1 });
    ok('admin sees a user\'s sessions', vs.data.sessions.length === 2, vs.data);
    const vsv = await api(`/api/users/${vid}/sessions`, { token: v1 });
    ok('viewers cannot list sessions', vsv.status === 403, vsv.status);
    const pw = await api(`/api/users/${vid}`, { method: 'PUT', token: a1, body: { password: 'newpass99', confirmPassword: 'newpass99' } });
    ok('password change signs the user out everywhere', pw.data.sessionsEnded === 2, pw.data);
    const vGone = await api('/api/sites', { token: v2 });
    ok('old token after a password change: 401, says why', vGone.status === 401 && /password was changed/.test(vGone.data.error), vGone.data);
    const v3 = await login('viewer1', 'newpass99');
    const v4 = await login('viewer1', 'newpass99');
    const es = await api(`/api/users/${vid}/end-sessions`, { method: 'POST', token: a1 });
    ok('admin ends a user\'s sessions', es.data.ended === 2 && (await api('/api/sites', { token: v3 })).status === 401 && (await api('/api/sites', { token: v4 })).data.error?.includes('administrator'), es.data);
    const a5 = await login('admin', 'admin123');
    const aid = users.find((u) => u.username === 'admin').id;
    const self = await api(`/api/users/${aid}/end-sessions`, { method: 'POST', token: a1 });
    ok('ending your own sessions keeps the current one', self.data.ended === 1 && (await api('/api/sites', { token: a1 })).status === 200 && (await api('/api/sites', { token: a5 })).status === 401, self.data);
    const ownPw = await api(`/api/users/${aid}`, { method: 'PUT', token: a1, body: { password: 'admin123', confirmPassword: 'admin123' } });
    ok('changing your own password keeps this session', ownPw.status === 200 && (await api('/api/sites', { token: a1 })).status === 200, ownPw.data);
    const audit = await api('/api/audit-logs?limit=200', { token: a1 });
    const rows = audit.data.logs || audit.data.rows || audit.data || [];
    ok('ending sessions is in the audit log', JSON.stringify(rows).includes('SESSIONS_ENDED'), Object.keys(audit.data));

    // ---------------- localhost only
    const extIp = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
    if (extIp) {
      const reach = await new Promise((res) => { const s = net.connect(3998, extIp); s.setTimeout(1500); s.once('connect', () => { s.destroy(); res(true); }); s.once('error', () => res(false)); s.once('timeout', () => { s.destroy(); res(false); }); });
      ok(`backend is not reachable on ${extIp} (listens on 127.0.0.1 only)`, reach === false);
    } else ok('no external interface to check (skipped)', true);

    // ---------------- TLS
    const token = a1;
    let cfg = await api('/api/netbox/config', { token });
    ok('TLS settings default: check off, no CA file', cfg.data.verifyTls === false && cfg.data.caFile === '', cfg.data);
    let s = await api('/api/netbox/config', { method: 'POST', token, body: { url: NB, token: 'nb-test-token', caFile: 'ca.pem' } });
    ok('CA file must be an absolute path', s.status === 400 && /absolute path/.test(s.data.error), s.data);
    s = await api('/api/netbox/config', { method: 'POST', token, body: { url: NB, token: 'nb-test-token', caFile: '/nonexistent/ca.pem' } });
    ok('missing CA file refused', s.status === 400 && /not found/.test(s.data.error), s.data);
    let haveSsl = true;
    try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch (_) { haveSsl = false; }
    if (!haveSsl) {
      ok('openssl not installed: HTTPS checks skipped', true);
    } else {
      const d = fs.mkdtempSync(path.join(TMP, 'tls-'));
      const o = (args) => execFileSync('openssl', args, { cwd: d, stdio: 'ignore' });
      o(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=TopoForge Test CA']);
      o(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'srv.key', '-out', 'srv.csr', '-subj', '/CN=127.0.0.1']);
      fs.writeFileSync(path.join(d, 'ext.cnf'), 'subjectAltName=IP:127.0.0.1\n');
      o(['x509', '-req', '-in', 'srv.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'srv.pem', '-days', '2', '-extfile', 'ext.cnf']);
      fs.writeFileSync(path.join(d, 'bad.pem'), fs.readFileSync(path.join(d, 'ca.pem'), 'utf8') + fs.readFileSync(path.join(d, 'ca.key'), 'utf8'));
      const srv = https.createServer({ key: fs.readFileSync(path.join(d, 'srv.key')), cert: fs.readFileSync(path.join(d, 'srv.pem')) }, (req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ count: 1, next: null, results: [{ id: 7, name: 'HQ', slug: 'hq' }] }));
      });
      await new Promise((r) => srv.listen(18443, '127.0.0.1', r));
      const HTTPS = 'https://127.0.0.1:18443';
      s = await api('/api/netbox/config', { method: 'POST', token, body: { url: HTTPS, token: 'nb-test-token', verifyTls: false, caFile: '' } });
      let t = await api('/api/netbox/test', { method: 'POST', token, body: {} });
      ok('check off: a certificate from an unknown CA is accepted (as before)', s.status === 200 && t.status === 200 && t.data.success, t.data);
      await api('/api/netbox/config', { method: 'POST', token, body: { url: HTTPS, verifyTls: true } });
      t = await api('/api/netbox/test', { method: 'POST', token, body: {} });
      ok('check on, no CA: refused with a hint', t.status !== 200 && /certificate not trusted/.test(t.data.error || ''), t.data);
      s = await api('/api/netbox/config', { method: 'POST', token, body: { url: HTTPS, caFile: path.join(d, 'bad.pem') } });
      ok('a CA file with a private key is refused', s.status === 400 && /private key/.test(s.data.error), s.data);
      s = await api('/api/netbox/config', { method: 'POST', token, body: { url: HTTPS, verifyTls: true, caFile: path.join(d, 'ca.pem') } });
      t = await api('/api/netbox/test', { method: 'POST', token, body: {} });
      ok('check on with the CA file: accepted', s.status === 200 && s.data.verifyTls === true && s.data.caFile.endsWith('ca.pem') && t.status === 200 && t.data.success, { s: s.data, t: t.data });
      await api('/api/netbox/config', { method: 'POST', token, body: { url: 'https://localhost:18443' } });
      t = await api('/api/netbox/test', { method: 'POST', token, body: {} });
      ok('wrong host name for the certificate: refused, says so', t.status !== 200 && /not for this host name/.test(t.data.error || ''), t.data);
      srv.close();
      await api('/api/netbox/config', { method: 'POST', token, body: { url: NB, verifyTls: false, caFile: '' } });
    }

    // ---------------- secrets check
    const root = process.env.TF_ROOT;
    const script = root && path.join(root, 'scripts', 'check-secrets.sh');
    if (script && fs.existsSync(script)) {
      const repo = fs.mkdtempSync(path.join(TMP, 'sec-'));
      fs.mkdirSync(path.join(repo, 'scripts')); fs.copyFileSync(script, path.join(repo, 'scripts', 'check-secrets.sh'));
      fs.writeFileSync(path.join(repo, 'a.js'), 'const x = 1;\n');
      const run = () => { try { return { rc: 0, out: execFileSync('bash', ['scripts/check-secrets.sh'], { cwd: repo, encoding: 'utf8' }) }; } catch (e) { return { rc: e.status, out: String(e.stdout) }; } };
      ok('secrets check: clean folder passes', run().rc === 0);
      fs.writeFileSync(path.join(repo, 'database.db'), 'x');
      fs.writeFileSync(path.join(repo, 'b.js'), 'const t = "Token 0123456789abcdef0123456789abcdef01234567";\n'); // fake token for the check, secrets-ok
      const r = run();
      ok('secrets check: database and token found', r.rc === 1 && /database\.db: database file/.test(r.out) && /b\.js:1/.test(r.out), r.out);
    } else ok('scripts/check-secrets.sh not found (skipped)', true);
  } catch (e) { fail++; console.log('ERROR', e); }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
