// Phase 5 pure helpers (node newdevices.classify.test.js)
const C = require('./newdevices.classify');
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) pass++; else { fail++; console.log('FAIL', n, JSON.stringify(x ?? '').slice(0, 300)); } };

ok('parse cidr clears host bits', C.parseCidr('10.1.2.77/24')?.cidr === '10.1.2.0/24');
ok('bare IP = /32', C.parseCidr('10.1.2.3')?.cidr === '10.1.2.3/32');
ok('reject /4 and junk', !C.parseCidr('10.0.0.0/4') && !C.parseCidr('10.0.0/24') && !C.parseCidr('999.1.1.1/24'));
ok('ip in cidr', C.ipInCidr('10.1.2.254', '10.1.2.0/24') && !C.ipInCidr('10.1.3.1', '10.1.2.0/24'));
ok('cidr within', C.cidrWithin('10.1.2.0/26', '10.1.0.0/16') && !C.cidrWithin('10.0.0.0/8', '10.1.0.0/16'));
ok('host count', C.sweepHostCount(C.parseCidr('10.0.0.0/22')) === 1022 && C.sweepHostCount(C.parseCidr('10.0.0.5/32')) === 1);
const subnets = [{ cidr: '10.1.0.0/16', siteId: 's1' }];
ok('scopeOf', C.scopeOf('10.1.9.9', subnets)?.siteId === 's1' && !C.inScope('172.16.0.1', subnets));

ok('key prefers serial', C.candidateKey({ serial: 'foc1', ip: '10.0.0.1', name: 'x' }) === 'sn:FOC1');
ok('key falls back to ip then short name', C.candidateKey({ ip: '10.0.0.1' }) === 'ip:10.0.0.1' && C.candidateKey({ name: 'SW-1.corp.local' }) === 'name:sw-1');
ok('no key without data', C.candidateKey({}) === null);

ok('identify nxos', C.identifySnmp('1.3.6.1.4.1.9.12.3.1.3.1812', 'Cisco NX-OS(tm) n9000').platform === 'nxos');
ok('identify ios', C.identifySnmp('.1.3.6.1.4.1.9.1.1208', 'Cisco IOS Software, C2960X').platform === 'ios');
ok('identify forti', JSON.stringify(C.identifySnmp('1.3.6.1.4.1.12356.101.1.1', 'FortiGate-100F')) === JSON.stringify({ vendor: 'Fortinet', platform: 'fortios' }));
ok('identify unknown vendor', C.identifySnmp('1.3.6.1.4.1.14988.1', 'RouterOS').vendor === 'MikroTik');
ok('driver for platform', C.driverFor('fortios') === 'fortigate' && C.driverFor(null) === 'auto');

ok('cdp switch', C.categorize({ caps: ['Switch', 'IGMP'] }) === 'switch');
ok('L3 switch stays switch', C.categorize({ caps: ['Router', 'Switch', 'IGMP'] }) === 'switch');
ok('lldp router', C.categorize({ caps: ['Router'] }) === 'router');
ok('phone', C.categorize({ caps: ['Host', 'Phone'], platformText: 'Cisco IP Phone 8841' }) === 'phone');
ok('ap', C.categorize({ caps: ['WLAN Access Point'], platformText: 'cisco AIR-AP2802I-E-K9' }) === 'ap');
ok('firewall by platform', C.categorize({ caps: ['Router'], platformText: 'FortiGate-60F' }) === 'firewall');
ok('server', C.categorize({ caps: ['Station'], platformText: 'VMware ESXi 7.0' }) === 'server');
ok('sweep only sysDescr', C.categorize({ sysDescr: 'Cisco IOS Software, C2960X Software', sysObjectId: '1.3.6.1.4.1.9.1.1208' }) === 'switch');
ok('nothing -> other', C.categorize({}) === 'other');

const roles = [{ id: 1, name: 'Core Switch', slug: 'core-switch' }, { id: 2, name: 'Firewall', slug: 'firewall' }, { id: 3, name: 'Wireless AP', slug: 'ap' }];
ok('role by category', C.guessRole('switch', roles) === 1 && C.guessRole('firewall', roles) === 2 && C.guessRole('ap', roles) === 3);
ok('role fallback to neighbour role', C.guessRole('phone', roles, 2) === 2 && C.guessRole('phone', roles, 99) === null);
const types = [{ id: 10, model: 'Catalyst 2960X-48TS-L', part_number: 'WS-C2960X-48TS-L', slug: 'ws-c2960x-48ts-l' }, { id: 11, model: 'FortiGate 100F', part_number: 'FG-100F', slug: 'fg-100f' }];
ok('type by part number', C.guessDeviceType('WS-C2960X-48TS-L', types) === 10);
ok('type with vendor prefix', C.guessDeviceType('cisco WS-C2960X-48TS-L', types) === 10);
ok('type unknown', C.guessDeviceType('C9300-48P', types) === null && C.guessDeviceType('', types) === null);
const plats = [{ id: 5, name: 'Cisco IOS', slug: 'cisco-ios' }, { id: 6, name: 'Cisco NX-OS', slug: 'cisco-nx-os' }];
ok('platform', C.guessPlatform('nxos', plats) === 6 && C.guessPlatform('ios', plats) === 5 && C.guessPlatform('junos', plats) === null);
ok('name drops domain / falls back to IP', C.suggestName({ name: 'sw9.corp.local' }) === 'sw9' && C.suggestName({ ip: '10.0.0.9' }) === 'new-10-0-0-9');

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
