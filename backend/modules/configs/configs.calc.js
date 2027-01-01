'use strict';
/**
 * Phase 13: pure parts of the configuration archive (no database, no network).
 *
 *   maskSecrets(text, format)   passwords, keys, communities and private keys -> •••
 *   normalize(text, format)     masked, without the lines that change on every read -> what is compared and hashed
 *   diffLines(a, b)             line diff with context (Myers), for the Configs tab and the change alert
 *
 * FortiOS encrypts each ENC value again on every backup, and IOS rewrites "ntp clock-period" by itself:
 * comparing the normalized text keeps those from looking like changes.
 */
const crypto = require('crypto');

const MASK = '•••';
const FORMATS = ['ios', 'nxos', 'junos-set', 'fortios'];

// ------------------------------------------------------------------ secrets
const CISCO_RULES = [
  // enable secret 5 x · username u privilege 15 secret 5 x · password 7 x · NX-OS username u password 5 x role r
  /(\b(?:secret|password)\s+(?:\d{1,2}\s+)?)("[^"]*"|\S+)/gi,
  // key-string / key 7 x / authentication-key / pre-shared-key / crypto isakmp key x address …
  /(\b(?:key-string|authentication-key|pre-shared-key)\s+(?:\d{1,2}\s+)?)(?!md5\b|sha\b|\d{1,2}\s+(?:md5|sha)\b)("[^"]*"|\S+)/gi,
  /(\bkey\s+(?:\d{1,2}\s+)?)(?!\d+\s*$)(?!chain\b|config-key\b|generate\b|zeroize\b|pubkey-chain\b|storage\b|md5\b|sha\b|\d{1,2}\s+(?:md5|sha)\b)("[^"]*"|[^\s-]\S*)/gi,
  // ip ospf message-digest-key 1 md5 7 x · standby 1 authentication md5 key-string x (key-string rule masks that one)
  /(\bmd5\s+(?:\d{1,2}\s+)?)(?!key-string\b|key-chain\b|key\b)("[^"]*"|\S+)/gi,
  // snmp-server community x RO · snmp-server user u g v3 auth sha x priv aes 128 y
  /(\bsnmp-server\s+community\s+)(\S+)/gi,
  /(\bauth\s+(?:md5|sha\S*)\s+)(\S+)/gi,
  /(\bpriv\s+(?:(?:aes|aes-\d+|des|3des)(?:\s+\d+)?\s+)?)(?!localizedkey\b)(\S+)/gi,
  /(\bwpa-psk\s+(?:ascii|hex)\s+(?:\d\s+)?)(\S+)/gi
];
const JUNOS_RULES = [
  /(\b(?:encrypted-password|secret|authentication-key|ascii-text|hexadecimal|simple-password|password)\s+)("[^"]*"|\S+)/gi,
  /(\bkey\s+)(?!ascii-text\b|hexadecimal\b)("[^"]*"|\S+)/gi,
  /(^set\s+snmp\s+community\s+)(\S+)/gi,
  /(^set\s+snmp\s+.*\bauthentication-(?:md5|sha)\s+authentication-(?:password|key)\s+)("[^"]*"|\S+)/gi
];
// FortiOS: "set <field> <value>" where the field is a secret
const FORTI_SECRET_FIELD = /^(?:[\w-]*-)?(?:password|passwd|passphrase|psksecret|secret|key|pwd|psk|auth-key|private-key|pre-shared-key|community|token|api-key|sso-password)$/i;

function maskFortiLine(line, ctx) {
  const m = line.match(/^(\s*set\s+)(\S+)(\s+)(.*)$/);
  if (!m) return { line, masked: false };
  const [, pre, field, sp, value] = m;
  const inSnmpCommunity = /^config system snmp community$/.test(ctx.block || '');
  if (!(FORTI_SECRET_FIELD.test(field) || (inSnmpCommunity && field === 'name'))) return { line, masked: false };
  // a quoted value that goes on over the next lines (certificates and keys)
  if (value.startsWith('"') && !/"\s*$/.test(value.slice(1))) ctx.openQuote = true;
  return { line: `${pre}${field}${sp}${MASK}`, masked: true };
}

/** @returns {{ text: string, count: number }} */
function maskSecrets(text, format) {
  const lines = String(text || '').split('\n');
  const out = [];
  let count = 0;
  let inPem = false;
  const ctx = { block: '', blocks: [], openQuote: false };
  for (const raw of lines) {
    let line = raw;
    if (ctx.openQuote) {
      // the rest of a masked multi-line value
      if (/"\s*$/.test(line)) ctx.openQuote = false;
      continue;
    }
    if (format === 'fortios') {
      const c = line.match(/^\s*config\s+(.+?)\s*$/);
      if (c) { ctx.blocks.push(`config ${c[1]}`); ctx.block = ctx.blocks[ctx.blocks.length - 1]; }
      else if (/^\s*end\s*$/.test(line)) { ctx.blocks.pop(); ctx.block = ctx.blocks[ctx.blocks.length - 1] || ''; }
      const r = maskFortiLine(line, ctx);
      if (r.masked) count++;
      out.push(r.line);
      continue;
    }
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(line)) {
      inPem = true;
      out.push(line.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----.*$/, `${MASK} (private key)`));
      count++;
      if (/-----END [A-Z ]*PRIVATE KEY-----/.test(line)) inPem = false;
      continue;
    }
    if (inPem) {
      if (/-----END [A-Z ]*PRIVATE KEY-----/.test(line)) inPem = false;
      continue;
    }
    const rules = format === 'junos-set' ? JUNOS_RULES : CISCO_RULES;
    if (format !== 'junos-set' && /^\s*(description|banner|remark)\b/i.test(line)) { out.push(line); continue; }
    for (const re of rules) {
      line = line.replace(re, (all, pre, val) => {
        if (val === MASK) return all;
        count++;
        return `${pre}${MASK}`;
      });
    }
    out.push(line);
  }
  return { text: out.join('\n'), count };
}

// ------------------------------------------------------------------ normalize
const VOLATILE = {
  ios: [/^Building configuration/, /^Current configuration\s*:/, /^! Last configuration change/, /^! NVRAM config last updated/, /^! No configuration change since last restart/, /^ntp clock-period\b/],
  nxos: [/^!Command:/, /^!Time:/, /^!Running configuration last done at/],
  'junos-set': [/^## Last commit/, /^## Last changed/],
  fortios: [/^#conf_file_ver=/, /^#buildno=/]
};

function normalize(text, format) {
  const masked = maskSecrets(String(text || '').replace(/\r\n?/g, '\n'), format).text;
  const drop = VOLATILE[format] || [];
  const lines = [];
  for (let line of masked.split('\n')) {
    line = line.replace(/\s+$/, '');
    if (drop.some((re) => re.test(line))) continue;
    if (format === 'fortios' && line.startsWith('#config-version=')) line = line.replace(/:user=\S*/, '');
    lines.push(line);
  }
  while (lines.length && !lines[0]) lines.shift();
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines.join('\n');
}

const hashOf = (normalized) => crypto.createHash('sha256').update(normalized).digest('hex');

// ------------------------------------------------------------------ diff
/** Myers O(ND) on the middle part (common start and end removed first); falls back to "replace all" past maxD */
function editScript(a, b, maxD = 4000) {
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length, eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const A = a.slice(s, ea), B = b.slice(s, eb);
  const N = A.length, M = B.length;
  const ops = [];
  for (let i = 0; i < s; i++) ops.push(['=', i, i]);
  let mid = null;
  if (N === 0 || M === 0) {
    mid = [];
    for (let i = 0; i < N; i++) mid.push(['-', s + i, null]);
    for (let j = 0; j < M; j++) mid.push(['+', null, s + j]);
  } else {
    const max = Math.min(N + M, maxD);
    const off = max;
    const V = new Int32Array(2 * max + 2);
    const trace = [];
    let found = -1;
    for (let d = 0; d <= max && found < 0; d++) {
      trace.push(V.slice(off - d - 1 < 0 ? 0 : off - d - 1, off + d + 2));
      for (let k = -d; k <= d; k += 2) {
        let x = (k === -d || (k !== d && V[off + k - 1] < V[off + k + 1])) ? V[off + k + 1] : V[off + k - 1] + 1;
        let y = x - k;
        while (x < N && y < M && A[x] === B[y]) { x++; y++; }
        V[off + k] = x;
        if (x >= N && y >= M) { found = d; break; }
      }
    }
    if (found < 0) {
      mid = [];
      for (let i = 0; i < N; i++) mid.push(['-', s + i, null]);
      for (let j = 0; j < M; j++) mid.push(['+', null, s + j]);
    } else {
      // walk back through the saved V of each d
      mid = [];
      let x = N, y = M;
      for (let d = found; d > 0; d--) {
        const Vd = trace[d]; // V as it was before step d (indices off-d-1 .. off+d+1)
        const base = off - d - 1 < 0 ? 0 : off - d - 1;
        const get = (k) => Vd[off + k - base];
        const k = x - y;
        const prevK = (k === -d || (k !== d && get(k - 1) < get(k + 1))) ? k + 1 : k - 1;
        const prevX = get(prevK);
        const prevY = prevX - prevK;
        while (x > prevX && y > prevY) { mid.push(['=', s + x - 1, s + y - 1]); x--; y--; }
        if (prevK === k + 1) { mid.push(['+', null, s + y - 1]); y--; } else { mid.push(['-', s + x - 1, null]); x--; }
      }
      while (x > 0 && y > 0) { mid.push(['=', s + x - 1, s + y - 1]); x--; y--; }
      mid.reverse();
    }
  }
  ops.push(...mid);
  for (let i = 0; i < a.length - ea; i++) ops.push(['=', ea + i, eb + i]);
  return ops;
}

/**
 * @returns {{ added: number, removed: number, hunks: Array<{ aStart:number, aLen:number, bStart:number, bLen:number,
 *            lines: Array<{ t: ' '|'-'|'+', a: number|null, b: number|null, text: string }> }>, truncated: boolean }}
 * Line numbers start at 1.
 */
function diffLines(aText, bText, { context = 3, maxLines = 5000 } = {}) {
  const a = aText === '' ? [] : String(aText).split('\n');
  const b = bText === '' ? [] : String(bText).split('\n');
  const ops = editScript(a, b);
  let added = 0, removed = 0;
  for (const o of ops) { if (o[0] === '+') added++; else if (o[0] === '-') removed++; }
  const hunks = [];
  let shown = 0, truncated = false;
  let i = 0;
  while (i < ops.length) {
    if (ops[i][0] === '=') { i++; continue; }
    let start = Math.max(0, i - context);
    if (hunks.length) {
      const last = hunks[hunks.length - 1];
      if (start <= last._end) start = last._end; // joins the previous hunk
    }
    let j = i;
    let lastChange = i;
    while (j < ops.length) {
      if (ops[j][0] !== '=') lastChange = j;
      else if (j - lastChange > 2 * context) break;
      j++;
    }
    const end = Math.min(ops.length, lastChange + context + 1);
    const prev = hunks.length && start === hunks[hunks.length - 1]._end ? hunks[hunks.length - 1] : null;
    const h = prev || { lines: [], _end: 0 };
    for (let k = start; k < end; k++) {
      const [t, ai, bi] = ops[k];
      if (shown >= maxLines) { truncated = true; break; }
      h.lines.push({ t: t === '=' ? ' ' : t, a: ai === null ? null : ai + 1, b: bi === null ? null : bi + 1, text: t === '+' ? b[bi] : a[ai] });
      shown++;
    }
    h._end = end;
    if (!prev) hunks.push(h);
    if (truncated) break;
    i = end;
  }
  for (const h of hunks) {
    const as = h.lines.filter((l) => l.a !== null), bs = h.lines.filter((l) => l.b !== null);
    h.aStart = as.length ? as[0].a : 0; h.aLen = as.length;
    h.bStart = bs.length ? bs[0].b : 0; h.bLen = bs.length;
    delete h._end;
  }
  return { added, removed, hunks, truncated };
}

module.exports = { MASK, FORMATS, maskSecrets, normalize, hashOf, diffLines, editScript };
