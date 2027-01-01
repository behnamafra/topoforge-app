'use strict';
// Phase 13: secrets masking, normalizing and the line diff (pure, no database)
const assert = require('assert');
const { maskSecrets, normalize, hashOf, diffLines, MASK } = require('./configs.calc');
let n = 0;
const t = (name, fn) => { fn(); n++; };
const has = (text, s) => assert.ok(text.includes(s), `missing: ${s}\n${text}`);
const hasNot = (text, s) => assert.ok(!text.includes(s), `still visible: ${s}\n${text}`);

const IOS = [
  'Building configuration...', 'Current configuration : 2817 bytes', '!',
  '! Last configuration change at 09:12:44 IRST Tue Dec 29 2026 by netops',
  'hostname ACC-FL2-01', 'service password-encryption', 'enable secret 5 $1$mERr$hx5rVt7rPNoS4',
  'username netops privilege 15 secret 5 $1$Xk2c$Q0sWw7Ruyv1Gk', 'username backup privilege 1 password 7 0822455D0A16',
  'ntp clock-period 36029056', 'interface Vlan10', ' description password reset desk',
  ' standby 1 authentication md5 key-string HsrpKey2026', 'ip ospf message-digest-key 1 md5 7 094F471A1A0A',
  'snmp-server community Publ1cR0 RO', 'snmp-server user nms g v3 auth sha AuthPass123 priv aes 128 PrivPass123',
  'tacacs-server host 10.0.0.5 key 7 104D000A0618', 'radius-server key Rad1usKey', 'crypto isakmp key VpnPsk2026 address 203.0.113.10',
  'key chain OSPF-KEYS', ' key 1', '  key-string 7 0457', 'line vty 0 4', ' password 7 110A1016141D', 'end'
].join('\n');

t('IOS: every secret hidden, names and structure kept', () => {
  const { text, count } = maskSecrets(IOS, 'ios');
  for (const s of ['hx5rVt7rPNoS4', 'Q0sWw7Ruyv1Gk', '0822455D0A16', 'HsrpKey2026', '094F471A1A0A', 'Publ1cR0', 'AuthPass123', 'PrivPass123', '104D000A0618', 'Rad1usKey', 'VpnPsk2026', '0457', '110A1016141D']) hasNot(text, s);
  for (const s of ['enable secret 5 •••', 'snmp-server community ••• RO', 'crypto isakmp key ••• address 203.0.113.10', 'key chain OSPF-KEYS', ' key 1', 'service password-encryption', ' description password reset desk']) has(text, s);
  assert.ok(count >= 13, `count ${count}`);
});

t('NX-OS, Junos and FortiOS', () => {
  const nx = maskSecrets('username admin password 5 $5$KLMN$abc  role network-admin\nsnmp-server community N9kComm group network-operator\ntacacs-server key 7 "N9kTacKey"', 'nxos').text;
  hasNot(nx, '$5$KLMN'); hasNot(nx, 'N9kComm'); hasNot(nx, 'N9kTacKey'); has(nx, 'role network-admin');
  const j = maskSecrets('set system root-authentication encrypted-password "$6$abcd$Root"\nset snmp community JunComm authorization read-only\nset security ike policy P pre-shared-key ascii-text "$9$Psk"\nset protocols ospf area 0 interface ge-0/0/1.0 authentication md5 1 key "$9$Md5"', 'junos-set').text;
  for (const s of ['$6$abcd', 'JunComm', '$9$Psk', '$9$Md5']) hasNot(j, s);
  has(j, 'pre-shared-key ascii-text •••');
  const f = maskSecrets([
    'config system admin', '    edit "admin"', '        set password ENC SH2nlSm9Vbrz', '    next', 'end',
    'config system snmp community', '    edit 1', '        set name "FgtCommunity"', '    next', 'end',
    'config firewall address', '    edit "srv"', '        set name "keep-me"', '    next', 'end',
    'config vpn certificate local', '    edit "c"', '        set private-key "-----BEGIN ENCRYPTED PRIVATE KEY-----', 'abcdefgh', '-----END ENCRYPTED PRIVATE KEY-----"',
    '        set certificate "-----BEGIN CERTIFICATE-----', 'PUBLIC', '-----END CERTIFICATE-----"', '    next', 'end',
    'config system interface', '    edit "port1"', '        set keepalive 10', '    next', 'end'
  ].join('\n'), 'fortios').text;
  for (const s of ['SH2nlSm9Vbrz', 'FgtCommunity', 'abcdefgh']) hasNot(f, s);
  for (const s of ['set name "keep-me"', 'set private-key •••', 'PUBLIC', 'set keepalive 10']) has(f, s);
});

t('a private key anywhere is hidden', () => {
  const x = maskSecrets('a\n-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----\nb', 'ios').text;
  hasNot(x, 'MIIEow'); has(x, `${MASK} (private key)`); has(x, '\nb');
});

t('normalize drops the lines that change on every read', () => {
  const a = normalize(IOS, 'ios');
  const b = normalize(IOS.replace('09:12:44', '10:00:01').replace('2817 bytes', '2830 bytes').replace('36029056', '36029100').replace(/\n/g, '\r\n'), 'ios');
  assert.strictEqual(a, b);
  assert.strictEqual(hashOf(a), hashOf(b));
  hasNot(a, 'Building configuration'); hasNot(a, 'ntp clock-period');
  // FortiOS: a new ENC value on every backup, a new conf_file_ver and the user of the backup
  const f1 = '#config-version=FGT100F-7.4.4-FW-build2662:opmode=0:vdom=0:user=api1\n#conf_file_ver=111\nconfig system admin\n    edit "admin"\n        set password ENC AAAA\n    next\nend';
  const f2 = f1.replace('user=api1', 'user=api2').replace('=111', '=222').replace('ENC AAAA', 'ENC BBBB');
  assert.strictEqual(hashOf(normalize(f1, 'fortios')), hashOf(normalize(f2, 'fortios')));
  assert.notStrictEqual(hashOf(normalize(f1, 'fortios')), hashOf(normalize(f1.replace('7.4.4', '7.4.5'), 'fortios')));
});

t('diff of a one-line change shows that line', () => {
  const a = normalize(IOS, 'ios');
  const b = a.replace('hostname ACC-FL2-01', 'hostname ACC-FL2-02');
  const d = diffLines(a, b);
  assert.deepStrictEqual([d.added, d.removed, d.hunks.length], [1, 1, 1]);
  const changed = d.hunks[0].lines.filter((l) => l.t !== ' ');
  assert.deepStrictEqual(changed.map((l) => `${l.t}${l.text}`), ['-hostname ACC-FL2-01', '+hostname ACC-FL2-02']);
  assert.ok(d.hunks[0].lines.length <= 7);
});

t('diff: additions, removals, separate hunks, identical, empty', () => {
  const base = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
  const next = base.slice();
  next.splice(2, 1); // remove line 3
  next.splice(30, 0, 'new A', 'new B'); // add two lines far away
  const d = diffLines(base.join('\n'), next.join('\n'));
  assert.deepStrictEqual([d.added, d.removed, d.hunks.length], [2, 1, 2]);
  assert.strictEqual(d.hunks[0].lines.find((l) => l.t === '-').a, 3);
  assert.deepStrictEqual(d.hunks[1].lines.filter((l) => l.t === '+').map((l) => l.text), ['new A', 'new B']);
  assert.deepStrictEqual(diffLines('x\ny', 'x\ny'), { added: 0, removed: 0, hunks: [], truncated: false });
  const e = diffLines('', 'a\nb');
  assert.deepStrictEqual([e.added, e.removed], [2, 0]);
});

t('diff: random edits reproduce the new text', () => {
  let seed = 7;
  const rnd = (m) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % m; };
  for (let round = 0; round < 30; round++) {
    const a = Array.from({ length: 60 + rnd(60) }, () => `v${rnd(12)}`);
    const b = a.slice();
    for (let k = 0; k < 1 + rnd(15); k++) {
      const p = rnd(b.length + 1);
      if (rnd(2)) b.splice(p, 1); else b.splice(p, 0, `n${rnd(12)}`);
    }
    const d = diffLines(a.join('\n'), b.join('\n'), { context: 100000 });
    const rebuilt = d.hunks.flatMap((h) => h.lines.filter((l) => l.t !== '-').map((l) => l.text));
    const kept = d.hunks.length ? rebuilt : a;
    assert.deepStrictEqual(kept, b, `round ${round}`);
  }
});

console.log(`configs.calc: ${n} passed, 0 failed`);
