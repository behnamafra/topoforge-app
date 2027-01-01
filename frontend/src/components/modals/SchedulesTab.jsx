import React, { useCallback, useEffect, useState } from 'react';
import { CalendarClock, Play, Save, Loader2, CheckCircle2, AlertTriangle, Clock, ChevronDown, ChevronRight, Settings2 } from 'lucide-react';
import { apiFetch } from '../../api/client';

// Phase 6: read each site on a schedule; automation settings (stale, retention)

const inputCls = 'px-2 py-1 rounded-lg bg-[#1b1b1e] border border-neutral-700 text-xs text-neutral-100 focus:outline-none focus:border-violet-500 disabled:opacity-40';
const btn = 'flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-40';
const btnGrey = `${btn} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`;
const btnViolet = `${btn} bg-violet-600 hover:bg-violet-500 text-white`;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const ACTIVE = ['reading', 'applying', 'refreshing'];

async function api(path, options = {}) {
  const resp = await apiFetch(`/discovery${path}`, { ...options, body: options.body ? JSON.stringify(options.body) : undefined });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

const when = (ts) => (ts ? new Date(ts).toLocaleString([], { hour12: false }) : '-');

function lastText(l) {
  if (!l) return null;
  if (ACTIVE.includes(l.status)) return l.message || l.status;
  if (l.status === 'skipped' || l.status === 'failed') return l.error || l.status;
  const parts = [`${l.readOk}/${l.targets} read`];
  if (l.readFailed) parts.push(`${l.readFailed} failed`);
  if (l.applied) parts.push(`${l.applied} written`);
  if (l.toReview) parts.push(`${l.toReview} to review`);
  return [parts.join(' · '), l.warn].filter(Boolean).join(' · ');
}

function LastBadge({ l }) {
  if (!l) return <span className="text-neutral-600">never</span>;
  const active = ACTIVE.includes(l.status);
  const bad = ['failed', 'skipped'].includes(l.status);
  const warn = !bad && (l.warn || l.readFailed);
  return (
    <div className="min-w-0" data-testid="schedule-last">
      <div className="flex items-center gap-1">
        {active ? <Loader2 className="w-3 h-3 animate-spin text-violet-300" /> : bad ? <AlertTriangle className="w-3 h-3 text-red-400" /> : warn ? <AlertTriangle className="w-3 h-3 text-amber-300" /> : <CheckCircle2 className="w-3 h-3 text-emerald-400" />}
        <span className="text-neutral-300">{active ? 'running' : l.status}</span>
        <span className="text-neutral-500">· {when(l.finishedAt || l.createdAt)}</span>
      </div>
      <div className={`truncate ${bad ? 'text-red-300' : warn ? 'text-amber-200' : 'text-neutral-500'}`} title={lastText(l)}>{lastText(l)}</div>
    </div>
  );
}

// 24-hour time without the browser's AM/PM (its time input follows the PC's locale and does not fit)
const HOURS = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'));
function TimeSelect({ value, disabled, onChange }) {
  const [h, m] = String(value || '02:00').split(':');
  const minutes = Array.from({ length: 12 }, (_, i) => String(i * 5).padStart(2, '0'));
  if (!minutes.includes(m)) minutes.push(m);
  minutes.sort();
  return (
    <span className="flex items-center gap-0.5" data-testid="schedule-time" title="24-hour time, server time zone">
      <select className={inputCls} value={h} disabled={disabled} onChange={(e) => onChange(`${e.target.value}:${m}`)} data-testid="schedule-hour">
        {HOURS.map((x) => <option key={x} value={x}>{x}</option>)}
      </select>
      <span className="text-neutral-500">:</span>
      <select className={inputCls} value={m} disabled={disabled} onChange={(e) => onChange(`${h}:${e.target.value}`)} data-testid="schedule-minute">
        {minutes.map((x) => <option key={x} value={x}>{x}</option>)}
      </select>
    </span>
  );
}

function Row({ s, onSaved, onToast }) {
  const [d, setD] = useState(s);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [hist, setHist] = useState(null);
  // the list refreshes every few seconds: only take over saved values when they really changed
  const saved = JSON.stringify([s.enabled, s.mode, s.time, s.weekdays, s.intervalHours, s.writeAuto, s.backupConfigs]);
  useEffect(() => setD(s), [saved]); // eslint-disable-line react-hooks/exhaustive-deps
  const dirty = ['enabled', 'mode', 'time', 'intervalHours', 'writeAuto', 'backupConfigs'].some((k) => d[k] !== s[k]) || JSON.stringify(d.weekdays) !== JSON.stringify(s.weekdays);
  const running = s.last && ACTIVE.includes(s.last.status);

  const save = async (patch = {}) => {
    setBusy(true);
    try {
      const body = { ...d, ...patch };
      await api(`/schedules/${s.siteId}`, { method: 'PUT', body: { enabled: body.enabled, mode: body.mode, time: body.time, weekdays: body.weekdays, intervalHours: Number(body.intervalHours), writeAuto: body.writeAuto, backupConfigs: Boolean(body.backupConfigs) } });
      onToast?.(`Schedule of ${s.siteName} saved`);
      onSaved();
    } catch (err) {
      onToast?.(err.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const runNow = async () => {
    setBusy(true);
    try {
      await api(`/schedules/${s.siteId}/run`, { method: 'POST' });
      window.dispatchEvent(new Event('topoforge:activity'));
      onToast?.(`Reading ${s.siteName} now… progress in Activity`);
      onSaved();
    } catch (err) {
      onToast?.(err.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const toggleHist = async () => {
    const next = !open;
    setOpen(next);
    if (next) setHist(await api(`/schedules/${s.siteId}/history?limit=15`).catch(() => []));
  };

  return (
    <>
      <tr className="border-t border-neutral-800 align-top" data-testid="schedule-row">
        <td className="py-2 pr-2">
          <button type="button" onClick={toggleHist} className="flex items-center gap-1 text-neutral-100 font-medium">
            {open ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
            {s.siteName}
          </button>
          <div className="text-[10px] text-neutral-500 pl-4">{s.readyTargets}/{s.targets} target(s) ready</div>
        </td>
        <td className="py-2 pr-2">
          <label className="flex items-center gap-1.5 text-neutral-300">
            <input type="checkbox" checked={d.enabled} disabled={busy} onChange={(e) => setD({ ...d, enabled: e.target.checked })} data-testid="schedule-enabled" />
            On
          </label>
        </td>
        <td className="py-2 pr-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <select className={inputCls} value={d.mode} disabled={busy} onChange={(e) => setD({ ...d, mode: e.target.value, weekdays: e.target.value === 'weekly' && !d.weekdays.length ? [6] : d.weekdays })} data-testid="schedule-mode">
              <option value="daily">Daily</option>
              <option value="weekly">Weekly</option>
              <option value="interval">Every N hours</option>
            </select>
            {d.mode !== 'interval' && (
              <TimeSelect value={d.time} disabled={busy} onChange={(time) => setD({ ...d, time })} />
            )}
            {d.mode === 'interval' && (
              <label className="flex items-center gap-1 text-neutral-400">
                every
                <input type="number" min={1} max={168} className={`${inputCls} w-16`} value={d.intervalHours} disabled={busy} onChange={(e) => setD({ ...d, intervalHours: Number(e.target.value) })} data-testid="schedule-interval" />
                h
              </label>
            )}
          </div>
          {d.mode === 'weekly' && (
            <div className="flex gap-1 mt-1.5">
              {DAYS.map((n, i) => {
                const on = d.weekdays.includes(i);
                return (
                  <button
                    key={n}
                    type="button"
                    disabled={busy}
                    onClick={() => setD({ ...d, weekdays: on ? d.weekdays.filter((x) => x !== i) : [...d.weekdays, i].sort() })}
                    className={`px-1.5 py-0.5 rounded text-[10px] border ${on ? 'bg-violet-600/30 border-violet-500/60 text-white' : 'border-neutral-700 text-neutral-500 hover:text-neutral-300'}`}
                  >
                    {n}
                  </button>
                );
              })}
            </div>
          )}
        </td>
        <td className="py-2 pr-2">
          <label className="flex items-center gap-1.5 text-neutral-300" title="After the read, write the changes whose policy is Automatic to NetBox. The rest waits in Changes.">
            <input type="checkbox" checked={d.writeAuto} disabled={busy} onChange={(e) => setD({ ...d, writeAuto: e.target.checked })} data-testid="schedule-write" />
            Write automatic changes
          </label>
          <label className="flex items-center gap-1.5 text-neutral-300 mt-1" title="Also back up each device's configuration (needs its SSH or API credential). A new version is kept only when the configuration changed.">
            <input type="checkbox" checked={Boolean(d.backupConfigs)} disabled={busy} onChange={(e) => setD({ ...d, backupConfigs: e.target.checked })} data-testid="schedule-backup-configs" />
            Back up configs
          </label>
        </td>
        <td className="py-2 pr-2 text-neutral-300 whitespace-nowrap" data-testid="schedule-next">
          {s.enabled && s.nextRunAt ? (
            <span className="flex items-center gap-1"><Clock className="w-3 h-3 text-neutral-500" />{when(s.nextRunAt)}</span>
          ) : (
            <span className="text-neutral-600">off</span>
          )}
        </td>
        <td className="py-2 pr-2 max-w-[260px]"><LastBadge l={s.last} /></td>
        <td className="py-2 text-right whitespace-nowrap">
          <div className="flex justify-end gap-1.5">
            <button type="button" className={btnViolet} disabled={busy || !dirty} onClick={() => save()} data-testid="schedule-save"><Save className="w-3.5 h-3.5" />Save</button>
            <button type="button" className={btnGrey} disabled={busy || running || !s.readyTargets} onClick={runNow} title={s.readyTargets ? 'Read this site now, the same way as the schedule' : 'No target with a credential in this site'} data-testid="schedule-run">
              {running ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}Run now
            </button>
          </div>
        </td>
      </tr>
      {open && (
        <tr>
          <td colSpan={7} className="pb-3 pl-4">
            <div className="rounded-lg border border-neutral-800 bg-[#1b1b1e] p-2">
              {!hist ? <Loader2 className="w-3.5 h-3.5 animate-spin text-neutral-500" /> : !hist.length ? <span className="text-neutral-500">No scheduled run yet</span> : (
                <table className="w-full text-[11px]">
                  <tbody>
                    {hist.map((h) => (
                      <tr key={h.id} className="border-t border-neutral-800/60 first:border-0">
                        <td className="py-1 pr-3 text-neutral-400 whitespace-nowrap">{when(h.createdAt)}</td>
                        <td className="py-1 pr-3 text-neutral-500">{h.trigger.startsWith('manual:') ? `Run now (${h.trigger.slice(7)})` : h.trigger}</td>
                        <td className="py-1 pr-3 text-neutral-300">{h.status}</td>
                        <td className="py-1 text-neutral-400">{lastText(h)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

function AutomationSettings({ onToast }) {
  const [cfg, setCfg] = useState(null);
  const [d, setD] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api('/automation').then((c) => { setCfg(c); setD(c); }).catch(() => {});
  }, []);
  if (!d) return null;
  const dirty = JSON.stringify(d) !== JSON.stringify(cfg);
  const save = async () => {
    setBusy(true);
    try {
      const c = await api('/automation', { method: 'PUT', body: { staleDays: Number(d.staleDays), alertRetentionDays: Number(d.alertRetentionDays), historyDays: Number(d.historyDays), configKeepDays: Number(d.configKeepDays), configKeepMin: Number(d.configKeepMin) } });
      setCfg(c);
      setD(c);
      onToast?.('Automation settings saved');
    } catch (err) {
      onToast?.(err.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const field = (k, label, min, max, hint, unit = 'days') => (
    <label className="flex flex-col gap-1 text-neutral-300" title={hint}>
      <span>{label}</span>
      <span className="flex items-center gap-1.5">
        <input type="number" min={min} max={max} className={`${inputCls} w-20`} value={d[k]} disabled={busy} onChange={(e) => setD({ ...d, [k]: e.target.value })} data-testid={`auto-${k}`} />
        <span className="text-neutral-500">{unit}</span>
      </span>
    </label>
  );
  return (
    <div className="rounded-xl border border-neutral-800 bg-[#1e1e22] p-3 mt-4" data-testid="automation-settings">
      <div className="flex items-center gap-2 text-neutral-200 font-medium mb-2"><Settings2 className="w-3.5 h-3.5 text-violet-300" />Alerts and history</div>
      <div className="flex flex-wrap items-end gap-5">
        {field('staleDays', 'Device is stale after', 1, 365, 'A target that has not been read successfully for this long raises an alert')}
        {field('alertRetentionDays', 'Keep resolved alerts', 7, 730, 'Resolved alerts are deleted after this long')}
        {field('historyDays', 'Keep runs and history', 7, 365, 'Inventory runs, jobs and schedule history older than this are deleted; the 30 newest runs always stay')}
        {d.configKeepDays !== undefined && field('configKeepDays', 'Keep config versions', 7, 3650, 'Configuration versions not seen for this long are deleted')}
        {d.configKeepMin !== undefined && field('configKeepMin', 'but always the newest', 1, 1000, 'The newest versions of each device are never deleted, however old', 'per device')}
        <button type="button" className={btnViolet} disabled={busy || !dirty} onClick={save}><Save className="w-3.5 h-3.5" />Save</button>
      </div>
    </div>
  );
}

export default function SchedulesTab({ onToast }) {
  const [data, setData] = useState(null);
  const load = useCallback(() => api('/schedules').then(setData).catch((err) => onToast?.(err.message, 'error')), [onToast]);
  useEffect(() => {
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [load]);

  if (!data) return <Loader2 className="w-4 h-4 animate-spin text-neutral-500" />;
  return (
    <div className="text-xs" data-testid="schedules-tab">
      <div className="flex items-start gap-2 mb-3 text-neutral-400">
        <CalendarClock className="w-4 h-4 text-violet-300 shrink-0 mt-0.5" />
        <div>
          Each site is read on its own schedule: the collector reads its targets, the <b className="text-neutral-200">Automatic</b> changes go to NetBox
          (when <i>Write automatic changes</i> is on and writing to NetBox is allowed in Changes), the rest waits in Changes, and the topology is updated.
          Devices that cannot be read and changes to review show up in <b className="text-neutral-200">Alerts</b>.
          <div className="mt-1 text-neutral-500">Times are in the server's time zone: <b className="text-neutral-300" data-testid="server-tz">{data.timeZone}</b> (server time now {new Date(data.serverTime).toLocaleTimeString([], { hour12: false })}).</div>
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr className="text-left text-[10px] uppercase tracking-wider text-neutral-500">
              <th className="pb-1.5 pr-2 font-medium">Site</th>
              <th className="pb-1.5 pr-2 font-medium">Schedule</th>
              <th className="pb-1.5 pr-2 font-medium">When</th>
              <th className="pb-1.5 pr-2 font-medium">NetBox</th>
              <th className="pb-1.5 pr-2 font-medium">Next run</th>
              <th className="pb-1.5 pr-2 font-medium">Last run</th>
              <th className="pb-1.5" />
            </tr>
          </thead>
          <tbody>
            {data.schedules.map((s) => <Row key={s.siteId} s={s} onSaved={load} onToast={onToast} />)}
          </tbody>
        </table>
      </div>
      <AutomationSettings onToast={onToast} />
    </div>
  );
}
