// 9.5.0: compare interface names written in different ways (same rules as frontend/src/utils/ifname.js)
// GigabitEthernet1/0/1 = Gi1/0/1 = gi1/0/1, Port-channel10 = Po10, xe-0/0/1.0 = xe-0/0/1
const LONG = [
  ['hundredgigabitethernet', 'hu'], ['hundredgige', 'hu'], ['fortygigabitethernet', 'fo'], ['fortygige', 'fo'],
  ['twentyfivegigabitethernet', 'twe'], ['twentyfivegige', 'twe'], ['tengigabitethernet', 'te'], ['tengige', 'te'],
  ['gigabitethernet', 'gi'], ['fastethernet', 'fa'], ['port-channel', 'po'], ['portchannel', 'po'],
  ['bundle-ether', 'be'], ['management', 'mgmt'], ['ethernet', 'eth'], ['vlan', 'vl'], ['loopback', 'lo']
];
function ifKey(name) {
  let s = String(name || '').trim().toLowerCase().replace(/\s+/g, '');
  for (const [long, short] of LONG) {
    if (s.startsWith(long)) {
      s = short + s.slice(long.length);
      break;
    }
  }
  return s.replace(/^(xe|ge|et|ae)-(.+)\.0$/, '$1-$2');
}

module.exports = { ifKey };
