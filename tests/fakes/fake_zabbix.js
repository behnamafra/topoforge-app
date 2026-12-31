// fake Zabbix 7 JSON-RPC for the device panel tests (port 8098, /api_jsonrpc.php, token zbx-test)
const http = require('http');
const NOW = () => Math.floor(Date.now() / 1000);
const hosts = [
  { hostid: '10101', parentTemplates: [{ templateid: '1', name: 'Cisco IOS by SNMP' }], host: 'DIST-B1-01', name: 'DIST-B1-01', status: '0', maintenance_status: '0', interfaces: [{ type: '2', ip: '127.0.0.11', dns: '', main: '1', available: '1', error: '' }] },
  { hostid: '10201', parentTemplates: [{ templateid: '2', name: 'Custom Linux' }], host: 'acc-fl2-01.lab', name: 'ACC-FL2-01', status: '0', maintenance_status: '0', interfaces: [{ type: '2', ip: '10.99.99.99', dns: '', main: '1', available: '2', error: 'Timeout while connecting to "10.99.99.99:161".' }] }
];
const tag = (v) => [{ tag: 'component', value: v }];
const items = [
  { itemid: '1', hostid: '10101', name: 'CPU utilization (1)', key_: 'system.cpu.util[cpmCPUTotal5minRev.1]', lastvalue: '23.5', units: '%', value_type: '0', tags: tag('cpu') },
  { itemid: '2', hostid: '10101', name: 'CPU utilization (2)', key_: 'system.cpu.util[cpmCPUTotal5minRev.2]', lastvalue: '61', units: '%', value_type: '0', tags: tag('cpu') },
  { itemid: '3', hostid: '10101', name: 'Memory utilization', key_: 'vm.memory.util[vm.memory.util.1]', lastvalue: '48.2', units: '%', value_type: '0', tags: tag('memory') },
  { itemid: '4', hostid: '10101', name: 'Temperature: chassis', key_: 'sensor.temp.value[ciscoEnvMonTemperatureValue.1]', lastvalue: '41', units: '°C', value_type: '3', tags: tag('environment') },
  { itemid: '5', hostid: '10101', name: 'Temperature: inlet', key_: 'sensor.temp.value[ciscoEnvMonTemperatureValue.2]', lastvalue: '47', units: '°C', value_type: '3', tags: tag('environment') },
  { itemid: '6', hostid: '10101', name: 'Uptime (hardware)', key_: 'system.hw.uptime[hrSystemUptime.0]', lastvalue: String(12 * 86400 + 3 * 3600), units: 'uptime', value_type: '3', tags: tag('system') },
  { itemid: '7', hostid: '10101', name: 'ICMP ping', key_: 'icmpping', lastvalue: '1', units: '', value_type: '3', tags: tag('health') },
  { itemid: '8', hostid: '10101', name: 'ICMP response time', key_: 'icmppingsec', lastvalue: '0.0042', units: 's', value_type: '0', tags: tag('health') },
  { itemid: '9', hostid: '10101', name: 'ICMP loss', key_: 'icmppingloss', lastvalue: '0', units: '%', value_type: '0', tags: tag('health') },
  { itemid: '10', hostid: '10101', name: 'Hardware serial', key_: 'system.hw.serialnumber', lastvalue: 'ZBXSERIAL1', units: '', value_type: '1', tags: tag('system') },
  { itemid: '101', hostid: '10101', name: 'Interface Gi1/0/1(Uplink to core): Bits received', key_: 'net.if.in[ifHCInOctets.1]', lastvalue: '450000000', units: 'bps', value_type: '3', tags: [{ tag: 'component', value: 'network' },{ tag: 'interface', value: 'Gi1/0/1' },{ tag: 'description', value: 'Uplink to core' }] },
  { itemid: '102', hostid: '10101', name: 'Interface Gi1/0/1(Uplink to core): Bits sent', key_: 'net.if.out[ifHCOutOctets.1]', lastvalue: '120000000', units: 'bps', value_type: '3', tags: [{ tag: 'component', value: 'network' },{ tag: 'interface', value: 'Gi1/0/1' },{ tag: 'description', value: 'Uplink to core' }] },
  { itemid: '103', hostid: '10101', name: 'Interface Gi1/0/1(Uplink to core): Operational status', key_: 'net.if.status[ifOperStatus.1]', lastvalue: '1', units: '', value_type: '3', tags: [{ tag: 'component', value: 'network' },{ tag: 'interface', value: 'Gi1/0/1' },{ tag: 'description', value: 'Uplink to core' }] },
  { itemid: '104', hostid: '10101', name: 'Interface Gi1/0/1(Uplink to core): Speed', key_: 'net.if.speed[ifHighSpeed.1]', lastvalue: '1000000000', units: 'bps', value_type: '3', tags: [{ tag: 'component', value: 'network' },{ tag: 'interface', value: 'Gi1/0/1' },{ tag: 'description', value: 'Uplink to core' }] },
  { itemid: '105', hostid: '10101', name: 'Interface Gi1/0/1(Uplink to core): Inbound packets with errors', key_: 'net.if.in.errors[ifInErrors.1]', lastvalue: '0.5', units: '', value_type: '0', tags: [{ tag: 'component', value: 'network' },{ tag: 'interface', value: 'Gi1/0/1' },{ tag: 'description', value: 'Uplink to core' }] },
  { itemid: '106', hostid: '10101', name: 'Interface Gi1/0/2(): Bits received', key_: 'net.if.in[ifHCInOctets.2]', lastvalue: '0', units: 'bps', value_type: '3', tags: [{ tag: 'component', value: 'network' },{ tag: 'interface', value: 'Gi1/0/2' }] },
  { itemid: '107', hostid: '10101', name: 'Interface Gi1/0/2(): Bits sent', key_: 'net.if.out[ifHCOutOctets.2]', lastvalue: '0', units: 'bps', value_type: '3', tags: [{ tag: 'component', value: 'network' },{ tag: 'interface', value: 'Gi1/0/2' }] },
  { itemid: '108', hostid: '10101', name: 'Interface Gi1/0/2(): Operational status', key_: 'net.if.status[ifOperStatus.2]', lastvalue: '2', units: '', value_type: '3', tags: [{ tag: 'component', value: 'network' },{ tag: 'interface', value: 'Gi1/0/2' }] },
  { itemid: '109', hostid: '10101', name: 'Interface Gi1/0/2(): Speed', key_: 'net.if.speed[ifHighSpeed.2]', lastvalue: '1000000000', units: 'bps', value_type: '3', tags: [{ tag: 'component', value: 'network' },{ tag: 'interface', value: 'Gi1/0/2' }] },
  { itemid: '110', hostid: '10101', name: 'Interface Gi1/0/2(): Inbound packets with errors', key_: 'net.if.in.errors[ifInErrors.2]', lastvalue: '0', units: '', value_type: '0', tags: [{ tag: 'component', value: 'network' },{ tag: 'interface', value: 'Gi1/0/2' }] },
  { itemid: '111', hostid: '10101', name: 'Interface Te1/1/1(Core trunk): Bits received', key_: 'net.if.in[ifHCInOctets.3]', lastvalue: '2300000000', units: 'bps', value_type: '3', tags: [{ tag: 'component', value: 'network' },{ tag: 'interface', value: 'Te1/1/1' },{ tag: 'description', value: 'Core trunk' }] },
  { itemid: '112', hostid: '10101', name: 'Interface Te1/1/1(Core trunk): Bits sent', key_: 'net.if.out[ifHCOutOctets.3]', lastvalue: '1100000000', units: 'bps', value_type: '3', tags: [{ tag: 'component', value: 'network' },{ tag: 'interface', value: 'Te1/1/1' },{ tag: 'description', value: 'Core trunk' }] },
  { itemid: '113', hostid: '10101', name: 'Interface Te1/1/1(Core trunk): Operational status', key_: 'net.if.status[ifOperStatus.3]', lastvalue: '1', units: '', value_type: '3', tags: [{ tag: 'component', value: 'network' },{ tag: 'interface', value: 'Te1/1/1' },{ tag: 'description', value: 'Core trunk' }] },
  { itemid: '114', hostid: '10101', name: 'Interface Te1/1/1(Core trunk): Speed', key_: 'net.if.speed[ifHighSpeed.3]', lastvalue: '10000000000', units: 'bps', value_type: '3', tags: [{ tag: 'component', value: 'network' },{ tag: 'interface', value: 'Te1/1/1' },{ tag: 'description', value: 'Core trunk' }] },
  { itemid: '115', hostid: '10101', name: 'Interface Te1/1/1(Core trunk): Inbound packets with errors', key_: 'net.if.in.errors[ifInErrors.3]', lastvalue: '0', units: '', value_type: '0', tags: [{ tag: 'component', value: 'network' },{ tag: 'interface', value: 'Te1/1/1' },{ tag: 'description', value: 'Core trunk' }] },
  { itemid: '116', hostid: '10101', name: 'Interface Gi1/0/3(Printer): Bits received', key_: 'net.if.in[ifHCInOctets.4]', lastvalue: '2000', units: 'bps', value_type: '3', tags: [{ tag: 'component', value: 'network' },{ tag: 'interface', value: 'Gi1/0/3' },{ tag: 'description', value: 'Printer' }] },
  { itemid: '117', hostid: '10101', name: 'Interface Gi1/0/3(Printer): Bits sent', key_: 'net.if.out[ifHCOutOctets.4]', lastvalue: '1000', units: 'bps', value_type: '3', tags: [{ tag: 'component', value: 'network' },{ tag: 'interface', value: 'Gi1/0/3' },{ tag: 'description', value: 'Printer' }] },
  { itemid: '118', hostid: '10101', name: 'Interface Gi1/0/3(Printer): Operational status', key_: 'net.if.status[ifOperStatus.4]', lastvalue: '1', units: '', value_type: '3', tags: [{ tag: 'component', value: 'network' },{ tag: 'interface', value: 'Gi1/0/3' },{ tag: 'description', value: 'Printer' }] },
  { itemid: '119', hostid: '10101', name: 'Interface Gi1/0/3(Printer): Speed', key_: 'net.if.speed[ifHighSpeed.4]', lastvalue: '100000000', units: 'bps', value_type: '3', tags: [{ tag: 'component', value: 'network' },{ tag: 'interface', value: 'Gi1/0/3' },{ tag: 'description', value: 'Printer' }] },
  { itemid: '120', hostid: '10101', name: 'Interface Gi1/0/3(Printer): Inbound packets with errors', key_: 'net.if.in.errors[ifInErrors.4]', lastvalue: '0', units: '', value_type: '0', tags: [{ tag: 'component', value: 'network' },{ tag: 'interface', value: 'Gi1/0/3' },{ tag: 'description', value: 'Printer' }] },
  { itemid: '131', hostid: '10101', name: 'Interface Gi1/0/4(Server farm): Bits received', key_: 'net.if.in[ifHCInOctets.5]', lastvalue: '950000000', units: 'bps', value_type: '3', tags: [{ tag: 'interface', value: 'Gi1/0/4' }] },
  { itemid: '132', hostid: '10101', name: 'Interface Gi1/0/4(Server farm): Bits sent', key_: 'net.if.out[ifHCOutOctets.5]', lastvalue: '100000000', units: 'bps', value_type: '3', tags: [{ tag: 'interface', value: 'Gi1/0/4' }] },
  { itemid: '133', hostid: '10101', name: 'Interface Gi1/0/4(Server farm): Speed', key_: 'net.if.speed[ifHighSpeed.5]', lastvalue: '1000000000', units: 'bps', value_type: '3', tags: [{ tag: 'interface', value: 'Gi1/0/4' }] },
  { itemid: '121', hostid: '10201', name: 'Interface eth0: Bits received', key_: 'net.if.in["eth0"]', lastvalue: '5000000', units: 'bps', value_type: '3', tags: [] },
  { itemid: '122', hostid: '10201', name: 'Interface eth0: Bits sent', key_: 'net.if.out["eth0"]', lastvalue: '1000000', units: 'bps', value_type: '3', tags: [] },
  { itemid: '22', hostid: '10201', name: 'Memory used percent', key_: 'custom.mem.used[pct]', lastvalue: '70', units: '%', value_type: '0', tags: [] },
  { itemid: '23', hostid: '10201', name: 'Board temperature', key_: 'custom.temp[board]', lastvalue: '55', units: 'C', value_type: '0', tags: [] },
  { itemid: '21', hostid: '10201', name: 'Processor load', key_: 'custom.cpu.load', lastvalue: '12', units: '%', value_type: '0', tags: tag('cpu') }
];
const problems = [
  { eventid: '901', hostid: '10101', name: 'High CPU utilization (over 60% for 5m)', severity: '2', clock: String(NOW() - 900), acknowledged: '0', suppressed: '0' },
  { eventid: '902', hostid: '10101', name: 'Interface Gi1/0/48: Link down', severity: '4', clock: String(NOW() - 7200), acknowledged: '1', suppressed: '0' }
];
const calls = [];
const acks = [];
const val = (id, t) => 30 + 20 * Math.sin((t / 3600) + Number(id));
function handle(method, p) {
  calls.push(method);
  switch (method) {
    case 'apiinfo.version': return '7.0.6';
    case 'host.get': {
      let hs = hosts;
      if (p.hostids) hs = hs.filter((h) => p.hostids.map(String).includes(h.hostid));
      if (p.filter?.status !== undefined) hs = hs.filter((h) => String(h.status) === String(p.filter.status));
      if (p.filter?.host) hs = hs.filter((h) => p.filter.host.includes(h.host));
      if (p.filter?.name) hs = hs.filter((h) => p.filter.name.includes(h.name));
      return hs.map((h) => ({ ...h, interfaces: p.selectInterfaces ? h.interfaces : undefined, parentTemplates: p.selectParentTemplates ? h.parentTemplates : undefined }));
    }
    case 'hostinterface.get': {
      const ips = [].concat(p.filter?.ip || []);
      return hosts.flatMap((h) => h.interfaces.filter((i) => ips.includes(i.ip)).map((i) => ({ hostid: h.hostid, ip: i.ip, main: i.main })));
    }
    case 'trigger.get': return [];
    case 'item.get': {
      let it = items.filter((i) => !p.hostids || p.hostids.map(String).includes(i.hostid));
      if (p.filter?.value_type) it = it.filter((i) => [].concat(p.filter.value_type).map(String).includes(i.value_type));
      const glob = (x) => new RegExp('^' + x.split('*').map((y) => y.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
      if (p.search && (p.search.key_ || p.search.name)) {
        const keys = [].concat(p.search.key_ || []), names = [].concat(p.search.name || []);
        it = it.filter((i) => keys.some((x) => (p.searchWildcardsEnabled ? glob(x).test(i.key_) : p.startSearch ? i.key_.startsWith(x) : i.key_.includes(x))) || names.some((x) => i.name.toLowerCase().includes(x.toLowerCase())));
      }
      if (p.tags) it = it.filter((i) => p.tags.some((t) => i.tags.some((x) => x.tag === t.tag && x.value === t.value)));
      return it.map((i) => ({ ...i, lastclock: String(NOW() - 30), state: '0' }));
    }
    case 'event.acknowledge': {
      const id = String(p.eventids[0]);
      if (id === '999') throw new Error('No permissions to referred object or it does not exist!');
      if ((p.action & 1) && id === '901') throw new Error('Cannot close problem: trigger does not allow manual closing.');
      const pr = problems.find((x) => x.eventid === id);
      if (pr && (p.action & 2)) pr.acknowledged = '1';
      acks.push(p);
      return { eventids: [id] };
    }
    case 'problem.get': return problems.filter((x) => !p.hostids || p.hostids.map(String).includes(x.hostid)).map(({ hostid, ...x }) => x);
    case 'history.get': {
      const out = [];
      for (const id of p.itemids) for (let t = p.time_from - (p.time_from % 60); t <= p.time_till; t += 60) if (t >= NOW() - 86400) out.push({ itemid: id, clock: String(t), value: String(val(id, t).toFixed(2)) });
      return out;
    }
    case 'trend.get': {
      const out = [];
      for (const id of p.itemids) for (let t = p.time_from - (p.time_from % 3600); t <= p.time_till; t += 3600) { const v = val(id, t); out.push({ itemid: id, clock: String(t), value_min: String(v - 5), value_avg: String(v), value_max: String(v + 8) }); }
      return out;
    }
    default: throw new Error(`fake: ${method} not supported`);
  }
}
http.createServer((req, res) => {
  if (req.url === '/__calls') { res.end(JSON.stringify(calls)); return; }
  if (req.url === '/__acks') { res.end(JSON.stringify(acks)); return; }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let j = {};
    try { j = JSON.parse(body); } catch (_) {}
    const send = (o) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, ...o })); };
    if (j.method !== 'apiinfo.version' && req.headers.authorization !== 'Bearer zbx-test') return send({ error: { code: -32602, message: 'Invalid params.', data: 'Not authorised.' } });
    try { send({ result: handle(j.method, j.params || {}) }); } catch (e) { send({ error: { code: -32500, message: 'Application error.', data: e.message } }); }
  });
}).listen(8098, '127.0.0.1', () => console.log('fake zabbix on 8098'));
