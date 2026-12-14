/**
 * Web-SSH security policy
 *  - who may open sessions (admins always; viewers only when enabled)
 *  - which targets are allowed (admin-defined subnets, else topology devices only)
 *  - which TCP ports are allowed
 *  - trust-on-first-use host key store
 *  - one-time WebSocket tickets (the session token never appears in a URL)
 *  - per-user session limits and timeouts
 */
const crypto = require('crypto');
const dns = require('dns');
const net = require('net');
const { db } = require('../db/database');
const { getSetting, setSetting } = require('./settings.service');

// ------------------------------------------------------------------ schema
db.exec(`
  CREATE TABLE IF NOT EXISTS ssh_known_hosts (
    host TEXT NOT NULL,
    port INTEGER NOT NULL,
    key_type TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    accepted_by TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (host, port)
  )
`);

// ------------------------------------------------------------------ settings
const DEFAULTS = {
  viewerAccess: false,
  allowedCidrs: [],
  allowedPorts: [22],
  maxSessionsPerUser: 5,
  idleTimeoutMin: 30,
  maxSessionHours: 8
};

const LIMITS = {
  maxSessionsPerUser: [1, 50],
  idleTimeoutMin: [1, 1440],
  maxSessionHours: [1, 72]
};

function parseList(raw) {
  return String(raw || '')
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Validate one CIDR (IPv4 or IPv6). A bare address counts as a single host. Returns normalized "addr/prefix" or null. */
function normalizeCidr(input) {
  const s = String(input || '').trim();
  if (!s) return null;
  const [addr, prefixRaw, extra] = s.split('/');
  if (extra !== undefined) return null;
  const family = net.isIP(addr);
  if (!family) return null;
  const max = family === 4 ? 32 : 128;
  const prefix = prefixRaw === undefined ? max : Number(prefixRaw);
  if (!/^\d+$/.test(String(prefixRaw ?? max)) || !Number.isInteger(prefix) || prefix < 0 || prefix > max) return null;
  return `${addr}/${prefix}`;
}

function parsePorts(list) {
  const out = [];
  for (const p of list) {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

function clampInt(value, [lo, hi], fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, Math.round(n)));
}

function getConfig() {
  const cidrs = parseList(getSetting('webssh_allowed_cidrs', '')).map(normalizeCidr).filter(Boolean);
  const ports = parsePorts(parseList(getSetting('webssh_allowed_ports', ''))) || [];
  return {
    viewerAccess: getSetting('webssh_viewer_access', '0') === '1',
    allowedCidrs: cidrs,
    allowedPorts: ports.length ? ports : DEFAULTS.allowedPorts,
    maxSessionsPerUser: clampInt(getSetting('webssh_max_sessions_per_user', ''), LIMITS.maxSessionsPerUser, DEFAULTS.maxSessionsPerUser),
    idleTimeoutMin: clampInt(getSetting('webssh_idle_timeout_min', ''), LIMITS.idleTimeoutMin, DEFAULTS.idleTimeoutMin),
    maxSessionHours: clampInt(getSetting('webssh_max_session_hours', ''), LIMITS.maxSessionHours, DEFAULTS.maxSessionHours)
  };
}

/** Validate and store a config update. Throws Error(message) with a user-facing message on invalid input. */
function updateConfig(body = {}) {
  const current = getConfig();
  const next = { ...current };

  if (body.viewerAccess !== undefined) next.viewerAccess = Boolean(body.viewerAccess);

  if (body.allowedCidrs !== undefined) {
    const items = Array.isArray(body.allowedCidrs) ? body.allowedCidrs : parseList(body.allowedCidrs);
    const normalized = [];
    for (const item of items) {
      const c = normalizeCidr(item);
      if (!c) throw new Error(`Invalid subnet: "${item}". Use CIDR notation, for example 10.10.0.0/16.`);
      if (!normalized.includes(c)) normalized.push(c);
    }
    next.allowedCidrs = normalized;
  }

  if (body.allowedPorts !== undefined) {
    const items = Array.isArray(body.allowedPorts) ? body.allowedPorts : parseList(body.allowedPorts);
    const ports = parsePorts(items);
    if (!ports || !ports.length) throw new Error('Allowed ports must be a list of numbers between 1 and 65535.');
    next.allowedPorts = ports;
  }

  for (const key of Object.keys(LIMITS)) {
    if (body[key] !== undefined) {
      const [lo, hi] = LIMITS[key];
      const n = Number(body[key]);
      if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`${key} must be a whole number between ${lo} and ${hi}.`);
      next[key] = n;
    }
  }

  setSetting('webssh_viewer_access', next.viewerAccess ? '1' : '0');
  setSetting('webssh_allowed_cidrs', next.allowedCidrs.join('\n'));
  setSetting('webssh_allowed_ports', next.allowedPorts.join(','));
  setSetting('webssh_max_sessions_per_user', String(next.maxSessionsPerUser));
  setSetting('webssh_idle_timeout_min', String(next.idleTimeoutMin));
  setSetting('webssh_max_session_hours', String(next.maxSessionHours));
  return getConfig();
}

function canUseWebSsh(user) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  return getConfig().viewerAccess;
}

// ------------------------------------------------------------------ targets
function stripZone(addr) {
  return String(addr || '').replace(/%.*$/, '');
}

function familyName(addr) {
  return net.isIP(addr) === 6 ? 'ipv6' : 'ipv4';
}

function normalizeAddress(addr) {
  const a = stripZone(addr);
  // IPv4-mapped IPv6 (::ffff:10.0.0.1) is compared as IPv4
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a);
  return mapped ? mapped[1] : a;
}

function inCidrs(address, cidrs) {
  if (!cidrs.length) return false;
  const list = new net.BlockList();
  for (const c of cidrs) {
    const [a, p] = c.split('/');
    list.addSubnet(a, Number(p), familyName(a));
  }
  return list.check(address, familyName(address));
}

function lookupAll(host, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (!done) { done = true; resolve([]); }
    }, timeoutMs);
    dns.lookup(host, { all: true, verbatim: true }, (err, addrs) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(err ? [] : addrs.map((a) => normalizeAddress(a.address)));
    });
  });
}

function hostOfUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
    return u.hostname.replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
}

/** Every address that belongs to a device drawn in any site (NetBox primary IP and management URL host). */
async function topologyAddresses() {
  const rows = db.prepare(`SELECT netboxIp, url FROM nodes WHERE type != 'remote_peer'`).all();
  const addrs = new Set();
  const hostnames = new Set();
  for (const r of rows) {
    const ip = normalizeAddress(String(r.netboxIp || '').split('/')[0].trim());
    if (net.isIP(ip)) addrs.add(ip);
    const h = hostOfUrl(r.url);
    if (net.isIP(h)) addrs.add(normalizeAddress(h));
    else if (h) hostnames.add(h.toLowerCase());
  }
  for (const h of hostnames) {
    for (const a of await lookupAll(h, 2000)) addrs.add(a);
  }
  return addrs;
}

/**
 * Resolve the requested host and decide whether the user may connect to it.
 * Returns { ok: true, address } (connect to this exact address) or { ok: false, reason }.
 */
async function checkTarget(host, port) {
  const cfg = getConfig();
  const cleanHost = String(host || '').trim().replace(/^\[|\]$/g, '');
  if (!cleanHost) return { ok: false, reason: 'Host is required.' };
  if (!cfg.allowedPorts.includes(port)) {
    return { ok: false, reason: `Port ${port} is not allowed. Allowed ports: ${cfg.allowedPorts.join(', ')}.` };
  }

  const candidates = net.isIP(cleanHost) ? [normalizeAddress(cleanHost)] : await lookupAll(cleanHost);
  if (!candidates.length) return { ok: false, reason: `Cannot resolve host "${cleanHost}".` };
  // Every address the name resolves to must pass; otherwise a DNS answer could switch targets.
  const address = candidates[0];

  if (cfg.allowedCidrs.length) {
    const bad = candidates.find((a) => !inCidrs(a, cfg.allowedCidrs));
    if (bad) return { ok: false, reason: `Target ${bad} is outside the allowed Web-SSH subnets.` };
    return { ok: true, address };
  }

  const known = await topologyAddresses();
  const bad = candidates.find((a) => !known.has(a));
  if (bad) {
    return {
      ok: false,
      reason: `Target ${bad} is not a device in the topology. An administrator can allow management subnets in Web-SSH settings.`
    };
  }
  return { ok: true, address };
}

// ------------------------------------------------------------------ host keys (TOFU)
function parseKeyType(keyBuf) {
  try {
    const len = keyBuf.readUInt32BE(0);
    if (len > 0 && len < 64) return keyBuf.subarray(4, 4 + len).toString('ascii');
  } catch (_) {}
  return 'unknown';
}

function fingerprintOf(keyBuf) {
  return 'SHA256:' + crypto.createHash('sha256').update(keyBuf).digest('base64').replace(/=+$/, '');
}

function getKnownHost(host, port) {
  return db.prepare('SELECT * FROM ssh_known_hosts WHERE host = ? AND port = ?').get(host, port) || null;
}

function saveKnownHost(host, port, keyType, fingerprint, acceptedBy) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO ssh_known_hosts (host, port, key_type, fingerprint, first_seen_at, last_seen_at, accepted_by)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(host, port) DO UPDATE SET key_type = excluded.key_type, fingerprint = excluded.fingerprint,
      first_seen_at = excluded.first_seen_at, last_seen_at = excluded.last_seen_at, accepted_by = excluded.accepted_by
  `).run(host, port, keyType, fingerprint, now, now, acceptedBy);
}

function touchKnownHost(host, port) {
  db.prepare('UPDATE ssh_known_hosts SET last_seen_at = ? WHERE host = ? AND port = ?').run(Date.now(), host, port);
}

function listKnownHosts() {
  return db.prepare('SELECT * FROM ssh_known_hosts ORDER BY host, port').all().map((r) => ({
    host: r.host,
    port: r.port,
    keyType: r.key_type,
    fingerprint: r.fingerprint,
    firstSeenAt: r.first_seen_at,
    lastSeenAt: r.last_seen_at,
    acceptedBy: r.accepted_by
  }));
}

function deleteKnownHost(host, port) {
  return db.prepare('DELETE FROM ssh_known_hosts WHERE host = ? AND port = ?').run(host, port).changes;
}

// ------------------------------------------------------------------ one-time tickets
const TICKET_TTL_MS = 30 * 1000;
const tickets = new Map();

function issueTicket(user) {
  const now = Date.now();
  for (const [t, v] of tickets) if (v.exp < now) tickets.delete(t);
  if (tickets.size > 10000) tickets.clear(); // defensive bound
  const ticket = crypto.randomBytes(32).toString('base64url');
  tickets.set(ticket, { userId: user.id, exp: now + TICKET_TTL_MS });
  return { ticket, expiresInSec: TICKET_TTL_MS / 1000 };
}

/** Consume a ticket (single use). Returns the user id or null. */
function redeemTicket(ticket) {
  if (typeof ticket !== 'string' || ticket.length < 20) return null;
  const entry = tickets.get(ticket);
  tickets.delete(ticket);
  if (!entry || entry.exp < Date.now()) return null;
  return entry.userId;
}

// ------------------------------------------------------------------ session accounting
const activeSessions = new Map(); // userId -> count

function sessionCount(userId) {
  return activeSessions.get(userId) || 0;
}

function sessionOpened(userId) {
  activeSessions.set(userId, sessionCount(userId) + 1);
}

function sessionClosed(userId) {
  const n = sessionCount(userId) - 1;
  if (n > 0) activeSessions.set(userId, n);
  else activeSessions.delete(userId);
}

module.exports = {
  getConfig,
  updateConfig,
  canUseWebSsh,
  checkTarget,
  normalizeCidr,
  inCidrs,
  parseKeyType,
  fingerprintOf,
  getKnownHost,
  saveKnownHost,
  touchKnownHost,
  listKnownHosts,
  deleteKnownHost,
  issueTicket,
  redeemTicket,
  sessionCount,
  sessionOpened,
  sessionClosed,
  TICKET_TTL_MS
};
