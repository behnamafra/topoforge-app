'use strict';
const assert = require('assert');
const { parsePingOutput } = require('./ping.parse');
let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`  ok ${name}`); };

t('iputils, all replies', () => {
  const r = parsePingOutput(`PING 10.0.0.1 (10.0.0.1) 56(84) bytes of data.
64 bytes from 10.0.0.1: icmp_seq=1 ttl=64 time=0.512 ms
64 bytes from 10.0.0.1: icmp_seq=2 ttl=64 time=0.430 ms
64 bytes from 10.0.0.1: icmp_seq=3 ttl=64 time=0.601 ms

--- 10.0.0.1 ping statistics ---
3 packets transmitted, 3 received, 0% packet loss, time 402ms
rtt min/avg/max/mdev = 0.430/0.514/0.601/0.070 ms`, 3, false);
  assert.deepStrictEqual(r, { received: 3, loss: 0, avg: 0.514, min: 0.43, max: 0.601 });
});
t('iputils, one of three lost', () => {
  const r = parsePingOutput(`3 packets transmitted, 2 received, 33.3333% packet loss, time 405ms
rtt min/avg/max/mdev = 1.1/1.5/1.9/0.4 ms`, 3, false);
  assert.strictEqual(r.received, 2); assert.strictEqual(r.loss, 33); assert.strictEqual(r.avg, 1.5);
});
t('iputils, all lost (exit code 1)', () => {
  const r = parsePingOutput(`3 packets transmitted, 0 received, 100% packet loss, time 2050ms`, 3, true);
  assert.deepStrictEqual(r, { received: 0, loss: 100, avg: null, min: null, max: null });
});
t('busybox format', () => {
  const r = parsePingOutput(`3 packets transmitted, 3 packets received, 0% packet loss
round-trip min/avg/max = 0.101/0.150/0.200 ms`, 3, false);
  assert.strictEqual(r.received, 3); assert.strictEqual(r.avg, 0.15);
});
t('no summary: average of the reply lines', () => {
  const r = parsePingOutput(`64 bytes from x: time=2 ms\n64 bytes from x: time=4 ms`, 2, false);
  assert.strictEqual(r.avg, 3); assert.strictEqual(r.min, 2); assert.strictEqual(r.max, 4);
});
t('empty output with an error: down', () => {
  assert.strictEqual(parsePingOutput('', 3, true).received, 0);
});
console.log(`ping.parse: ${n} passed`);
