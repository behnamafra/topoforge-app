import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Activity, Loader2, CheckCircle2, AlertTriangle, X, ChevronDown, ChevronUp, Upload, ClipboardList, Radar, ScanLine, RefreshCw, CalendarClock } from 'lucide-react';
import { apiFetch } from '../../api/client';
import { summaryText } from '../canvas/SiteSyncStatus';

// 8.1.0: what is running in Device Discovery (inventory runs, applies to NetBox, subnet sweeps),
// shown at the bottom of the page whatever window is open. Finished items stay 15 minutes.
// 8.4.0: also "Read device now" and site syncs from NetBox (manual ones, and automatic ones that failed).

const ACTIVE = new Set(['running', 'queued']);
const fmtAgo = (ts) => {
  const s = Math.round((Date.now() - (ts || 0)) / 1000);
  return s < 60 ? `${s}s ago` : `${Math.round(s / 60)}m ago`;
};

function toItems(a) {
  const items = [];
  for (const j of a.applies || []) {
    const active = j.status === 'running';
    items.push({
      id: `apply:${j.id}`,
      tab: 'changes',
      icon: Upload,
      active,
      ok: j.status === 'done' && !j.failed,
      title: active ? `Apply · set ${j.setNumber} · ${j.setDone}/${j.setTotal}` : `Apply ${j.status}`,
      detail: active ? j.message : `${j.applied} applied${j.failed ? ` · ${j.failed} failed` : ''}${j.stoppedBy ? ' · stopped' : ''}`,
      warn: /NetBox is busy/.test(j.message || '') || ['stopped', 'failed'].includes(j.status) || j.failed > 0,
      pct: active && j.setTotal ? Math.round((j.setDone / j.setTotal) * 100) : null,
      at: j.finishedAt || j.updatedAt
    });
  }
  for (const r of a.runs || []) {
    const p = r.progress || {};
    const finished = (p.done || 0) + (p.failed || 0) + (p.cancelled || 0);
    const active = r.status === 'running';
    items.push({
      id: `run:${r.id}`,
      tab: 'inventory',
      icon: ClipboardList,
      active,
      ok: r.status === 'done' && !p.failed,
      title: `Inventory · ${r.scopeLabel || r.scope}`,
      detail: active ? `${finished}/${r.total} devices` : `${r.status}${p.failed ? ` · ${p.failed} failed` : ''}`,
      warn: p.failed > 0,
      pct: active && r.total ? Math.round((finished / r.total) * 100) : null,
      at: r.finishedAt || r.createdAt
    });
  }
  for (const s of a.sweeps || []) {
    const active = ACTIVE.has(s.status);
    items.push({
      id: `sweep:${s.id}`,
      tab: 'newdevices',
      icon: Radar,
      active,
      ok: s.status === 'done',
      title: `${s.candidateId ? 'Probe' : 'Sweep'} · ${s.cidr}`,
      detail: active ? s.status : s.status === 'done' ? `${s.alive} answered · ${s.added} new` : s.error || s.status,
      warn: ['failed'].includes(s.status),
      pct: null,
      at: s.finishedAt || s.createdAt
    });
  }
  for (const d of a.deviceReads || []) {
    const active = ['reading', 'applying', 'refreshing'].includes(d.status);
    const parts = [];
    if (d.applied) parts.push(`${d.applied} written to NetBox`);
    if (d.failed) parts.push(`${d.failed} failed`);
    if (d.toReview) parts.push(`${d.toReview} to review in Changes`);
    if (!parts.length && d.status === 'done' && !d.warn) parts.push('NetBox already matches');
    items.push({
      id: `read:${d.id}`,
      tab: d.toReview || d.failed ? 'changes' : 'inventory',
      icon: ScanLine,
      active,
      ok: d.status === 'done' && !d.warn && !d.failed,
      title: `Read device · ${d.nodeName}`,
      detail: active ? d.message : d.status === 'failed' ? d.error : [parts.join(' · '), d.warn].filter(Boolean).join(' · '),
      warn: d.status === 'failed' || Boolean(d.warn) || d.failed > 0,
      pct: null,
      at: d.finishedAt || d.updatedAt
    });
  }
  for (const s of a.scheduleRuns || []) {
    const active = ['reading', 'applying', 'refreshing'].includes(s.status);
    const parts = [`${s.readOk}/${s.targets} read`];
    if (s.readFailed) parts.push(`${s.readFailed} failed`);
    if (s.applied) parts.push(`${s.applied} written to NetBox`);
    if (s.toReview) parts.push(`${s.toReview} to review`);
    items.push({
      id: `sched:${s.id}`,
      tab: 'schedules',
      icon: CalendarClock,
      active,
      ok: s.status === 'done' && !s.warn && !s.readFailed,
      title: `Scheduled read · ${s.siteName}`,
      detail: active ? s.message : ['failed', 'skipped'].includes(s.status) ? s.error : [parts.join(' · '), s.warn].filter(Boolean).join(' · '),
      warn: ['failed', 'skipped'].includes(s.status) || Boolean(s.warn) || s.readFailed > 0,
      pct: active && s.targets && s.status === 'reading' ? Math.round(((s.readOk + s.readFailed) / s.targets) * 100) : null,
      at: s.finishedAt || s.createdAt
    });
  }
  for (const s of a.siteSyncs || []) {
    items.push({
      id: `site:${s.siteId}:${s.lastAt || s.runningSince}`,
      tab: null,
      icon: RefreshCw,
      active: s.running,
      ok: s.ok === true,
      title: `Topology · ${s.siteName}`,
      detail: s.running ? 'Updating from NetBox…' : s.ok ? summaryText(s.summary) : s.error || 'failed',
      warn: s.ok === false,
      pct: null,
      at: s.running ? s.runningSince : s.lastAt
    });
  }
  return items.sort((x, y) => Number(y.active) - Number(x.active) || (y.at || 0) - (x.at || 0));
}

/** device reads and site syncs that just finished: the canvas should show their result now */
function finishedNow(prev, next) {
  if (!prev) return false;
  const wasActive = new Set([
    ...(prev.deviceReads || []).filter((d) => ['reading', 'applying', 'refreshing'].includes(d.status)).map((d) => `r:${d.id}`),
    ...(prev.siteSyncs || []).filter((s) => s.running).map((s) => `s:${s.siteId}`),
    ...(prev.scheduleRuns || []).filter((s) => ['reading', 'applying', 'refreshing'].includes(s.status)).map((s) => `c:${s.id}`)
  ]);
  if (!wasActive.size) return false;
  return (next.deviceReads || []).some((d) => wasActive.has(`r:${d.id}`) && !['reading', 'applying', 'refreshing'].includes(d.status))
    || (next.scheduleRuns || []).some((s) => wasActive.has(`c:${s.id}`) && !['reading', 'applying', 'refreshing'].includes(s.status))
    || (next.siteSyncs || []).some((s) => wasActive.has(`s:${s.siteId}`) && !s.running)
    || [...wasActive].some((k) => k.startsWith('s:') && !(next.siteSyncs || []).some((s) => `s:${s.siteId}` === k));
}

/** call after starting a run, an apply or a sweep */
export const pokeActivity = () => window.dispatchEvent(new Event('topoforge:activity'));

export default function ActivityBar({ onOpen }) {
  const [data, setData] = useState(null);
  // 9.1.0: stay left of the device panel while it is open
  const [panelOpen, setPanelOpen] = useState(() => window.__topoforgeDevicePanelOpen || false);
  useEffect(() => {
    const on = (e) => setPanelOpen(e.detail?.open ? e.detail.width || 360 : false);
    window.addEventListener('topoforge:device-panel', on);
    return () => window.removeEventListener('topoforge:device-panel', on);
  }, []);
  const [open, setOpen] = useState(true);
  const [dismissed, setDismissed] = useState(() => {
    try {
      return new Set(JSON.parse(sessionStorage.getItem('topoforge_activity_dismissed') || '[]'));
    } catch (_) {
      return new Set();
    }
  });
  const timer = useRef(null);
  const latest = useRef(null);

  const items = useMemo(() => (data ? toItems(data).filter((i) => i.active || !dismissed.has(i.id)) : []), [data, dismissed]);
  const activeCount = items.filter((i) => i.active).length;

  // fast while something runs, slow otherwise
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const r = await apiFetch('/discovery/activity');
        if (r.ok && alive) {
          const d = await r.json();
          if (finishedNow(latest.current, d)) window.dispatchEvent(new Event('topoforge:topology-changed'));
          latest.current = d;
          setData(d);
        }
      } catch (_) {
        /* offline: try again later */
      }
      if (!alive) return;
      const busy = latest.current ? toItems(latest.current).some((i) => i.active) : false;
      timer.current = setTimeout(tick, busy ? 2000 : 10000);
    };
    tick();
    // something was just started somewhere: look now instead of at the next slow tick
    const poke = () => {
      clearTimeout(timer.current);
      tick();
    };
    window.addEventListener('topoforge:activity', poke);
    return () => {
      alive = false;
      clearTimeout(timer.current);
      window.removeEventListener('topoforge:activity', poke);
    };
  }, []);

  if (!items.length) return null;
  const dismiss = (id) => {
    const next = new Set(dismissed);
    next.add(id);
    setDismissed(next);
    try {
      sessionStorage.setItem('topoforge_activity_dismissed', JSON.stringify([...next].slice(-100)));
    } catch (_) {
      /* ignore */
    }
  };

  return (
    <div style={panelOpen ? { right: `${(Number(panelOpen) || 360) + 32}px` } : undefined} className="fixed bottom-4 right-4 z-[150] w-[340px] max-w-[calc(100vw-2rem)] rounded-xl border border-neutral-700 bg-[#1b1b1e]/95 backdrop-blur-md shadow-2xl text-xs" data-testid="activity-bar">
      <button type="button" onClick={() => setOpen(!open)} className="w-full flex items-center gap-2 px-3 py-2 text-neutral-200">
        {activeCount ? <Loader2 className="w-3.5 h-3.5 animate-spin text-violet-300" /> : <Activity className="w-3.5 h-3.5 text-neutral-400" />}
        <span className="font-medium">Activity</span>
        <span className="text-neutral-500">{activeCount ? `${activeCount} running` : `${items.length} recent`}</span>
        <span className="ml-auto text-neutral-500">{open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}</span>
      </button>
      {open && (
        <div className="border-t border-neutral-800 max-h-64 overflow-y-auto">
          {items.slice(0, 8).map((i) => {
            const Icon = i.icon;
            return (
              <div key={i.id} className="flex items-start gap-2 px-3 py-2 border-b border-neutral-800/60 last:border-0 hover:bg-neutral-800/40" data-testid="activity-item">
                <Icon className="w-3.5 h-3.5 mt-0.5 text-neutral-400 shrink-0" />
                <button type="button" className="flex-1 min-w-0 text-left" onClick={() => i.tab && onOpen?.(i.tab)} title={i.tab ? 'Open in Device Discovery' : i.detail}>
                  <div className="flex items-center gap-1.5">
                    <span className="text-neutral-100 truncate">{i.title}</span>
                    {i.active ? <Loader2 className="w-3 h-3 animate-spin text-violet-300 shrink-0" />
                      : i.warn ? <AlertTriangle className="w-3 h-3 text-amber-300 shrink-0" />
                      : i.ok ? <CheckCircle2 className="w-3 h-3 text-emerald-300 shrink-0" /> : null}
                  </div>
                  <div className={`truncate ${i.warn && i.active ? 'text-amber-200' : 'text-neutral-500'}`}>{i.detail}{!i.active ? ` · ${fmtAgo(i.at)}` : ''}</div>
                  {i.pct !== null && (
                    <div className="mt-1 h-1 rounded bg-neutral-800 overflow-hidden"><div className="h-full bg-violet-400 transition-all" style={{ width: `${i.pct}%` }} /></div>
                  )}
                </button>
                {!i.active && (
                  <button type="button" title="Hide" onClick={() => dismiss(i.id)} className="p-0.5 text-neutral-600 hover:text-neutral-300"><X className="w-3 h-3" /></button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
