import React, { useEffect, useState } from 'react';
import { Activity, Settings2, Check, X } from 'lucide-react';

// 9.5.0: colours of the "Link traffic" layer (shared with LinksLayer)
export const TRAFFIC_COLORS = { ok: '#22c55e', warning: '#f59e0b', critical: '#ef4444', down: '#71717a' };

/** 4200000000 -> "4.2 Gbps" */
export function fmtBps(v) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return '—';
  const n = Number(v);
  const units = [[1e12, 'Tbps'], [1e9, 'Gbps'], [1e6, 'Mbps'], [1e3, 'Kbps']];
  for (const [d, u] of units) {
    if (n >= d) {
      const x = n / d;
      return `${x >= 100 ? Math.round(x) : x.toFixed(1).replace(/\.0$/, '')} ${u}`;
    }
  }
  return `${Math.round(n)} bps`;
}

const ago = (t) => {
  if (!t) return '';
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  return s < 60 ? `${s}s ago` : `${Math.round(s / 60)} min ago`;
};

/** bottom-left: what the colours mean, how many links have data, thresholds (admins edit them) */
export default function TrafficLegend({ data, loading, error, isAdmin, onSaveThresholds }) {
  const th = data?.thresholds || { warn: 50, crit: 80 };
  const [editing, setEditing] = useState(false);
  const [warn, setWarn] = useState(th.warn);
  const [crit, setCrit] = useState(th.crit);
  const [saveErr, setSaveErr] = useState('');
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((x) => x + 1), 10000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (!editing) { setWarn(th.warn); setCrit(th.crit); }
  }, [th.warn, th.crit, editing]);

  if (!data && !loading && !error) return null;
  const c = data?.counts;
  const save = async () => {
    setSaveErr('');
    try {
      await onSaveThresholds({ warn: Number(warn), crit: Number(crit) });
      setEditing(false);
    } catch (err) {
      setSaveErr(err.message);
    }
  };
  const dot = (color) => <span className="w-3 h-1.5 rounded-full inline-block" style={{ background: color }} />;

  return (
    <div className="absolute right-6 top-[124px] z-30 bg-neutral-900/90 backdrop-blur border border-neutral-800 rounded-xl shadow-lg px-3 py-2 text-[11px] text-neutral-300 max-w-[300px]" data-testid="traffic-legend" onPointerDown={(e) => e.stopPropagation()}>
      <div className="flex items-center gap-1.5 text-neutral-200 font-medium">
        <Activity className="w-3.5 h-3.5 text-sky-300" />
        Link traffic
        <span className="flex-1" />
        {isAdmin && data?.configured && !editing && (
          <button type="button" onClick={() => setEditing(true)} className="p-0.5 rounded text-neutral-500 hover:text-white hover:bg-neutral-800" title="Change the thresholds">
            <Settings2 className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
      {data && data.configured === false ? (
        <div className="text-neutral-500 mt-1">Zabbix is not set up</div>
      ) : error ? (
        <div className="text-red-300 mt-1">{error}</div>
      ) : editing ? (
        <div className="mt-1.5 flex flex-col gap-1.5">
          <label className="flex items-center gap-2">{dot(TRAFFIC_COLORS.warning)} from
            <input type="number" min="1" max="98" value={warn} onChange={(e) => setWarn(e.target.value)} className="w-14 px-1.5 py-0.5 bg-neutral-800 border border-neutral-700 rounded text-white" data-testid="th-warn" />%
          </label>
          <label className="flex items-center gap-2">{dot(TRAFFIC_COLORS.critical)} from
            <input type="number" min="2" max="99" value={crit} onChange={(e) => setCrit(e.target.value)} className="w-14 px-1.5 py-0.5 bg-neutral-800 border border-neutral-700 rounded text-white" data-testid="th-crit" />%
          </label>
          {saveErr && <div className="text-red-300">{saveErr}</div>}
          <div className="flex gap-1.5 justify-end">
            <button type="button" onClick={() => setEditing(false)} className="p-1 rounded text-neutral-400 hover:text-white hover:bg-neutral-800" title="Cancel"><X className="w-3.5 h-3.5" /></button>
            <button type="button" onClick={save} className="p-1 rounded text-emerald-300 hover:bg-emerald-500/15" title="Save" data-testid="th-save"><Check className="w-3.5 h-3.5" /></button>
          </div>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 mt-1.5">
            <span className="flex items-center gap-1">{dot(TRAFFIC_COLORS.ok)} &lt;{th.warn}%</span>
            <span className="flex items-center gap-1">{dot(TRAFFIC_COLORS.warning)} {th.warn}–{th.crit}%</span>
            <span className="flex items-center gap-1">{dot(TRAFFIC_COLORS.critical)} ≥{th.crit}%</span>
            <span className="flex items-center gap-1">{dot(TRAFFIC_COLORS.down)} down</span>
          </div>
          <div className="text-neutral-500 mt-1" data-testid="traffic-counts">
            {c ? `${c.withData} of ${c.withPorts} links with ports have Zabbix data` : loading ? 'Reading Zabbix…' : ''}
            {data?.at ? ` · ${ago(data.at)}` : ''}
          </div>
        </>
      )}
    </div>
  );
}
