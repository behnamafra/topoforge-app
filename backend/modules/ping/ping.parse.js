'use strict';
// 9.6.1: pure parsing of `ping -c N` output (Linux iputils and busybox). No DB, so it can be tested on its own.

/**
 * @param {string} out   stdout of ping
 * @param {number} sent  requests sent (the -c value)
 * @param {boolean} failed  ping exited with an error
 * @returns {{received:number, loss:number, avg:number|null, min:number|null, max:number|null}}
 */
function parsePingOutput(out, sent, failed) {
  const text = String(out || '');
  const n = Math.max(1, Number(sent) || 1);
  const rxM = text.match(/(\d+)\s+(?:packets\s+)?received/i);
  const received = rxM ? Number(rxM[1]) : failed ? 0 : n;
  const lossM = text.match(/([\d.]+)%\s+packet loss/i);
  const loss = lossM ? Math.round(Number(lossM[1])) : Math.round(((n - received) / n) * 100);
  const rtt = text.match(/=\s*([\d.]+)\/([\d.]+)\/([\d.]+)/);
  let avg = null, min = null, max = null;
  if (rtt) {
    min = parseFloat(rtt[1]); avg = parseFloat(rtt[2]); max = parseFloat(rtt[3]);
  } else if (received > 0) {
    const times = [...text.matchAll(/time[=<]\s*([\d.]+)\s*ms/gi)].map((m) => parseFloat(m[1]));
    if (times.length) {
      avg = +(times.reduce((a, b) => a + b, 0) / times.length).toFixed(3);
      min = Math.min(...times); max = Math.max(...times);
    }
  }
  return { received, loss, avg, min, max };
}

module.exports = { parsePingOutput };
