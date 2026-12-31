// Writable fake NetBox for Phase 2 tests. Implements the subset TopoForge uses, with NetBox-like
// validation (unique serial is NOT enforced by NetBox, unique name per site and VC position are).
const http = require('http');
const TOKEN = 'nb-test-token';
let nextId = 1000;
const log = [];
// ---- Phase 3 objects
const ifaces = []; // {id, device, name, type, enabled, mtu, description, lag, mode, untagged, tagged:[], parent}
const ips = []; // {id, address, iface, vrf}
const groups = []; // {id, name, slug, scope_id}
const vlans = [];
const failRules = []; // {id, vid, name, group}
const vrfs = [{ id: 1, name: 'management' }];
const cables = []; // {id, a: ifaceId, b: ifaceId, description}
const cableOfIf = (iid) => cables.find((c) => c.a === iid || c.b === iid);
const addIf = (device, name, extra = {}) => { const i = { id: ++nextId, device, name, type: 'other', enabled: true, mtu: null, description: '', lag: null, mode: null, untagged: null, tagged: [], parent: null, ...extra }; ifaces.push(i); return i; };
addIf(101, 'Vlan10', { type: 'virtual' });
addIf(101, 'GigabitEthernet1/0/1', { type: '1000base-t' });
addIf(101, 'GigabitEthernet1/0/2', { type: '1000base-t', enabled: true });
addIf(101, 'GigabitEthernet1/0/49', { type: '1000base-t', description: 'OLD' });
addIf(101, 'GigabitEthernet1/0/48', { type: '1000base-t', description: 'not on device' });
const spareIf = addIf(402, 'ge-0/0/5', { type: '1000base-t' });
ips.push({ id: ++nextId, address: '10.10.10.2/24', iface: null, vrf: null });
// Phase 4 seed: DIST Gi1/0/1 is cabled to the spare SRX (LLDP will say FortiGate port1)
const accUplink = addIf(201, 'GigabitEthernet0/24', { type: '1000base-t' });
cables.push({ id: 900, a: ifaces.find((i) => i.device === 101 && i.name === 'GigabitEthernet1/0/1').id, b: spareIf.id, description: 'old' });
ips.push({ id: ++nextId, address: '10.10.11.2/24', iface: spareIf.id, vrf: null });
// 9.4.0 seed: Branch devices cabled to HQ (LAG to the core, one plain cable, a patch-panel path, a circuit)
{
  const po1 = addIf(601, 'Port-channel1', { type: 'lag' });
  const g1 = addIf(601, 'GigabitEthernet0/1', { type: '1000base-t', lag: po1.id, speed: 1000000 });
  const g2 = addIf(601, 'GigabitEthernet0/2', { type: '1000base-t', lag: po1.id, speed: 1000000 });
  const g3 = addIf(601, 'GigabitEthernet0/3', { type: '1000base-t', speed: 1000000 });
  const g4 = addIf(601, 'GigabitEthernet0/4', { type: '1000base-t' });
  addIf(601, 'GigabitEthernet0/5', { type: '1000base-t' });
  const po10 = addIf(301, 'port-channel10', { type: 'lag' });
  const e1 = addIf(301, 'Ethernet1/1', { type: '10gbase-x-sfpp', lag: po10.id });
  const e2 = addIf(301, 'Ethernet1/2', { type: '10gbase-x-sfpp', lag: po10.id });
  const r0 = addIf(602, 'ge-0/0/0', { type: '1000base-t' });
  const r1 = addIf(602, 'ge-0/0/1', { type: '1000base-t' });
  const distG2 = ifaces.find((i) => i.device === 101 && i.name === 'GigabitEthernet1/0/2');
  cables.push({ id: 7001, a: g1.id, b: e1.id }, { id: 7002, a: g2.id, b: e2.id }, { id: 7003, a: g3.id, b: distG2.id },
    { id: 7004, a: r0.id, b: g4.id, kind: 'panel' }, { id: 7005, a: r1.id, b: null, kind: 'circuit' });
}
const vlanOut = (v) => v && { id: v.id, vid: v.vid, name: v.name };
const ifOut = (i) => { const d = devices.find((x) => x.id === i.device); const lag = ifaces.find((x) => x.id === i.lag);
  return { id: i.id, name: i.name, device: { id: d.id, name: d.name }, type: { value: i.type }, speed: i.speed || null, enabled: i.enabled, mtu: i.mtu, description: i.description,
    lag: lag ? { id: lag.id, name: lag.name } : null, mode: i.mode ? { value: i.mode } : null, untagged_vlan: vlanOut(vlans.find((v) => v.id === i.untagged)) || null,
    tagged_vlans: i.tagged.map((t) => vlanOut(vlans.find((v) => v.id === t))), parent: i.parent ? { id: i.parent } : null, ...cableFields(i) }; };
const peerOut = (pid) => { const p = ifaces.find((x) => x.id === pid); const pd = p && devices.find((x) => x.id === p.device); return p ? { id: p.id, name: p.name, device: { id: pd.id, name: pd.name } } : { id: pid }; };
function cableFields(i) {
  const c = cableOfIf(i.id);
  if (!c) return { cable: null, link_peers: [], link_peers_type: null, connected_endpoints: null, connected_endpoints_type: null };
  const peer = c.a === i.id ? c.b : c.a;
  if (c.kind === 'circuit') return { cable: { id: c.id }, link_peers: [{ id: 77, display: 'CID-1: Termination A' }], link_peers_type: 'circuits.circuittermination', connected_endpoints: null, connected_endpoints_type: null };
  if (c.kind === 'panel') return { cable: { id: c.id }, link_peers: [{ id: 88, name: 'PP1-01', device: { id: 900, name: 'PATCH-PANEL-1' } }], link_peers_type: 'dcim.frontport', connected_endpoints: [peerOut(peer)], connected_endpoints_type: 'dcim.interface' };
  return { cable: { id: c.id }, link_peers: [peerOut(peer)], link_peers_type: 'dcim.interface', connected_endpoints: [peerOut(peer)], connected_endpoints_type: 'dcim.interface' };
}
const ipOut = (a) => { const i = ifaces.find((x) => x.id === a.iface); const d = i && devices.find((x) => x.id === i.device);
  return { id: a.id, address: a.address, vrf: a.vrf ? { id: a.vrf, name: vrfs.find((v) => v.id === a.vrf).name } : null,
    assigned_object_type: i ? 'dcim.interface' : null, assigned_object_id: i ? i.id : null, assigned_object: i ? { id: i.id, name: i.name, device: { id: d.id, name: d.name } } : null }; };
function ifaceWrite(i, b) {
  for (const k of ['description', 'enabled', 'mtu', 'mode', 'type', 'name']) if (b[k] !== undefined) i[k] = b[k];
  if (b.lag !== undefined) {
    if (b.lag) { const l = ifaces.find((x) => x.id === b.lag); const a = devices.find((d) => d.id === i.device), c = l && devices.find((d) => d.id === l.device);
      if (!l || l.type !== 'lag') return 'lag: not a LAG'; if (l.device !== i.device && !(a.vc && a.vc === c.vc)) return 'lag: must be on the same device or virtual chassis'; }
    i.lag = b.lag || null; }
  if (b.untagged_vlan !== undefined) { if (b.untagged_vlan && !vlans.find((v) => v.id === b.untagged_vlan)) return 'untagged_vlan: invalid'; i.untagged = b.untagged_vlan; }
  if (b.tagged_vlans !== undefined) { if (b.tagged_vlans.length && i.mode !== 'tagged') return 'tagged_vlans: interface mode must be tagged'; i.tagged = b.tagged_vlans; }
  if (b.parent !== undefined) i.parent = b.parent;
  return null;
}
let failPost = false;
const mans = [{ id: 1, name: 'X', slug: 'x' }];
const types = [
  { id: 1, model: 'Catalyst 3750E-48PD', part_number: 'WS-C3750E-48PD-S', slug: 'c3750e-48pd', manufacturer: 1 },
  { id: 3, model: 'Nexus 93180YC-EX', part_number: 'N9K-C93180YC-EX', slug: 'n9k-c93180yc-ex', manufacturer: 1 },
  { id: 4, model: 'SRX1500', part_number: '', slug: 'srx1500', manufacturer: 1 },
  { id: 5, model: 'FortiGate 1100F', part_number: '', slug: 'fortigate-1100f', manufacturer: 1 },
  { id: 6, model: 'Nexus 2248TP', part_number: 'N2K-C2248TP-1GE', slug: 'n2k-c2248tp', manufacturer: 1 }
];
const vcs = [{ id: 10, name: 'DIST-B1', master: 101 }];
const site = { id: 7, name: 'HQ', slug: 'hq' };
const branch = { id: 8, name: 'Branch', slug: 'branch' };
const roles = { 1: { id: 1, name: 'Switch' }, 2: { id: 2, name: 'Firewall' } };
const P = (slug, name) => ({ id: slug.length, slug, name });
const raw = [
  { id: 101, name: 'DIST-B1-01', type: 1, serial: 'FDO1234A1BC', vc: 10, vc_position: 1, platform: P('cisco-ios', 'Cisco IOS'), os: '15.0(2)SE11', role: 1 },
  { id: 102, name: 'DIST-B1-01-2', type: 1, serial: 'FDO1234B2CD', vc: 10, vc_position: 2, platform: P('cisco-ios', 'Cisco IOS'), role: 1 },
  { id: 201, name: 'ACC-FL2-01', type: 4, serial: '', os: '12.2(55)SE10', role: 1 }, // wrong type on purpose
  { id: 301, name: 'N9K-CORE-01', type: 3, serial: 'FDO22150ABC', platform: P('cisco-nx-os', 'Cisco NX-OS'), role: 1 },
  { id: 302, name: 'N9K-CORE-01-FEX101', type: 6, serial: 'SSI15200ABC', role: 1 },
  { id: 401, name: 'SRX-EDGE-01', type: 4, serial: 'DB4419AF0123', platform: P('juniper-junos', 'Juniper Junos'), role: 2 },
  { id: 402, name: 'SRX-OLD-SPARE', type: 4, serial: 'DB4419AF0456', role: 2 },
  { id: 501, name: 'FW-DC-01', type: 5, serial: 'FG1K1FTB00000001', platform: P('fortios', 'FortiOS'), role: 2 },
  { id: 601, name: 'BR-SW-01', type: 1, serial: 'BRSW0001', role: 1, site: 8 },
  { id: 602, name: 'BR-RTR-01', type: 4, serial: 'BRRT0001', role: 2, site: 8 },
  { id: 603, name: 'ACC-FL2-01', type: 1, serial: 'BRACC001', role: 1, site: 8 }
];
const devices = raw.map((d) => ({ id: d.id, name: d.name, type: d.type, serial: d.serial, vc: d.vc || null, vc_position: d.vc_position ?? null,
  platform: d.platform || null, custom_fields: { os_version: d.os ?? null }, role: d.role, comments: '', site: d.site || 7 }));

const typeOut = (id) => { const t = types.find((x) => x.id === id); const m = mans.find((x) => x.id === t.manufacturer);
  return { id: t.id, model: t.model, slug: t.slug, manufacturer: { id: m.id, name: m.name, slug: m.slug } }; };
const typeFull = (t) => ({ ...t, manufacturer: (({ id, name, slug }) => ({ id, name, slug }))(mans.find((m) => m.id === t.manufacturer)) });
const vcOut = (v) => ({ id: v.id, name: v.name, master: v.master ? { id: v.master } : null, member_count: devices.filter((d) => d.vc === v.id).length });
const devOut = (d) => ({
  id: d.id, name: d.name, url: `http://nb.local/api/dcim/devices/${d.id}/`, device_type: typeOut(d.type), serial: d.serial,
  platform: d.platform, virtual_chassis: d.vc ? { id: d.vc, name: vcs.find((v) => v.id === d.vc).name } : null, vc_position: d.vc_position,
  custom_fields: { ...d.custom_fields }, site: d.site === 8 ? branch : site, status: { value: d.status || 'active' }, role: roles[d.role], tenant: null, location: null, comments: d.comments,
  primary_ip4: d.primary_ip4 ? { id: d.primary_ip4, address: (ips.find((a) => a.id === d.primary_ip4) || {}).address } : null,
  primary_ip: d.primary_ip4 ? { id: d.primary_ip4 } : null,
  oob_ip: d.oob_ip ? { id: d.oob_ip } : null
});
const ie = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();

function body(req) { return new Promise((r) => { let s = ''; req.on('data', (c) => (s += c)); req.on('end', () => r(s ? JSON.parse(s) : {})); }); }

http.createServer(async (req, res) => {
  log.push(`${req.method} ${req.url}`);
  const u = new URL(req.url, 'http://x');
  const send = (code, b) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(b)); };
  const list = (results) => send(200, { count: results.length, next: null, previous: null, results });
  const all = (k) => u.searchParams.getAll(k);
  const p = u.pathname;
  if (p === '/__log') return send(200, log);
  if (p === '/__rename') { const d = devices.find((x) => x.id === Number(u.searchParams.get('id'))); d.name = u.searchParams.get('name'); d.serial = u.searchParams.get('serial') || ''; return send(200, devOut(d)); }
  if (p === '/__primary') { const d = devices.find((x) => x.id === Number(u.searchParams.get('dev'))); d[u.searchParams.get('field') || 'primary_ip4'] = Number(u.searchParams.get('ip')); return send(200, devOut(d)); }
  if (p === '/__moveip') { const a = ips.find((x) => x.id === Number(u.searchParams.get('ip'))); const i = addIf(Number(u.searchParams.get('dev')), u.searchParams.get('if'), { type: 'virtual' }); a.iface = i.id; return send(200, ipOut(a)); }
  if (p === '/__addip') { const i = addIf(Number(u.searchParams.get('dev')), u.searchParams.get('if'), { type: 'virtual' }); const a = { id: ++nextId, address: u.searchParams.get('addr'), iface: i.id, vrf: null }; ips.push(a); return send(200, ipOut(a)); }
  if (p === '/__fail') { failRules.push({ method: u.searchParams.get('method'), path: u.searchParams.get('path'), count: Number(u.searchParams.get('count') || 1), code: Number(u.searchParams.get('code') || 500) }); return send(200, { ok: true }); }
  if (p === '/__addvlan') { const g = groups.find((x) => x.slug === u.searchParams.get('group')); const v = { id: ++nextId, vid: Number(u.searchParams.get('vid')), name: u.searchParams.get('name'), group: g.id }; vlans.push(v); return send(200, v); }
  if (p === '/__state') return send(200, { devices: devices.map(devOut), types: types.map(typeFull), mans, vcs: vcs.map(vcOut), ifaces: ifaces.map(ifOut), ips: ips.map(ipOut), groups, vlans, cables });
  if (p === '/__cable') { const x = ifaces.find((i) => i.id === Number(u.searchParams.get('a'))), y = ifaces.find((i) => i.id === Number(u.searchParams.get('b'))); const c = { id: ++nextId, a: x.id, b: y.id, description: 'manual' }; cables.push(c); return send(200, c); }
  if (p === '/__addif') { const i = addIf(Number(u.searchParams.get('dev')), u.searchParams.get('name'), { type: '1000base-t' }); return send(200, ifOut(i)); }
  if (p === '/__ifdesc') { const i = ifaces.find((x) => x.name === u.searchParams.get('name') && x.device === Number(u.searchParams.get('dev'))); i.description = u.searchParams.get('d'); return send(200, ifOut(i)); }
  if (p === '/__failpost') { failPost = u.searchParams.get('on') === '1'; return send(200, { failPost }); }
  if (p === '/__set') { const d = devices.find((x) => x.id === Number(u.searchParams.get('id'))); d.custom_fields.os_version = u.searchParams.get('os'); return send(200, devOut(d)); }
  if (req.headers.authorization !== `Token ${TOKEN}`) return send(403, { detail: 'Invalid token' });
  const b = ['POST', 'PATCH'].includes(req.method) ? await body(req) : null;
  if (req.method === 'DELETE' && !/^\/api\/dcim\/cables\/\d+\/$/.test(p)) return send(405, { detail: 'only cables may be deleted in this test' });
  if (failPost && req.method === 'POST') return send(500, { detail: 'Simulated NetBox failure' });

  let m;
  if (failRules.length) { const r = failRules.find((x) => x.method === req.method && p.startsWith(x.path) && x.count > 0); if (r) { r.count--; return send(r.code, r.code === 502 ? '<html>502 Bad Gateway</html>' : { detail: 'Internal Server Error (simulated)' }); } }
  if (p === '/api/dcim/sites/' && req.method === 'GET') return list([site, { id: 8, name: 'Branch', slug: 'branch' }]);
  if (p === '/api/dcim/device-roles/' && req.method === 'GET') return list([{ id: 1, name: 'Switch', slug: 'switch' }, { id: 2, name: 'Firewall', slug: 'firewall' }, { id: 3, name: 'Access Point', slug: 'access-point' }]);
  if (p === '/api/dcim/platforms/' && req.method === 'GET') return list([{ id: 9, name: 'Cisco IOS', slug: 'cisco-ios' }, { id: 11, name: 'Cisco NX-OS', slug: 'cisco-nx-os' }]);
  if (p === '/api/dcim/devices/' && req.method === 'GET') {
    let r = devices;
    if (all('id').length) r = r.filter((d) => all('id').map(Number).includes(d.id));
    if (all('serial').length) r = r.filter((d) => all('serial').some((s) => ie(s, d.serial)));
    if (all('virtual_chassis_id').length) r = r.filter((d) => all('virtual_chassis_id').map(Number).includes(d.vc));
    if (all('name').length) r = r.filter((d) => all('name').includes(d.name));
    if (all('name__ie').length) r = r.filter((d) => all('name__ie').some((n) => ie(n, d.name)));
    if (all('site_id').length) r = r.filter((d) => all('site_id').map(Number).includes(d.site));
    if (all('q').length) { const q = all('q')[0].toLowerCase(); r = r.filter((d) => d.name.toLowerCase().includes(q) || String(d.serial || '').toLowerCase().includes(q)); }
    return list(r.map(devOut));
  }
  if ((m = p.match(/^\/api\/dcim\/devices\/(\d+)\/$/))) {
    const d = devices.find((x) => x.id === Number(m[1]));
    if (!d) return send(404, { detail: 'No Device matches the given query.' });
    if (req.method === 'GET') return send(200, devOut(d));
    if (req.method === 'PATCH') {
      if (b.custom_fields) d.custom_fields = { ...d.custom_fields, ...b.custom_fields };
      if (b.serial !== undefined) d.serial = b.serial;
      if (b.primary_ip4 !== undefined) d.primary_ip4 = b.primary_ip4;
      if (b.oob_ip !== undefined) d.oob_ip = b.oob_ip;
      if (b.device_type !== undefined) { if (!types.find((t) => t.id === b.device_type)) return send(400, { device_type: ['Invalid pk'] }); d.type = b.device_type; }
      if (b.virtual_chassis !== undefined) d.vc = b.virtual_chassis;
      if (b.vc_position !== undefined) {
        if (devices.some((x) => x !== d && x.vc === d.vc && x.vc_position === b.vc_position)) return send(400, { vc_position: ['position taken'] });
        d.vc_position = b.vc_position;
      }
      return send(200, devOut(d));
    }
  }
  if (p === '/api/dcim/devices/' && req.method === 'POST') {
    if (!b.role) return send(400, { role: ['This field is required.'] });
    if (!b.site || !b.device_type || !b.name) return send(400, { detail: 'missing fields' });
    if (devices.some((d) => d.name === b.name)) return send(400, { __all__: ['A device with this name already exists in the site.'] });
    if (b.virtual_chassis && devices.some((d) => d.vc === b.virtual_chassis && d.vc_position === b.vc_position)) return send(400, { vc_position: ['position taken'] });
    const d = { id: ++nextId, name: b.name, type: b.device_type, serial: b.serial || '', vc: b.virtual_chassis || null, vc_position: b.vc_position ?? null,
      platform: b.platform ? P('x', 'x') : null, custom_fields: { os_version: null }, role: b.role, comments: b.comments || '' };
    devices.push(d);
    return send(201, devOut(d));
  }
  if (p === '/api/dcim/device-types/' && req.method === 'GET') {
    let r = types;
    if (all('id').length) r = r.filter((t) => all('id').map(Number).includes(t.id));
    if (all('part_number__ie').length) r = r.filter((t) => ie(t.part_number, all('part_number__ie')[0]));
    if (all('model__ie').length) r = r.filter((t) => ie(t.model, all('model__ie')[0]));
    if (all('slug').length) r = r.filter((t) => t.slug === all('slug')[0]);
    return list(r.map(typeFull));
  }
  if (p === '/api/dcim/device-types/' && req.method === 'POST') {
    if (types.some((t) => t.slug === b.slug)) return send(400, { slug: ['exists'] });
    const t = { id: ++nextId, model: b.model, part_number: b.part_number || '', slug: b.slug, manufacturer: b.manufacturer };
    types.push(t);
    return send(201, typeFull(t));
  }
  if (p === '/api/dcim/manufacturers/' && req.method === 'GET') return list(mans.filter((x) => !all('name__ie').length || ie(x.name, all('name__ie')[0])));
  if (p === '/api/dcim/manufacturers/' && req.method === 'POST') { const x = { id: ++nextId, name: b.name, slug: b.slug }; mans.push(x); return send(201, x); }
  if (p === '/api/dcim/virtual-chassis/' && req.method === 'GET') return list(vcs.filter((v) => !all('name__ie').length || ie(v.name, all('name__ie')[0])).map(vcOut));
  if (p === '/api/dcim/virtual-chassis/' && req.method === 'POST') { const v = { id: ++nextId, name: b.name, master: null }; vcs.push(v); return send(201, vcOut(v)); }
  if ((m = p.match(/^\/api\/dcim\/virtual-chassis\/(\d+)\/$/)) && req.method === 'PATCH') {
    const v = vcs.find((x) => x.id === Number(m[1]));
    const md = devices.find((d) => d.id === b.master);
    if (!md || md.vc !== v.id) return send(400, { master: ['must be a member'] });
    v.master = b.master;
    return send(200, vcOut(v));
  }
  if ((m = p.match(/^\/api\/dcim\/sites\/(\d+)\/$/))) return Number(m[1]) === site.id ? send(200, site) : send(404, { detail: 'nope' });
  if (p === '/api/dcim/interfaces/' && req.method === 'GET') {
    let r = ifaces;
    if (all('device_id').length) r = r.filter((i) => all('device_id').map(Number).includes(i.device));
    if (all('virtual_chassis_id').length) r = r.filter((i) => all('virtual_chassis_id').map(Number).includes(devices.find((d) => d.id === i.device).vc));
    if (all('name').length) r = r.filter((i) => all('name').includes(i.name));
    if (all('cabled').length) r = r.filter((i) => Boolean(cableOfIf(i.id)) === /^true$/i.test(all('cabled')[0]));
    return list(r.map(ifOut));
  }
  if (p === '/api/dcim/interfaces/' && req.method === 'POST') {
    if (ifaces.some((i) => i.device === b.device && i.name === b.name)) return send(400, { __all__: ['Interface with this Device and Name already exists.'] });
    if (!b.type) return send(400, { type: ['This field is required.'] });
    const i = addIf(b.device, b.name, {}); const err = ifaceWrite(i, b);
    if (err) { ifaces.splice(ifaces.indexOf(i), 1); return send(400, { detail: err }); }
    return send(201, ifOut(i));
  }
  if ((m = p.match(/^\/api\/dcim\/interfaces\/(\d+)\/$/))) {
    const i = ifaces.find((x) => x.id === Number(m[1])); if (!i) return send(404, { detail: 'nope' });
    if (req.method === 'GET') return send(200, ifOut(i));
    const err = ifaceWrite(i, b); return err ? send(400, { detail: err }) : send(200, ifOut(i));
  }
  if (p === '/api/ipam/ip-addresses/' && req.method === 'GET') {
    let r = ips; if (all('address').length) r = r.filter((a) => all('address').includes(a.address.split('/')[0]));
    return list(r.map(ipOut));
  }
  if (p === '/api/ipam/ip-addresses/' && req.method === 'POST') {
    const a = { id: ++nextId, address: b.address, iface: b.assigned_object_id || null, vrf: b.vrf || null }; ips.push(a); return send(201, ipOut(a));
  }
  if ((m = p.match(/^\/api\/ipam\/ip-addresses\/(\d+)\/$/))) {
    const a = ips.find((x) => x.id === Number(m[1])); if (!a) return send(404, { detail: 'nope' });
    if (req.method === 'GET') return send(200, ipOut(a));
    if (b.assigned_object_id !== undefined && b.assigned_object_id !== a.iface) {
      // NetBox: IPAddress.clean()
      const cur = ifaces.find((x) => x.id === a.iface); const pd = cur && devices.find((d) => d.id === cur.device);
      if (pd && pd.primary_ip4 === a.id) return send(400, { assigned_object: ['Cannot reassign IP address while it is designated as the primary IP for the parent object'] });
      if (pd && pd.oob_ip === a.id) return send(400, { assigned_object: ['Cannot reassign IP address while it is designated as the OOB IP for the parent object'] });
    }
    if (b.address) a.address = b.address; if (b.assigned_object_id !== undefined) a.iface = b.assigned_object_id; return send(200, ipOut(a));
  }
  if (p === '/api/dcim/cables/' && req.method === 'POST') {
    const ta = b.a_terminations?.[0]?.object_id, tb = b.b_terminations?.[0]?.object_id;
    if (b.a_terminations?.[0]?.object_type !== 'dcim.interface' || !ifaces.find((i) => i.id === ta) || !ifaces.find((i) => i.id === tb)) return send(400, { detail: 'bad terminations' });
    if (cableOfIf(ta) || cableOfIf(tb)) return send(400, { __all__: ['Interface already has a cable'] });
    const c = { id: ++nextId, a: ta, b: tb, description: b.description || '' }; cables.push(c);
    return send(201, { id: c.id, description: c.description });
  }
  if (p === '/api/dcim/cables/' && req.method === 'GET' && all('id').length) {
    const term = (iid) => { const i = ifaces.find((x) => x.id === iid); const d = i && devices.find((x) => x.id === i.device); return i ? [{ object_type: 'dcim.interface', object_id: i.id, object: { id: i.id, name: i.name, device: { id: d.id, name: d.name } } }] : []; };
    return list(cables.filter((c) => all('id').map(Number).includes(c.id)).map((c) => ({ id: c.id, a_terminations: term(c.a), b_terminations: term(c.b) })));
  }
  if (p === '/__delcable') { const c = cables.find((x) => x.id === Number(u.searchParams.get('id'))); if (c) cables.splice(cables.indexOf(c), 1); return send(200, { ok: Boolean(c) }); }
  if ((m = p.match(/^\/api\/dcim\/cables\/(\d+)\/$/))) {
    const c = cables.find((x) => x.id === Number(m[1])); if (!c) return send(404, { detail: 'nope' });
    if (req.method === 'DELETE') { cables.splice(cables.indexOf(c), 1); log.push(`DELETE /dcim/cables/${c.id}/`); res.writeHead(204); return res.end(); }
    return send(200, { id: c.id, a_terminations: [{ object_type: 'dcim.interface', object_id: c.a }], b_terminations: [{ object_type: 'dcim.interface', object_id: c.b }] });
  }
  if (p === '/api/ipam/vlan-groups/' && req.method === 'GET') return list(groups.filter((g) => !all('slug').length || all('slug').includes(g.slug)));
  if (p === '/api/ipam/vlan-groups/' && req.method === 'POST') {
    if (b.scope_type !== 'dcim.site' || b.scope_id !== site.id) return send(400, { scope: ['bad scope'] });
    const g = { id: ++nextId, name: b.name, slug: b.slug, scope_type: b.scope_type, scope_id: b.scope_id }; groups.push(g); return send(201, g);
  }
  if (p === '/api/ipam/vlans/' && req.method === 'GET') return list(vlans.filter((v) => (!all('group_id').length || all('group_id').map(Number).includes(v.group)) && (!all('vid').length || all('vid').map(Number).includes(v.vid)) && (!all('name').length || all('name').includes(v.name))).map((v) => ({ ...v, group: { id: v.group } })));
  if (p === '/api/ipam/vlans/' && req.method === 'POST') {
    if (vlans.some((v) => v.group === b.group && (v.vid === b.vid || v.name === b.name))) return send(400, { __all__: ['VLAN with this Group and VID/Name already exists.'] });
    const v = { id: ++nextId, vid: b.vid, name: b.name, group: b.group }; vlans.push(v); return send(201, { ...v, group: { id: v.group } });
  }
  if (p === '/api/ipam/vrfs/' && req.method === 'GET') return list(vrfs.filter((v) => !all('name').length || all('name').includes(v.name)));
  return send(404, { detail: `Not found: ${req.method} ${p}` });
}).listen(8099, '127.0.0.1', () => console.log('fake netbox (writable) on 8099'));
