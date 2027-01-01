import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  X, Cpu, MemoryStick, Thermometer, Timer, Activity, Wifi, AlertTriangle, CheckCircle2, ExternalLink,
  Terminal, ScanLine, Loader2, Server, Database, Clock, Info, Network, Link2, Search, ArrowDown, ArrowUp, ChevronRight, FileCode2, Play
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { ifKey } from '../../utils/ifname';

// 9.1.0: device panel (right side of the canvas) — Health (Zabbix), Problems, Inventory.
// Phase 2 adds Interfaces and Links. Everything is read only; viewers see it too.

const RANGES = ['1h', '24h', '7d'];
const SEV = [
  { label: 'Not classified', cls: 'bg-neutral-500' },
  { label: 'Information', cls: 'bg-sky-500' },
  { label: 'Warning', cls: 'bg-yellow-400' },
  { label: 'Average', cls: 'bg-orange-400' },
  { label: 'High', cls: 'bg-red-500' },
  { label: 'Disaster', cls: 'bg-red-700' }
];
const SERIES = ['#38bdf8', '#a78bfa', '#34d399', '#fbbf24'];

async function getJson(path) {
  const r = await apiFetch(path);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}

const ago = (ts) => {
  if (!ts) return '-';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 172800) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
};
const duration = (sec) => {
  if (sec === null || sec === undefined) return '-';
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
};
const fmt = (v, units) => {
  if (v === null || v === undefined || Number.isNaN(v)) return '-';
  const n = Number.isInteger(v) || Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2);
  return `${n}${units === '%' ? '%' : units ? ` ${units}` : ''}`;
};
// bits per second, short
export const rate = (v) => {
  if (v === null || v === undefined || Number.isNaN(v)) return '-';
  const a = Math.abs(v);
  const n = (x, big) => x.toFixed(big ? 0 : 1).replace(/\.0$/, '');
  if (a >= 1e9) return `${n(v / 1e9, a >= 1e10)} Gbps`;
  if (a >= 1e6) return `${n(v / 1e6, a >= 1e7)} Mbps`;
  if (a >= 1e3) return `${n(v / 1e3, a >= 1e4)} Kbps`;
  return `${Math.round(v)} bps`;
};
const show = (v, units) => (units === 'bps' ? rate(v) : fmt(v, units));
const when = (ts, range) =>
  new Date(ts).toLocaleString([], range === '7d' ? { month: 'short', day: 'numeric', hour: '2-digit', hour12: false } : { hour: '2-digit', minute: '2-digit', hour12: false });

// ------------------------------------------------------------------ chart
function Chart({ data, range, width = 328 }) {
  const [hover, setHover] = useState(null);
  const W = Math.max(260, width), H = 132, L = 44, R = 8, T = 10, B = 20;
  const all = (data?.series || []).flatMap((s) => s.points);
  if (!data || !all.length) {
    return <div className="h-[132px] flex items-center justify-center text-neutral-500 text-[11px] border border-neutral-800 rounded-lg" data-testid="panel-chart-empty">No data for this period</div>;
  }
  const isPct = data.units === '%';
  const maxV = isPct ? 100 : Math.max(...all.map((p) => p[3]), 1) * 1.1;
  const X = (t) => L + ((t - data.from) / (data.to - data.from)) * (W - L - R);
  const Y = (v) => T + (1 - Math.min(v, maxV) / maxV) * (H - T - B);
  const ticks = [0, maxV / 2, maxV];
  const xt = [data.from, (data.from + data.to) / 2, data.to];
  const onMove = (e) => {
    const box = e.currentTarget.getBoundingClientRect();
    const t = data.from + ((e.clientX - box.left) / box.width * W - L) / (W - L - R) * (data.to - data.from);
    const s0 = data.series[0];
    let best = null;
    for (const p of s0.points) if (!best || Math.abs(p[0] - t) < Math.abs(best[0] - t)) best = p;
    setHover(best && { t: best[0], vals: data.series.map((s) => s.points.find((p) => p[0] === best[0]) || null) });
  };
  return (
    <div className="relative" data-testid="panel-chart">
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-[132px]" onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
        {ticks.map((v) => (
          <g key={v}>
            <line x1={L} x2={W - R} y1={Y(v)} y2={Y(v)} stroke="#2a2a2e" />
            <text x={L - 4} y={Y(v) + 3} textAnchor="end" fontSize="9" fill="#737373">{isPct ? `${Math.round(v)}%` : data.units === 'bps' ? rate(v).replace(' ', '') : v >= 100 ? Math.round(v) : v.toFixed(1)}</text>
          </g>
        ))}
        {xt.map((t, i) => (
          <text key={t} x={X(t)} y={H - 6} textAnchor={i === 0 ? 'start' : i === 2 ? 'end' : 'middle'} fontSize="9" fill="#737373">{when(t, range)}</text>
        ))}
        {data.series.map((s, i) => {
          const c = SERIES[i % SERIES.length];
          const band = s.points.length > 1 && range !== '1h'
            ? `M${s.points.map((p) => `${X(p[0])},${Y(p[3])}`).join('L')}L${[...s.points].reverse().map((p) => `${X(p[0])},${Y(p[2])}`).join('L')}Z`
            : null;
          const line = `M${s.points.map((p) => `${X(p[0])},${Y(p[1])}`).join('L')}`;
          return (
            <g key={s.itemid}>
              {band && <path d={band} fill={c} fillOpacity="0.12" />}
              <path d={line} fill="none" stroke={c} strokeWidth="1.5" strokeLinejoin="round" />
            </g>
          );
        })}
        {hover && <line x1={X(hover.t)} x2={X(hover.t)} y1={T} y2={H - B} stroke="#525252" strokeDasharray="3 3" />}
      </svg>
      {hover && (
        <div className="absolute top-1 right-2 bg-[#1b1b1e]/95 border border-neutral-700 rounded-md px-2 py-1 text-[10px] text-neutral-200 pointer-events-none">
          <div className="text-neutral-400">{new Date(hover.t).toLocaleString([], { hour12: false })}</div>
          {hover.vals.map((p, i) => p && (
            <div key={i} className="flex items-center gap-1">
              <span className="w-2 h-2 rounded-sm" style={{ background: SERIES[i % SERIES.length] }} />
              {data.series.length > 1 && data.units === 'bps' ? `${data.series[i].name} ` : ''}{show(p[1], data.units)}{range !== '1h' && p[3] !== p[1] ? ` (max ${show(p[3], data.units)})` : ''}
            </div>
          ))}
        </div>
      )}
      {data.series.length > 1 && (
        <div className="flex flex-wrap gap-x-3 gap-y-0.5 mt-1 text-[10px] text-neutral-400">
          {data.series.map((s, i) => (
            <span key={s.itemid} className="flex items-center gap-1 truncate max-w-full" title={s.name}>
              <span className="w-2 h-2 rounded-sm shrink-0" style={{ background: SERIES[i % SERIES.length] }} />
              <span className="truncate">{s.name}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ parts
// 9.6.1: TopoForge's own ping history (works without Zabbix)
function PingHistory({ nodeId, width }) {
  const [range, setRange] = useState('1h');
  const [kind, setKind] = useState('latency');
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    let live = true;
    const load = () => getJson(`/ping/history/${encodeURIComponent(nodeId)}?range=${range}`).then((d) => { if (live) { setData(d); setErr(''); } }).catch((e) => live && setErr(e.message));
    load();
    const t = setInterval(load, 60000);
    return () => { live = false; clearInterval(t); };
  }, [nodeId, range]);
  if (err) return <div className="text-neutral-500" data-testid="panel-ping-error">Ping history: {err}</div>;
  if (!data) return <Loader2 className="w-4 h-4 animate-spin text-neutral-500" />;
  if (!data.host) return <div className="text-neutral-500">No address to ping for this device.</div>;
  return (
    <div data-testid="panel-ping">
      <div className="flex items-center gap-2 mb-1.5">
        <div className="flex rounded-lg border border-neutral-700 overflow-hidden">
          {[['latency', 'Latency'], ['loss', 'Loss']].map(([k, l]) => (
            <button key={k} type="button" onClick={() => setKind(k)} className={`px-2 py-0.5 text-[11px] ${kind === k ? 'bg-sky-600 text-white' : 'text-neutral-400 hover:text-white'}`}>{l}</button>
          ))}
        </div>
        <span className="flex-1 text-[10px] text-neutral-500 font-mono truncate" data-testid="panel-ping-availability">
          {data.host}{data.availability != null ? ` · up ${data.availability}%` : ''}
        </span>
        <div className="flex rounded-lg border border-neutral-700 overflow-hidden">
          {['1h', '24h'].map((r) => (
            <button key={r} type="button" onClick={() => setRange(r)} className={`px-2 py-0.5 text-[11px] ${range === r ? 'bg-sky-600 text-white' : 'text-neutral-400 hover:text-white'}`}>{r}</button>
          ))}
        </div>
      </div>
      <Chart data={data[kind]} range={range} width={width} />
    </div>
  );
}

// 9.7.0: configuration backups of this device (times and counts for everyone; history and backup for admins)
function ConfigSummary({ nodeId, isAdmin }) {
  const [s, setS] = useState(null);
  const [err, setErr] = useState('');
  const [waiting, setWaiting] = useState(false);
  const load = useCallback(() => getJson(`/configs/node/${encodeURIComponent(nodeId)}/summary`).then((d) => { setS(d); setErr(''); return d; }).catch((e) => { setErr(e.message); return null; }), [nodeId]);
  useEffect(() => { setS(null); load(); }, [load]);
  useEffect(() => {
    let timer = null, tries = 0, before = null;
    const onQueued = (e) => {
      if (e.detail?.nodeId !== nodeId) return;
      before = s?.lastOkAt || null;
      setWaiting(true);
      tries = 0;
      clearInterval(timer);
      timer = setInterval(async () => {
        tries++;
        const d = await load();
        if ((d && (d.lastOkAt !== before || d.lastError)) || tries > 60) { clearInterval(timer); setWaiting(false); }
      }, 3000);
    };
    window.addEventListener('topoforge:config-backup-queued', onQueued);
    return () => { window.removeEventListener('topoforge:config-backup-queued', onQueued); clearInterval(timer); };
  }, [nodeId, load, s?.lastOkAt]);
  if (err) return <div className="text-neutral-500">{err}</div>;
  if (!s) return <Loader2 className="w-4 h-4 animate-spin text-neutral-500" />;
  if (!s.target) return <div className="text-neutral-500" data-testid="panel-config-none">Not in Device Discovery: no configuration backups.</div>;
  return (
    <div className="space-y-1.5" data-testid="panel-config">
      {s.versions ? (
        <>
          <div className="flex justify-between"><span className="text-neutral-400">Last change</span>
            <span className="text-neutral-200" data-testid="panel-config-changed" title={s.lastChangedAt ? new Date(s.lastChangedAt).toLocaleString() : ''}>
              {s.lastChangedAt ? ago(s.lastChangedAt) : 'none seen yet'}
              {s.lastChange && <span className="ml-1.5 font-mono"><span className="text-emerald-400">+{s.lastChange.added}</span> <span className="text-red-400">−{s.lastChange.removed}</span></span>}
            </span>
          </div>
          <div className="flex justify-between"><span className="text-neutral-400">Last backup</span><span className="text-neutral-300">{ago(s.lastOkAt || s.lastSeenAt)} · {s.versions} version{s.versions === 1 ? '' : 's'}</span></div>
        </>
      ) : (
        <div className="text-neutral-500">{s.target.canBackUp ? 'Not backed up yet.' : `Cannot back up: ${s.target.reason}.`}</div>
      )}
      {s.lastError && <div className="text-red-300 flex gap-1.5"><AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" />{s.lastError}</div>}
      {isAdmin && (
        <div className="flex gap-1.5 pt-1">
          <button type="button" disabled={!s.target.canBackUp || waiting} onClick={() => window.dispatchEvent(new CustomEvent('topoforge:backup-config', { detail: { nodeId } }))} className="flex items-center gap-1 px-2 py-1 rounded-lg bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700 disabled:opacity-40" data-testid="panel-config-backup">
            {waiting ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}Back up now
          </button>
          {s.versions > 0 && (
            <button type="button" onClick={() => window.dispatchEvent(new CustomEvent('topoforge:open-configs', { detail: { targetId: s.target.id } }))} className="flex items-center gap-1 px-2 py-1 rounded-lg bg-neutral-800 border border-neutral-700 text-violet-200 hover:bg-neutral-700" data-testid="panel-config-history">
              <FileCode2 className="w-3 h-3" />History &amp; diff
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function Section({ title, icon: Icon, right, children, testid }) {
  return (
    <section className="px-4 py-3 border-t border-neutral-800" data-testid={testid}>
      <div className="flex items-center gap-2 mb-2">
        <Icon className="w-3.5 h-3.5 text-neutral-400" />
        <h3 className="text-[11px] font-semibold uppercase tracking-wider text-neutral-400 flex-1">{title}</h3>
        {right}
      </div>
      {children}
    </section>
  );
}

function Tile({ icon: Icon, label, value, sub, level, active, onClick, testid }) {
  const tone = level === 'bad' ? 'text-red-300' : level === 'warn' ? 'text-amber-200' : 'text-neutral-100';
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={!onClick}
      className={`text-left rounded-lg border px-2.5 py-2 transition-colors ${active ? 'border-sky-500/70 bg-sky-500/10' : 'border-neutral-800 bg-[#1b1b1e] hover:border-neutral-600'} disabled:hover:border-neutral-800 disabled:cursor-default`}
      data-testid={testid}
    >
      <div className="flex items-center gap-1 text-[10px] text-neutral-500"><Icon className="w-3 h-3" />{label}</div>
      <div className={`text-[15px] font-semibold leading-tight mt-0.5 ${tone}`}>{value}</div>
      {sub && <div className="text-[10px] text-neutral-500 truncate" title={sub}>{sub}</div>}
    </button>
  );
}

const level = (v, warn, bad) => (v === null || v === undefined ? null : v >= bad ? 'bad' : v >= warn ? 'warn' : null);

function Row({ k, v, title }) {
  if (v === null || v === undefined || v === '') return null;
  return (
    <div className="flex justify-between gap-3 py-0.5">
      <span className="text-neutral-500 shrink-0">{k}</span>
      <span className="text-neutral-200 text-right truncate" title={title || String(v)}>{v}</span>
    </div>
  );
}

// ------------------------------------------------------------------ 9.2.0 interfaces + links
const STATUS_DOT = { up: 'bg-emerald-400', down: 'bg-red-500', lowerLayerDown: 'bg-red-500', dormant: 'bg-sky-400', testing: 'bg-amber-300' };
const utilTone = (u) => (u === null || u === undefined ? 'bg-neutral-600' : u >= 90 ? 'bg-red-500' : u >= 70 ? 'bg-amber-400' : 'bg-emerald-500');

function Rates({ i }) {
  return (
    <span className="flex items-center gap-2 text-[11px] text-neutral-300 whitespace-nowrap">
      <span className="flex items-center gap-0.5" title="In"><ArrowDown className="w-3 h-3 text-sky-300" />{rate(i.inBps)}</span>
      <span className="flex items-center gap-0.5" title="Out"><ArrowUp className="w-3 h-3 text-violet-300" />{rate(i.outBps)}</span>
    </span>
  );
}

function UtilBar({ i }) {
  if (i.util === null || i.util === undefined) return null;
  return (
    <div className="flex items-center gap-1.5 mt-1" title={`Busiest direction: ${i.util}% of ${rate(i.speedBps)}`}>
      <div className="flex-1 h-1 rounded-full bg-neutral-800 overflow-hidden">
        <div className={`h-full ${utilTone(i.util)}`} style={{ width: `${Math.max(1, i.util)}%` }} />
      </div>
      <span className="text-[10px] text-neutral-500 whitespace-nowrap">{i.util}% of {rate(i.speedBps)}</span>
    </div>
  );
}

const errRate = (i) => (i.inErrors || 0) + (i.outErrors || 0);

function InterfacesSection({ nodeId, ifs, err, chartWidth = 312 }) {
  const [filter, setFilter] = useState('all');
  const [q, setQ] = useState('');
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState(null);
  const [range, setRange] = useState('1h');
  const [hist, setHist] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setOpen(null); setHist(null); setQ(''); setFilter('all'); setAll(false); }, [nodeId]);
  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    const load = () => {
      setBusy(true);
      getJson(`/zabbix/node/${nodeId}/interface-history?key=${encodeURIComponent(open)}&range=${range}`)
        .then((h) => alive && setHist(h))
        .catch(() => alive && setHist(null))
        .finally(() => alive && setBusy(false));
    };
    load();
    const t = setInterval(load, 60000);
    return () => { alive = false; clearInterval(t); };
  }, [nodeId, open, range]);

  if (err) return <div className="text-red-300">Zabbix: {err}</div>;
  if (!ifs) return <Loader2 className="w-4 h-4 animate-spin text-neutral-500" />;
  if (!ifs.interfaces?.length) return <div className="text-neutral-500">Zabbix has no interface items for this host.</div>;
  const ql = q.trim().toLowerCase();
  const list = ifs.interfaces.filter((i) =>
    (filter === 'all' || (filter === 'up' && i.status === 'up') || (filter === 'down' && i.status && i.status !== 'up') || (filter === 'errors' && errRate(i) > 0)) &&
    (!ql || i.name.toLowerCase().includes(ql) || (i.alias || '').toLowerCase().includes(ql)));
  const shown = all || ql ? list : list.slice(0, 10);
  const counts = {
    up: ifs.interfaces.filter((i) => i.status === 'up').length,
    down: ifs.interfaces.filter((i) => i.status && i.status !== 'up').length,
    errors: ifs.interfaces.filter((i) => errRate(i) > 0).length
  };
  return (
    <div data-testid="panel-interfaces-list">
      <div className="flex items-center gap-1.5 mb-2">
        <div className="relative flex-1">
          <Search className="w-3 h-3 absolute left-2 top-1/2 -translate-y-1/2 text-neutral-500" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find interface or description" className="w-full pl-6 pr-2 py-1 rounded-md bg-[#1b1b1e] border border-neutral-700 text-[11px] text-neutral-100 focus:outline-none focus:border-sky-500" data-testid="if-search" />
        </div>
      </div>
      <div className="flex gap-1 mb-2" data-testid="if-filters">
        {[['all', `All ${ifs.interfaces.length}`], ['up', `Up ${counts.up}`], ['down', `Down ${counts.down}`], ['errors', `Errors ${counts.errors}`]].map(([k, label]) => (
          <button key={k} type="button" onClick={() => setFilter(k)} className={`px-2 py-0.5 rounded-md text-[10px] border ${filter === k ? 'border-sky-500/70 bg-sky-500/15 text-white' : 'border-neutral-700 text-neutral-400 hover:text-white'}`}>{label}</button>
        ))}
      </div>
      <div className="space-y-1">
        {shown.map((i) => (
          <div key={i.key} className={`rounded-md border ${open === i.key ? 'border-sky-600/60 bg-sky-500/5' : 'border-neutral-800 bg-[#1b1b1e]'}`} data-testid="if-row">
            <button type="button" disabled={!i.hasChart} onClick={() => { setOpen(open === i.key ? null : i.key); setHist(null); }} className="w-full text-left px-2 py-1.5">
              <div className="flex items-center gap-1.5">
                <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${STATUS_DOT[i.status] || 'bg-neutral-500'}`} title={i.status || 'status unknown'} />
                <span className="text-neutral-100 font-medium truncate">{i.name}</span>
                {errRate(i) > 0 && <span className="px-1 rounded bg-red-500/15 text-red-200 text-[10px] shrink-0" title="errors per second (in + out)">err {fmt(errRate(i), '')}/s</span>}
                <span className="flex-1" />
                <Rates i={i} />
              </div>
              {i.alias && <div className="text-[10px] text-neutral-500 truncate pl-3" title={i.alias}>{i.alias}</div>}
              <div className="pl-3"><UtilBar i={i} /></div>
            </button>
            {open === i.key && (
              <div className="px-2 pb-2">
                <div className="flex items-center gap-2 mb-1">
                  <span className="text-[11px] text-neutral-400 flex-1">Traffic{busy && <Loader2 className="inline w-3 h-3 ml-1.5 animate-spin" />}</span>
                  <div className="flex rounded-lg border border-neutral-700 overflow-hidden">
                    {RANGES.map((r2) => (
                      <button key={r2} type="button" onClick={() => setRange(r2)} className={`px-2 py-0.5 text-[11px] ${range === r2 ? 'bg-sky-600 text-white' : 'text-neutral-400 hover:text-white'}`}>{r2}</button>
                    ))}
                  </div>
                </div>
                <Chart data={hist} range={range} width={chartWidth} />
              </div>
            )}
          </div>
        ))}
      </div>
      {!shown.length && <div className="text-neutral-500">No interface matches.</div>}
      {!all && !ql && list.length > 10 && (
        <button type="button" onClick={() => setAll(true)} className="mt-1.5 text-[11px] text-sky-300 hover:underline" data-testid="if-show-all">Show all {list.length}</button>
      )}
    </div>
  );
}

function LinksSection({ neighbors, ifs, onSelectNode, onJumpToRemoteSite, nodes }) {
  if (!neighbors) return <Loader2 className="w-4 h-4 animate-spin text-neutral-500" />;
  if (!neighbors.length) return <div className="text-neutral-500">No links on the canvas.</div>;
  const byName = new Map((ifs?.interfaces || []).map((i) => [ifKey(i.name), i]));
  return (
    <div className="space-y-1" data-testid="panel-links-list">
      {neighbors.map((n) => {
        const live = n.localPort ? byName.get(ifKey(n.localPort)) : null;
        const other = n.nodeId ? nodes.find((x) => x.id === n.nodeId) : null;
        const go = other ? () => (other.type === 'remote_peer' ? onJumpToRemoteSite?.(other) : onSelectNode?.(other)) : null;
        return (
          <div key={n.linkId} className="px-2 py-1.5 rounded-md border border-neutral-800 bg-[#1b1b1e]" data-testid="link-row">
            <div className="flex items-center gap-1.5">
              <button type="button" disabled={!go} onClick={go || undefined} className="text-neutral-100 font-medium truncate hover:text-sky-300 disabled:hover:text-neutral-100 text-left" title={go ? 'Show this device' : ''}>{n.name}</button>
              {n.lag && <span className="px-1 rounded bg-violet-500/15 text-violet-200 text-[10px]">LAG</span>}
              {go && <ChevronRight className="w-3 h-3 text-neutral-600" />}
              <span className="flex-1" />
              {live && <Rates i={live} />}
            </div>
            <div className="text-[10px] text-neutral-500 truncate">
              {n.localPort || '?'} → {n.remotePort || '?'}{n.capacity ? ` · ${n.capacity}` : ''}{live?.status && live.status !== 'up' ? ` · ${live.status}` : ''}
            </div>
            {live && <UtilBar i={live} />}
          </div>
        );
      })}
    </div>
  );
}

// ------------------------------------------------------------------ 9.3.0 acknowledge
function AckBox({ problem, onDone }) {
  const [open, setOpen] = useState(false);
  const [msg, setMsg] = useState('');
  const [close, setClose] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  if (!open) {
    return problem.acknowledged
      ? <button type="button" onClick={() => setOpen(true)} className="text-[10px] text-neutral-500 hover:text-sky-300 mt-0.5" data-testid="ack-open">Add a message</button>
      : <button type="button" onClick={() => setOpen(true)} className="text-[10px] text-sky-300 hover:underline mt-0.5" data-testid="ack-open">Acknowledge</button>;
  }
  const send = async () => {
    setBusy(true);
    setErr('');
    try {
      const r = await apiFetch(`/zabbix/problems/${problem.id}/ack`, { method: 'POST', body: JSON.stringify({ message: msg, close }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      setOpen(false);
      setMsg('');
      setClose(false);
      onDone?.();
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-1.5 space-y-1" data-testid="ack-box">
      <textarea value={msg} onChange={(e) => setMsg(e.target.value)} rows={2} placeholder="Message (optional)" className="w-full px-2 py-1 rounded-md bg-[#141416] border border-neutral-700 text-[11px] text-neutral-100 focus:outline-none focus:border-sky-500 resize-none" data-testid="ack-message" />
      <div className="flex items-center gap-2">
        <label className="flex items-center gap-1 text-[10px] text-neutral-400" title="Works only when the trigger allows manual close">
          <input type="checkbox" checked={close} onChange={(e) => setClose(e.target.checked)} data-testid="ack-close" />Close problem
        </label>
        <span className="flex-1" />
        <button type="button" onClick={() => { setOpen(false); setErr(''); }} className="px-2 py-0.5 rounded-md text-[11px] text-neutral-400 hover:text-white">Cancel</button>
        <button type="button" disabled={busy || (problem.acknowledged && !msg.trim() && !close)} onClick={send} className="px-2 py-0.5 rounded-md text-[11px] bg-sky-600 hover:bg-sky-500 text-white disabled:opacity-40" data-testid="ack-send">
          {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : problem.acknowledged ? 'Send' : 'Acknowledge'}
        </button>
      </div>
      {err && <div className="text-[10px] text-red-300 break-words" data-testid="ack-error">{err}</div>}
    </div>
  );
}

// 9.3.0: the panel's width, dragged at its left edge, kept per browser
const WMIN = 320, WMAX = 760;
function usePanelWidth() {
  const [w, setW] = useState(() => {
    try { return Math.min(WMAX, Math.max(WMIN, Number(localStorage.getItem('topoforge_device_panel_width')) || 360)); } catch (_) { return 360; }
  });
  const start = useCallback((e) => {
    e.preventDefault();
    e.stopPropagation();
    const x0 = e.clientX, w0 = w;
    let last = w0;
    const move = (ev) => {
      last = Math.min(WMAX, Math.max(WMIN, w0 + (x0 - ev.clientX)));
      setW(last);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.style.cursor = '';
      try { localStorage.setItem('topoforge_device_panel_width', String(Math.round(last))); } catch (_) { /* private mode */ }
    };
    document.body.style.cursor = 'ew-resize';
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }, [w]);
  return [w, start];
}

// ------------------------------------------------------------------ panel
export default function DevicePanel({ node, nodes = [], isAdmin, onClose, onOpenWebSsh, onReadDevice, onSelectNode, onJumpToRemoteSite, autoOpen = true, onToggleAuto }) {
  const [details, setDetails] = useState(null);
  const [health, setHealth] = useState(null);
  const [healthErr, setHealthErr] = useState('');
  const [metric, setMetric] = useState('cpu');
  const [range, setRange] = useState('1h');
  const [hist, setHist] = useState(null);
  const [histBusy, setHistBusy] = useState(false);
  const [ifs, setIfs] = useState(null);
  const [ifsErr, setIfsErr] = useState('');
  const [panelWidth, startResize] = usePanelWidth();
  const id = node?.id;

  // the activity bar moves left of the panel while it is open
  useEffect(() => {
    window.__topoforgeDevicePanelOpen = panelWidth;
    window.dispatchEvent(new CustomEvent('topoforge:device-panel', { detail: { open: true, width: panelWidth } }));
  }, [panelWidth]);
  useEffect(() => {
    return () => {
      window.__topoforgeDevicePanelOpen = false;
      window.dispatchEvent(new CustomEvent('topoforge:device-panel', { detail: { open: false } }));
    };
  }, []);

  useEffect(() => {
    setDetails(null);
    setHealth(null);
    setHealthErr('');
    setHist(null);
    setIfs(null);
    setIfsErr('');
  }, [id]);

  const matched = Boolean(health?.matched);
  useEffect(() => {
    if (!id || !matched) return undefined;
    let alive = true;
    const load = () => getJson(`/zabbix/node/${id}/interfaces`).then((d) => { if (alive) { setIfs(d); setIfsErr(''); } }).catch((e) => alive && setIfsErr(e.message));
    load();
    const t = setInterval(load, 30000);
    return () => { alive = false; clearInterval(t); };
  }, [id, matched]);

  const loadDetails = useCallback(() => id && getJson(`/nodes/${id}/details`).then(setDetails).catch(() => {}), [id]);
  const loadHealth = useCallback(() => id && getJson(`/zabbix/node/${id}/health`).then((h) => { setHealth(h); setHealthErr(''); }).catch((e) => setHealthErr(e.message)), [id]);
  useEffect(() => {
    loadDetails();
    loadHealth();
    const a = setInterval(loadHealth, 30000);
    const b = setInterval(loadDetails, 60000);
    return () => { clearInterval(a); clearInterval(b); };
  }, [loadDetails, loadHealth]);

  // first metric that this device has
  useEffect(() => {
    if (!health?.matched) return;
    if (!health[metric]) {
      const first = ['cpu', 'memory', 'latency', 'temperature', 'loss'].find((m) => health[m]);
      if (first) setMetric(first);
    }
  }, [health]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadHist = useCallback(async () => {
    if (!id || !health?.matched || !health[metric]) return;
    setHistBusy(true);
    try {
      setHist(await getJson(`/zabbix/node/${id}/history?metric=${metric}&range=${range}`));
    } catch (_) {
      setHist(null);
    } finally {
      setHistBusy(false);
    }
  }, [id, metric, range, health?.matched, Boolean(health?.[metric])]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    loadHist();
    const t = setInterval(loadHist, 60000);
    return () => clearInterval(t);
  }, [loadHist]);

  const worst = useMemo(() => (health?.problems || []).filter((p) => !p.suppressed).reduce((m, p) => Math.max(m, p.severity), -1), [health]);
  if (!node) return null;

  const nb = details?.netbox;
  const disc = details?.discovery;
  const f = disc?.facts;
  const z = health?.matched ? health : null;
  const availTone = z?.host.availability === 'up' ? 'bg-emerald-400' : z?.host.availability === 'down' ? 'bg-red-500' : 'bg-neutral-500';

  return (
    <aside
      style={{ width: `${panelWidth}px` }}
      className="absolute right-4 top-[68px] bottom-4 z-40 max-w-[calc(100%-2rem)] flex flex-col bg-[#202023]/97 backdrop-blur-md border border-neutral-700/80 rounded-2xl shadow-2xl text-xs overflow-hidden"
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      data-testid="device-panel"
    >
      <div onPointerDown={startResize} className="absolute left-0 top-0 bottom-0 w-1.5 cursor-ew-resize hover:bg-sky-500/40 z-10" title="Drag to resize" data-testid="panel-resize" />
      {/* header */}
      <div className="px-4 pt-3 pb-2.5">
        <div className="flex items-start gap-2">
          <Server className="w-4 h-4 text-sky-300 mt-0.5 shrink-0" />
          <div className="flex-1 min-w-0">
            <div className="text-[14px] font-semibold text-neutral-100 truncate" title={node.name} data-testid="panel-name">{node.name}</div>
            <div className="text-[11px] text-neutral-500 truncate">
              {[node.type, details?.site?.name, nb?.ip || node.netboxIp].filter(Boolean).join(' · ')}
            </div>
          </div>
          <button type="button" onClick={onClose} className="p-1 rounded-md text-neutral-500 hover:text-white hover:bg-neutral-800" title="Close (Esc)" data-testid="panel-close">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 mt-2">
          {z && (
            <span className="flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-neutral-800 text-neutral-300" title={z.host.interfaceError || `Zabbix host ${z.host.name}`}>
              <span className={`w-1.5 h-1.5 rounded-full ${availTone}`} />Zabbix {z.host.availability}{z.host.maintenance ? ' · maintenance' : ''}
            </span>
          )}
          {z && (
            <span className={`flex items-center gap-1 px-1.5 py-0.5 rounded-md ${worst >= 4 ? 'bg-red-500/15 text-red-200' : worst >= 2 ? 'bg-amber-500/15 text-amber-100' : 'bg-emerald-500/10 text-emerald-200'}`}>
              {worst >= 2 ? <AlertTriangle className="w-3 h-3" /> : <CheckCircle2 className="w-3 h-3" />}
              {z.problems.length ? `${z.problems.length} problem(s)` : 'No problems'}
            </span>
          )}
          {nb?.status && <span className="px-1.5 py-0.5 rounded-md bg-neutral-800 text-neutral-300">NetBox {nb.status}</span>}
          {z?.uptimeSec !== null && z?.uptimeSec !== undefined && <span className="px-1.5 py-0.5 rounded-md bg-neutral-800 text-neutral-300">up {duration(z.uptimeSec)}</span>}
        </div>
        <div className="flex flex-wrap gap-1.5 mt-2.5">
          {onOpenWebSsh && (
            <button type="button" onClick={() => onOpenWebSsh(node)} className="flex items-center gap-1 px-2 py-1 rounded-lg bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700"><Terminal className="w-3 h-3" />SSH</button>
          )}
          {isAdmin && onReadDevice && node.netboxDeviceId && (
            <button type="button" onClick={() => onReadDevice(node)} className="flex items-center gap-1 px-2 py-1 rounded-lg bg-neutral-800 border border-neutral-700 text-violet-200 hover:bg-neutral-700"><ScanLine className="w-3 h-3" />Read now</button>
          )}
          {z?.links?.latest && (
            <a href={z.links.latest} target="_blank" rel="noreferrer" className="flex items-center gap-1 px-2 py-1 rounded-lg bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700"><ExternalLink className="w-3 h-3" />Zabbix</a>
          )}
          {nb?.url && (
            <a href={nb.url} target="_blank" rel="noreferrer" className="flex items-center gap-1 px-2 py-1 rounded-lg bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700"><ExternalLink className="w-3 h-3" />NetBox</a>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto">
        {/* health */}
        <Section title="Health" icon={Activity} testid="panel-health" right={z && <span className="text-[10px] text-neutral-600">every 30 s</span>}>
          {!health && !healthErr && <Loader2 className="w-4 h-4 animate-spin text-neutral-500" />}
          {healthErr && <div className="text-red-300" data-testid="panel-health-error">Zabbix: {healthErr}</div>}
          {health && health.configured === false && <div className="text-neutral-500">Zabbix is not set up (Zabbix settings).</div>}
          {health && health.configured && !health.matched && (
            <div className="flex gap-1.5 text-neutral-400" data-testid="panel-not-matched"><Info className="w-3.5 h-3.5 shrink-0 mt-0.5" />{health.reason}</div>
          )}
          {z && (
            <>
              <div className="grid grid-cols-3 gap-1.5">
                <Tile icon={Cpu} label="CPU" value={fmt(z.cpu?.value, '%')} sub={z.mapped?.cpu ? 'mapped item' : z.cpu?.count > 1 ? `busiest of ${z.cpu.count}` : null} level={level(z.cpu?.value, 75, 90)} active={metric === 'cpu'} onClick={z.cpu ? () => setMetric('cpu') : null} testid="tile-cpu" />
                <Tile icon={MemoryStick} label="Memory" value={fmt(z.memory?.value, '%')} sub={z.mapped?.memory ? 'mapped item' : null} level={level(z.memory?.value, 80, 92)} active={metric === 'memory'} onClick={z.memory ? () => setMetric('memory') : null} testid="tile-memory" />
                <Tile icon={Thermometer} label="Temperature" value={fmt(z.temperature?.value, z.temperature?.units || '°C')} sub={z.mapped?.temperature ? 'mapped item' : z.temperature?.count > 1 ? `hottest of ${z.temperature.count}` : null} level={level(z.temperature?.value, 60, 75)} active={metric === 'temperature'} onClick={z.temperature ? () => setMetric('temperature') : null} testid="tile-temperature" />
                <Tile icon={Wifi} label="Ping" value={z.reachable === null ? '-' : z.reachable ? 'up' : 'down'} level={z.reachable === false ? 'bad' : null} testid="tile-ping" />
                <Tile icon={Timer} label="Latency" value={fmt(z.latency?.value, 'ms')} level={level(z.latency?.value, 50, 200)} active={metric === 'latency'} onClick={z.latency ? () => setMetric('latency') : null} testid="tile-latency" />
                <Tile icon={Activity} label="Loss" value={fmt(z.loss?.value, '%')} level={level(z.loss?.value, 1, 20)} active={metric === 'loss'} onClick={z.loss ? () => setMetric('loss') : null} testid="tile-loss" />
              </div>
              {['cpu', 'memory', 'latency', 'temperature', 'loss'].some((m) => z[m]) && (
                <div className="mt-3">
                  <div className="flex items-center gap-2 mb-1.5">
                    <span className="text-neutral-300 font-medium flex-1" data-testid="panel-chart-title">{{ cpu: 'CPU', memory: 'Memory', latency: 'Latency', temperature: 'Temperature', loss: 'Packet loss' }[metric]}{histBusy && <Loader2 className="inline w-3 h-3 ml-1.5 animate-spin text-neutral-500" />}</span>
                    <div className="flex rounded-lg border border-neutral-700 overflow-hidden" data-testid="panel-ranges">
                      {RANGES.map((r) => (
                        <button key={r} type="button" onClick={() => setRange(r)} className={`px-2 py-0.5 text-[11px] ${range === r ? 'bg-sky-600 text-white' : 'text-neutral-400 hover:text-white'}`}>{r}</button>
                      ))}
                    </div>
                  </div>
                  <Chart data={hist} range={range} width={panelWidth - 32} />
                </div>
              )}
              {!['cpu', 'memory', 'latency', 'temperature', 'loss'].some((m) => z[m]) && (
                <div className="mt-2 text-neutral-500">Zabbix has no CPU, memory, temperature or ICMP items for this host.</div>
              )}
            </>
          )}
        </Section>

        {/* TopoForge ping */}
        {id && node?.type !== 'remote_peer' && (
          <Section title="Ping (TopoForge)" icon={Wifi} testid="panel-ping-section" right={<span className="text-[10px] text-neutral-600">kept 24 h</span>}>
            <PingHistory nodeId={id} width={panelWidth - 32} />
          </Section>
        )}

        {/* 9.7.0 configuration */}
        {id && node?.type !== 'remote_peer' && node?.type !== 'cloud' && (
          <Section title="Configuration" icon={FileCode2} testid="panel-config-section">
            <ConfigSummary nodeId={id} isAdmin={isAdmin} />
          </Section>
        )}

        {/* problems */}
        {z && (
          <Section title="Problems" icon={AlertTriangle} testid="panel-problems" right={z.links?.problems && <a href={z.links.problems} target="_blank" rel="noreferrer" className="text-[10px] text-sky-300 hover:underline">in Zabbix</a>}>
            {!z.problems.length ? (
              <div className="text-neutral-500">No current problems.</div>
            ) : (
              <div className="space-y-1">
                {z.problems.map((p) => (
                  <div key={p.id} className={`flex items-start gap-2 px-2 py-1.5 rounded-md bg-[#1b1b1e] border border-neutral-800 ${p.suppressed ? 'opacity-50' : ''}`} data-testid="panel-problem">
                    <span className={`w-2 h-2 rounded-full mt-1 shrink-0 ${SEV[p.severity]?.cls || 'bg-neutral-500'}`} title={p.severityLabel} />
                    <div className="flex-1 min-w-0">
                      <div className="text-neutral-200 break-words">{p.name}</div>
                      <div className="text-[10px] text-neutral-500">{p.severityLabel} · {ago(p.since)}{p.acknowledged ? ' · acknowledged' : ''}{p.suppressed ? ' · suppressed' : ''}</div>
                      {isAdmin && <AckBox problem={p} onDone={loadHealth} />}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Section>
        )}

        {/* 9.2.0 interfaces */}
        {z && (
          <Section title="Interfaces" icon={Network} testid="panel-interfaces" right={ifs?.interfaces?.length ? <span className="text-[10px] text-neutral-600">by traffic</span> : null}>
            <InterfacesSection nodeId={id} ifs={ifs} err={ifsErr} chartWidth={panelWidth - 48} />
          </Section>
        )}

        {/* 9.2.0 links on the canvas */}
        <Section title="Links" icon={Link2} testid="panel-links" right={details?.neighbors?.length ? <span className="text-[10px] text-neutral-600">{details.neighbors.length}</span> : null}>
          <LinksSection neighbors={details?.neighbors} ifs={ifs} nodes={nodes} onSelectNode={onSelectNode} onJumpToRemoteSite={onJumpToRemoteSite} />
        </Section>

        {/* inventory */}
        <Section title="Inventory" icon={Database} testid="panel-inventory">
          {!details ? (
            <Loader2 className="w-4 h-4 animate-spin text-neutral-500" />
          ) : (
            <div>
              <Row k="Model" v={nb?.model || f?.model || z?.inventory?.model} />
              <Row k="Vendor" v={f?.vendor} />
              <Row k="Serial" v={f?.serial || z?.inventory?.serial} />
              <Row k="OS version" v={f?.osVersion || z?.inventory?.os} />
              <Row k="Platform" v={f?.platform} />
              <Row k="Stack / chassis members" v={f?.members > 1 ? f.members : null} />
              <Row k="Rack" v={nb?.rack} />
              <Row k="Management IP" v={nb?.ip || disc?.mgmtIp} />
              {!nb && <div className="text-neutral-500 py-0.5">Not linked to a NetBox device.</div>}
              <div className="mt-2 pt-2 border-t border-neutral-800">
                {disc ? (
                  <>
                    <div className="flex items-center gap-1.5 text-neutral-400 mb-0.5"><Clock className="w-3 h-3" />Device Discovery</div>
                    <Row k="Last good read" v={disc.lastSeenAt ? ago(disc.lastSeenAt) : 'never'} title={disc.lastSeenAt ? new Date(disc.lastSeenAt).toLocaleString([], { hour12: false }) : ''} />
                    <Row k="Target" v={`${disc.name} · ${disc.driver}${disc.enabled ? '' : ' · disabled'}`} />
                    {disc.lastError && <div className="text-red-300 break-words py-0.5" title={disc.lastError}>Last error: {disc.lastError}</div>}
                  </>
                ) : (
                  <div className="text-neutral-500">Not a Device Discovery target.</div>
                )}
              </div>
            </div>
          )}
        </Section>
      </div>
      {onToggleAuto && (
        <label className="flex items-center gap-2 px-4 py-2 border-t border-neutral-800 text-[11px] text-neutral-500" title="Off: open it from the device's right-click menu (Device details)">
          <input type="checkbox" checked={autoOpen} onChange={(e) => onToggleAuto(e.target.checked)} data-testid="panel-auto" />
          Open this panel when a device is clicked
        </label>
      )}
    </aside>
  );
}
