/**
 * Phase 5 helpers (pure, no I/O): subnets, candidate identity, device category and
 * suggestions for a new NetBox device (site, role, device type, platform).
 */

// ------------------------------------------------------------------ IPv4 / CIDR
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const ipToInt = (ip) => ip.split('.').reduce((a, o) => a * 256 + Number(o), 0);
const intToIp = (n) => [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join('.');

/** "10.1.2.0/24" -> { cidr, network, prefix, first, last, size }  (host bits are cleared) */
function parseCidr(text) {
  const m = String(text || '').trim().match(/^(\d+\.\d+\.\d+\.\d+)(?:\/(\d{1,2}))?$/);
  if (!m || !IPV4.test(m[1])) return null;
  const prefix = m[2] === undefined ? 32 : Number(m[2]);
  if (prefix < 8 || prefix > 32) return null;
  const size = 2 ** (32 - prefix);
  const network = Math.floor(ipToInt(m[1]) / size) * size;
  return { cidr: `${intToIp(network)}/${prefix}`, network, prefix, first: network, last: network + size - 1, size };
}

function ipInCidr(ip, cidr) {
  const c = typeof cidr === 'string' ? parseCidr(cidr) : cidr;
  if (!c || !IPV4.test(String(ip || ''))) return false;
  const n = ipToInt(ip);
  return n >= c.first && n <= c.last;
}

/** inner is fully inside outer */
function cidrWithin(inner, outer) {
  const a = typeof inner === 'string' ? parseCidr(inner) : inner;
  const b = typeof outer === 'string' ? parseCidr(outer) : outer;
  return Boolean(a && b && a.first >= b.first && a.last <= b.last);
}

/** host addresses a sweep touches (network/broadcast skipped for /30 and larger) */
function sweepHostCount(c) {
  return c.prefix >= 31 ? c.size : c.size - 2;
}

const inScope = (ip, subnets) => (subnets || []).some((s) => ipInCidr(ip, s.cidr));
const scopeOf = (ip, subnets) => (subnets || []).find((s) => ipInCidr(ip, s.cidr)) || null;

// ------------------------------------------------------------------ identity
const norm = (s) => String(s || '').trim();
const shortName = (s) => norm(s).split('.')[0];

/** one candidate per real device: serial, else management IP, else name */
function candidateKey({ serial, ip, name }) {
  if (norm(serial)) return `sn:${norm(serial).toUpperCase()}`;
  if (IPV4.test(norm(ip))) return `ip:${norm(ip)}`;
  if (norm(name)) return `name:${shortName(name).toLowerCase()}`;
  return null;
}

// ------------------------------------------------------------------ vendor / platform from SNMP
const ENTERPRISES = [
  ['1.3.6.1.4.1.9.', 'Cisco'],
  ['1.3.6.1.4.1.2636.', 'Juniper'],
  ['1.3.6.1.4.1.12356.', 'Fortinet'],
  ['1.3.6.1.4.1.11.', 'HPE'],
  ['1.3.6.1.4.1.47196.', 'HPE Aruba'],
  ['1.3.6.1.4.1.14823.', 'Aruba'],
  ['1.3.6.1.4.1.25506.', 'H3C'],
  ['1.3.6.1.4.1.2011.', 'Huawei'],
  ['1.3.6.1.4.1.14988.', 'MikroTik'],
  ['1.3.6.1.4.1.30065.', 'Arista'],
  ['1.3.6.1.4.1.6876.', 'VMware'],
  ['1.3.6.1.4.1.311.', 'Microsoft'],
  ['1.3.6.1.4.1.8072.', 'Net-SNMP'],
  ['1.3.6.1.4.1.674.', 'Dell'],
  ['1.3.6.1.4.1.1916.', 'Extreme'],
  ['1.3.6.1.4.1.41112.', 'Ubiquiti'],
  ['1.3.6.1.4.1.3375.', 'F5'],
  ['1.3.6.1.4.1.25461.', 'Palo Alto Networks'],
  ['1.3.6.1.4.1.2620.', 'Check Point'],
  ['1.3.6.1.4.1.5951.', 'Citrix']
];

function identifySnmp(sysObjectId, sysDescr) {
  const oid = norm(sysObjectId).replace(/^\./, '');
  const d = norm(sysDescr);
  let vendor = null;
  for (const [prefix, v] of ENTERPRISES) if (oid.startsWith(prefix)) vendor = v;
  let platform = null;
  if (/NX-OS/i.test(d) || oid.startsWith('1.3.6.1.4.1.9.12.3.')) platform = 'nxos';
  else if (/Cisco IOS|IOS-XE|IOSXE/i.test(d)) platform = 'ios';
  else if (/junos/i.test(d) || vendor === 'Juniper') platform = 'junos';
  else if (/forti(gate|os)/i.test(d) || vendor === 'Fortinet') platform = 'fortios';
  if (!vendor && platform) vendor = { nxos: 'Cisco', ios: 'Cisco', junos: 'Juniper', fortios: 'Fortinet' }[platform];
  return { vendor, platform };
}

/** TopoForge collector driver that fits a platform guess */
const driverFor = (platform) => ({ ios: 'ios', nxos: 'nxos', junos: 'junos', fortios: 'fortigate' }[platform] || 'auto');

// ------------------------------------------------------------------ category
const CATEGORIES = ['switch', 'router', 'firewall', 'ap', 'phone', 'server', 'other'];

/**
 * caps: LLDP/CDP capability words (any case), platformText: CDP platform / LLDP system description,
 * sysObjectId / sysDescr: from SNMP.
 */
function categorize({ caps = [], platformText = '', sysObjectId = '', sysDescr = '', name = '' } = {}) {
  const c = caps.map((x) => String(x).toLowerCase().replace(/[^a-z]/g, ''));
  const text = `${platformText} ${sysDescr} ${name}`.toLowerCase();
  const has = (...words) => words.some((w) => c.includes(w));
  if (has('phone', 'telephone') || /\b(ip phone|sep[0-9a-f]{12}|polycom|yealink|cisco ip phone|avaya)\b/.test(text)) return 'phone';
  if (has('wlanaccesspoint', 'wlan') || /\b(air-ap|air-cap|access point|aironet|catalyst 91\d\d|\bap\b|unifi|aruba ap|instant ap)/.test(text)) return 'ap';
  if (/forti(gate|os)|palo alto|pan-os|asa\b|adaptive security|srx|check ?point|firepower/.test(text) || /^1\.3\.6\.1\.4\.1\.(12356|25461|2620)\./.test(sysObjectId)) return 'firewall';
  if (has('bridge', 'switch', 'transbridge', 'sourceroutebridge', 'igmp') && !has('router')) return 'switch';
  if (has('bridge', 'switch') && has('router')) return 'switch'; // L3 switch
  if (has('router')) return 'router';
  if (has('station', 'host') || /linux|windows|vmware|esxi|ubuntu|centos|red hat|server/.test(text)) return 'server';
  if (/catalyst|nexus|switch|ex\d{4}|qfx|procurve|aruba \d{4}|cbs\d|sg\d{3}|c29\d\d|c3[5-8]\d\d|c9[2-5]00|n[3579]k/.test(text)) return 'switch';
  if (/isr|asr|router|mx\d{2,3}|cisco\s?\d{4}\b/.test(text)) return 'router';
  return 'other';
}

// ------------------------------------------------------------------ suggestions for the NetBox device
// strong: the role is named after the category; weak: a role that usually holds such devices
const ROLE_STRONG = {
  switch: /switch/i,
  router: /router/i,
  firewall: /firewall/i,
  ap: /access.?point|wireless|wifi|wlan|(^|[^a-z])ap([^a-z]|$)/i,
  phone: /phone|voip|telephon/i,
  server: /server/i,
  other: /other|misc|generic|unknown/i
};
const ROLE_WEAK = {
  switch: /distribution|core|aggregat|leaf|spine|(^|[^a-z])sw([^a-z]|$)|(^|[^a-z])l[23]([^a-z]|$)/i,
  router: /wan|edge|border|(^|[^a-z])rtr([^a-z]|$)|gateway/i,
  firewall: /(^|[^a-z])fw([^a-z]|$)|security|utm/i,
  ap: /radio/i,
  phone: /voice/i,
  server: /host|hypervisor|compute|esx/i,
  other: /^$/
};

/** roles: [{id, name, slug}] -> best role for the category, else the role of the device it was seen from */
function guessRole(category, roles, fallbackRoleId = null) {
  const list = roles || [];
  for (const table of [ROLE_STRONG, ROLE_WEAK]) {
    const re = table[category] || table.other;
    const hit = list.find((r) => re.test(r.name) || re.test(r.slug || ''));
    if (hit) return hit.id;
  }
  if (fallbackRoleId && list.some((r) => r.id === fallbackRoleId)) return fallbackRoleId;
  return null;
}

const loose = (s) => norm(s).toLowerCase().replace(/[^a-z0-9]/g, '');

/** types: [{id, model, part_number, slug}] -> id of the type matching the model, or null */
function guessDeviceType(model, types) {
  const m = loose(model);
  if (!m) return null;
  for (const key of ['part_number', 'model', 'slug']) {
    const hits = (types || []).filter((t) => loose(t[key]) === m);
    if (hits.length === 1) return hits[0].id;
  }
  // "cisco WS-C2960X-48TS-L" from CDP: the model may carry the vendor in front
  const tail = (types || []).filter((t) => [t.part_number, t.model].some((v) => loose(v).length >= 4 && m.endsWith(loose(v))));
  return tail.length === 1 ? tail[0].id : null;
}

/** platforms: [{id, name, slug}] */
function guessPlatform(platform, platforms) {
  if (!platform) return null;
  const want = {
    ios: /ios(?!.*(xr|nx))/i,
    nxos: /nx-?os|nexus/i,
    junos: /junos|juniper/i,
    fortios: /forti/i
  }[platform];
  if (!want) return null;
  const hits = (platforms || []).filter((p) => want.test(p.slug || '') || want.test(p.name || ''));
  return hits.length ? hits[0].id : null;
}

/** NetBox device names are free text; keep them short and without the domain */
function suggestName({ name, sysName, ip }) {
  const n = shortName(name || sysName);
  return n || (ip ? `new-${String(ip).replace(/\./g, '-')}` : '');
}

module.exports = {
  IPV4,
  parseCidr,
  ipInCidr,
  cidrWithin,
  sweepHostCount,
  inScope,
  scopeOf,
  candidateKey,
  shortName,
  identifySnmp,
  driverFor,
  CATEGORIES,
  categorize,
  guessRole,
  guessDeviceType,
  guessPlatform,
  suggestName
};
