import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  X, Cpu, MemoryStick, Thermometer, Timer, Activity, Wifi, AlertTriangle, CheckCircle2, ExternalLink,
  Terminal, ScanLine, Loader2, Server, Database, Clock, Info
} from 'lucide-react';
import { apiFetch } from '../../api/client';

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
const when = (ts, range) =>
  new Date(ts).toLocaleString([], range === '7d' ? { month: 'short', day: 'numeric', hour: '2-digit', hour12: false } : { hour: '2-digit', minute: '2-digit', hour12: false });

// ------------------------------------------------------------------ chart
function Chart({ data, range }) {
  const [hover, setHover] = useState(null);
  const W = 328, H = 132, L = 34, R = 8, T = 10, B = 20;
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
            <text x={L - 4} y={Y(v) + 3} textAnchor="end" fontSize="9" fill="#737373">{isPct ? `${Math.round(v)}%` : v >= 100 ? Math.round(v) : v.toFixed(1)}</text>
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
              {fmt(p[1], data.units)}{range !== '1h' && p[3] !== p[1] ? ` (max ${fmt(p[3], data.units)})` : ''}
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

// ------------------------------------------------------------------ panel
export default function DevicePanel({ node, isAdmin, onClose, onOpenWebSsh, onReadDevice, autoOpen = true, onToggleAuto }) {
  const [details, setDetails] = useState(null);
  const [health, setHealth] = useState(null);
  const [healthErr, setHealthErr] = useState('');
  const [metric, setMetric] = useState('cpu');
  const [range, setRange] = useState('1h');
  const [hist, setHist] = useState(null);
  const [histBusy, setHistBusy] = useState(false);
  const id = node?.id;

  // the activity bar moves left of the panel while it is open
  useEffect(() => {
    window.__topoforgeDevicePanelOpen = true;
    window.dispatchEvent(new CustomEvent('topoforge:device-panel', { detail: { open: true } }));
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
  }, [id]);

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
      className="absolute right-4 top-[68px] bottom-4 z-40 w-[360px] max-w-[calc(100%-2rem)] flex flex-col bg-[#202023]/97 backdrop-blur-md border border-neutral-700/80 rounded-2xl shadow-2xl text-xs overflow-hidden"
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      data-testid="device-panel"
    >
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
                <Tile icon={Cpu} label="CPU" value={fmt(z.cpu?.value, '%')} sub={z.cpu?.count > 1 ? `busiest of ${z.cpu.count}` : null} level={level(z.cpu?.value, 75, 90)} active={metric === 'cpu'} onClick={z.cpu ? () => setMetric('cpu') : null} testid="tile-cpu" />
                <Tile icon={MemoryStick} label="Memory" value={fmt(z.memory?.value, '%')} level={level(z.memory?.value, 80, 92)} active={metric === 'memory'} onClick={z.memory ? () => setMetric('memory') : null} testid="tile-memory" />
                <Tile icon={Thermometer} label="Temperature" value={fmt(z.temperature?.value, z.temperature?.units || '°C')} sub={z.temperature?.count > 1 ? `hottest of ${z.temperature.count}` : null} level={level(z.temperature?.value, 60, 75)} active={metric === 'temperature'} onClick={z.temperature ? () => setMetric('temperature') : null} testid="tile-temperature" />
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
                  <Chart data={hist} range={range} />
                </div>
              )}
              {!['cpu', 'memory', 'latency', 'temperature', 'loss'].some((m) => z[m]) && (
                <div className="mt-2 text-neutral-500">Zabbix has no CPU, memory, temperature or ICMP items for this host.</div>
              )}
            </>
          )}
        </Section>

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
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Section>
        )}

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
