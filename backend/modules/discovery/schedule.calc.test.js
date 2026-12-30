// Phase 6: schedule times (server local time; this test pins Asia/Tehran, which has no DST since 2022)
process.env.TZ = 'Asia/Tehran';
const { normalize, nextRun, describe } = require('./schedule.calc');
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  PASS ${n}`); } else { fail++; console.log(`  FAIL ${n} ${JSON.stringify(x)}`); } };
const at = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi).getTime();
const fmt = (ts) => { const d = new Date(ts); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; };
const daily = normalize({ mode: 'daily', time: '2:30' });
ok('time normalized', daily.time === '02:30');
ok('daily: later today', fmt(nextRun(daily, at(2026, 12, 30, 1, 0))) === '2026-12-30 2:30');
ok('daily: tomorrow when passed', fmt(nextRun(daily, at(2026, 12, 30, 2, 30))) === '2026-12-31 2:30');
ok('daily: across month/year', fmt(nextRun(daily, at(2026, 12, 31, 3, 0))) === '2027-1-1 2:30');
const wk = normalize({ mode: 'weekly', time: '23:00', weekdays: [6, 3, 3] }); // Sat, Wed
ok('weekly: days deduped/sorted', JSON.stringify(wk.weekdays) === '[3,6]');
// 2026-12-30 is a Wednesday
ok('weekly: same day later', fmt(nextRun(wk, at(2026, 12, 30, 10, 0))) === '2026-12-30 23:00');
ok('weekly: next listed day', fmt(nextRun(wk, at(2026, 12, 30, 23, 0))) === '2027-1-2 23:00');
const iv = normalize({ mode: 'interval', intervalHours: 6 });
ok('interval from last run', nextRun(iv, at(2026, 12, 30, 10, 0), at(2026, 12, 30, 8, 0)) === at(2026, 12, 30, 14, 0));
ok('interval: missed -> once, soon', nextRun(iv, at(2026, 12, 30, 20, 0), at(2026, 12, 30, 8, 0)) === at(2026, 12, 30, 20, 1));
ok('interval: never ran -> from now', nextRun(iv, at(2026, 12, 30, 10, 0), null) === at(2026, 12, 30, 16, 0));
const bad = (fn) => { try { fn(); return false; } catch (_) { return true; } };
ok('bad time refused', bad(() => normalize({ mode: 'daily', time: '25:00' })));
ok('weekly without days refused', bad(() => normalize({ mode: 'weekly', time: '01:00', weekdays: [] })));
ok('interval out of range refused', bad(() => normalize({ mode: 'interval', intervalHours: 0 })) && bad(() => normalize({ mode: 'interval', intervalHours: 200 })));
ok('describe', describe(wk) === 'Wed, Sat at 23:00' && describe(iv) === 'every 6 h' && describe(daily) === 'daily at 02:30');
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
