// 9.5.0: Zabbix interface items -> interfaces (pure, no I/O; used by the device panel and the link traffic layer)
const tagOf = (it, tag) => (it.tags || []).find((t) => t.tag === tag)?.value;
const OPER = { 1: 'up', 2: 'down', 3: 'testing', 4: 'unknown', 5: 'dormant', 6: 'notPresent', 7: 'lowerLayerDown' };

/** what an interface item measures */
function ifField(key) {
  const k = String(key || '');
  if (k.startsWith('net.if.in.errors')) return 'inErrors';
  if (k.startsWith('net.if.out.errors')) return 'outErrors';
  if (k.startsWith('net.if.in.discards')) return 'inDiscards';
  if (k.startsWith('net.if.out.discards')) return 'outDiscards';
  if (k.startsWith('net.if.in[')) return 'in';
  if (k.startsWith('net.if.out[')) return 'out';
  if (k.startsWith('net.if.status[')) return 'status';
  if (k.startsWith('net.if.speed[')) return 'speed';
  return null;
}

/** which interface an item belongs to: the template's "interface" tag, else the key's index / name */
function ifIdOf(it) {
  const t = tagOf(it, 'interface');
  if (t) return `t:${t}`;
  const m = /\[([^\],]*)/.exec(String(it.key_ || ''));
  let arg = (m ? m[1] : '').replace(/^"|"$/g, '').trim();
  const oid = /^[A-Za-z][A-Za-z0-9]*\.(\d+(?:\.\d+)*)$/.exec(arg); // ifHCInOctets.12 -> 12
  if (oid) arg = oid[1];
  return arg ? `k:${arg}` : null;
}

/** "Interface Gi1/0/1(Uplink to core): Bits received" -> name Gi1/0/1, alias Uplink to core */
function ifNameOf(it) {
  const tag = tagOf(it, 'interface');
  const m = /^Interface\s+(.+?)(?:\((.*)\))?:\s/.exec(String(it.name || ''));
  const alias = tagOf(it, 'description') || (m && m[2]) || '';
  if (tag) return { name: tag, alias };
  if (m) return { name: m[1].trim(), alias };
  const k = /\[([^\],]*)/.exec(String(it.key_ || ''));
  return { name: k ? k[1].replace(/^"|"$/g, '') : it.name, alias };
}


module.exports = { OPER, ifField, ifIdOf, ifNameOf };
