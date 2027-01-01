// Shared date and time text (9.8.0)

/** compact: "12s ago", "5m ago", "3h ago", "2d ago" (tables and lists) */
export function agoShort(ts, empty = 'never') {
  if (!ts) return empty;
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/** readable: "just now", "5 min ago", "3 h ago" (up to 2 days), "4 days ago" */
export function agoLong(ts, empty = '-', now = Date.now()) {
  if (!ts) return empty;
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

/** date and time, 24-hour clock */
export const when = (ts, empty = '-') => (ts ? new Date(ts).toLocaleString([], { hour12: false }) : empty);

/** date only: "Jan 8, 2027" */
export const day = (ts, empty = '-') => (ts ? new Date(ts).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' }) : empty);

/** time left until ts: "in 12 days", "in 5 h", "soon" */
export function timeLeft(ts) {
  const s = (ts - Date.now()) / 1000;
  if (s <= 3600) return 'soon';
  if (s < 86400) return `in ${Math.floor(s / 3600)} h`;
  const d = Math.round(s / 86400);
  return d === 1 ? 'in 1 day' : `in ${d} days`;
}
