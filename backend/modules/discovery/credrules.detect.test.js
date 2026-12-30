// 8.2.0 brand detection (node credrules.detect.test.js)
const { detectDriver: d } = require('./credrules.detect');
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) pass++; else { fail++; console.log('FAIL', n, JSON.stringify(x ?? '')); } };
const cases = [
  [{ platform: 'cisco-ios' }, 'ios'], [{ platform: 'Cisco IOS-XE' }, 'ios'], [{ platform: 'cisco-nx-os' }, 'nxos'],
  [{ platform: 'NX-OS' }, 'nxos'], [{ platform: 'juniper-junos' }, 'junos'], [{ platform: 'fortinet-fortios' }, 'fortigate'],
  [{ platform: 'FortiOS 7.4' }, 'fortigate'], [{ platform: 'cisco-ios-xr' }, null],
  [{ manufacturer: 'Fortinet', model: 'FortiGate 100F' }, 'fortigate'], [{ manufacturer: 'Juniper', model: 'EX4300' }, 'junos'],
  [{ manufacturer: 'Cisco', model: 'N5K-C5672UP' }, 'nxos'], [{ manufacturer: 'Cisco', model: 'Nexus 5672UP' }, 'nxos'],
  [{ manufacturer: 'Cisco', model: 'N9K-C93180YC-EX' }, 'nxos'], [{ manufacturer: 'Cisco', model: 'C9200L-48P-4G' }, 'ios'],
  [{ manufacturer: 'Cisco', model: 'WS-C2960X-48TS-L' }, 'ios'], [{ manufacturer: 'Cisco', model: 'ASR9006' }, null],
  [{ read: 'fortios' }, 'fortigate'], [{ read: 'nxos' }, 'nxos'], [{}, null], [{ manufacturer: 'HPE' }, null],
  [{ platform: 'something-else', manufacturer: 'Fortinet' }, 'fortigate']
];
for (const [input, want] of cases) {
  const got = d(input).driver;
  ok(JSON.stringify(input), got === want, { got, want });
}
ok('says where it came from', d({ platform: 'cisco-ios' }).by === 'NetBox platform' && d({ read: 'junos' }).by === 'read from the device');
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
