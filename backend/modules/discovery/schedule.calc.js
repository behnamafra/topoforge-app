/**
 * Phase 6: when a site's schedule runs next. Pure functions (no DB), in the server's local time zone.
 *
 * schedule = { mode: 'daily' | 'weekly' | 'interval', time: 'HH:MM', weekdays: [0..6] (0 = Sunday),
 *              intervalHours: 1..168 }
 */
const MODES = ['daily', 'weekly', 'interval'];
const H = 3600 * 1000;

function parseTime(t) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || '').trim());
  if (!m) return null;
  const h = Number(m[1]), mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return { h, mi };
}

/** normalized copy, or throws a message for the user */
function normalize(input = {}) {
  const mode = MODES.includes(input.mode) ? input.mode : 'daily';
  const out = { mode, time: '02:00', weekdays: [], intervalHours: 24 };
  if (mode !== 'interval') {
    const t = parseTime(input.time ?? '02:00');
    if (!t) throw new Error('Time must be HH:MM (00:00 to 23:59)');
    out.time = `${String(t.h).padStart(2, '0')}:${String(t.mi).padStart(2, '0')}`;
  }
  if (mode === 'weekly') {
    const days = [...new Set((Array.isArray(input.weekdays) ? input.weekdays : []).map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort();
    if (!days.length) throw new Error('Pick at least one day of the week');
    out.weekdays = days;
  }
  if (mode === 'interval') {
    const n = Number(input.intervalHours);
    if (!Number.isInteger(n) || n < 1 || n > 168) throw new Error('Interval must be 1 to 168 hours');
    out.intervalHours = n;
  }
  return out;
}

/**
 * next run strictly after `from` (ms)
 * interval: lastRunAt + N hours, never in the past (a missed run happens once, at `from`)
 */
function nextRun(s, from = Date.now(), lastRunAt = null) {
  if (s.mode === 'interval') {
    const due = (lastRunAt || from) + s.intervalHours * H;
    return due > from ? due : from + 60 * 1000;
  }
  const t = parseTime(s.time) || { h: 2, mi: 0 };
  const d = new Date(from);
  for (let i = 0; i <= 8; i++) {
    const c = new Date(d.getFullYear(), d.getMonth(), d.getDate() + i, t.h, t.mi, 0, 0);
    if (c.getTime() <= from) continue;
    if (s.mode === 'weekly' && !s.weekdays.includes(c.getDay())) continue;
    return c.getTime();
  }
  return from + 24 * H; // not reached with a valid schedule
}

const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function describe(s) {
  if (s.mode === 'interval') return `every ${s.intervalHours} h`;
  if (s.mode === 'weekly') return `${s.weekdays.map((d) => DAY[d]).join(', ')} at ${s.time}`;
  return `daily at ${s.time}`;
}

module.exports = { normalize, nextRun, describe, parseTime, MODES };
