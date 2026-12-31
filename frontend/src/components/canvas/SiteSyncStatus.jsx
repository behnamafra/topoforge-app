import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw, CheckCircle2, AlertTriangle, Clock, ChevronDown, ChevronUp, Loader2 } from 'lucide-react';
import { apiFetch } from '../../api/client';

// 8.4.0: top of the site's topology: when it was last updated from NetBox, how, and what changed.

const ago = (ts, nowTs) => {
  if (!ts) return '';
  const s = Math.max(0, Math.round((nowTs - ts) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
};
const when = (ts) => (ts ? new Date(ts).toLocaleString() : '-');
const how = (st) => {
  switch (st.trigger) {
    case 'auto': return 'automatic sync';
    case 'manual': return st.by ? `Sync by ${st.by}` : 'Sync';
    case 'device': return `Refresh of ${st.device || 'a device'}${st.by ? ` by ${st.by}` : ''}`;
    case 'read': return `after reading ${st.device || 'a device'}`;
    case 'schedule': return 'after the scheduled read';
    default: return '';
  }
};

/** "+2 devices · 1 cable removed" (links are cables / connections in the topology) */
export function summaryText(sm = {}) {
  const parts = [];
  const add = (c, one, many) => {
    if (!c) return;
    if (c.added) parts.push(`+${c.added} ${c.added === 1 ? one : many}`);
    if (c.updated) parts.push(`${c.updated} ${c.updated === 1 ? one : many} updated`);
    if (c.removed) parts.push(`${c.removed} ${c.removed === 1 ? one : many} removed`);
  };
  add(sm.nodes, 'device', 'devices');
  add(sm.links, 'link', 'links');
  return parts.length ? parts.join(' · ') : 'no changes';
}

export default function SiteSyncStatus({ site, isAdmin, syncing, onSyncNow, compact = false, showHow = true }) {
  const [st, setSt] = useState(null);
  const [auto, setAuto] = useState(null);
  const [open, setOpen] = useState(false);
  const [nowTs, setNowTs] = useState(Date.now());
  const linked = Boolean(site && (site.netboxSiteId || site.netboxSiteSlug));
  const siteId = site?.id;

  const load = useCallback(async () => {
    if (!siteId) return;
    try {
      const r = await apiFetch(`/sites/sync-status?siteId=${encodeURIComponent(siteId)}`);
      if (!r.ok) return;
      const d = await r.json();
      if (d.siteId !== siteId) return;
      setSt(d);
      setAuto(d.auto || null);
      setNowTs(Date.now());
    } catch (_) {
      /* offline: keep what we have */
    }
  }, [siteId]);

  useEffect(() => {
    setSt(null);
    setOpen(false);
    if (!linked) return undefined;
    load();
    const poll = setInterval(load, 20000);
    const tick = setInterval(() => setNowTs(Date.now()), 15000);
    const now = () => load();
    window.addEventListener('topoforge:site-synced', now);
    window.addEventListener('topoforge:topology-changed', now);
    return () => {
      clearInterval(poll);
      clearInterval(tick);
      window.removeEventListener('topoforge:site-synced', now);
      window.removeEventListener('topoforge:topology-changed', now);
    };
  }, [linked, load]);

  // while a sync runs, look more often
  useEffect(() => {
    if (!st?.running && !syncing) return undefined;
    const t = setTimeout(load, 1500);
    return () => clearTimeout(t);
  }, [st, syncing, load]);

  if (!linked || !st) return null;

  const running = st.running || syncing;
  const failed = st.ok === false;
  const never = !st.lastAt && !st.running;
  // automatic sync on, but nothing good for much longer than its interval
  const late = !failed && auto?.enabled && st.lastOkAt && nowTs - st.lastOkAt > Math.max(10 * 60 * 1000, (auto.intervalSec || 60) * 5000);

  let tone = 'text-neutral-300 border-neutral-700/80';
  let Icon = CheckCircle2;
  let iconCls = 'text-emerald-400';
  let text;
  if (running) {
    Icon = Loader2;
    iconCls = 'text-cyan-300 animate-spin';
    text = compact ? 'Updating…' : 'Updating topology from NetBox…';
  } else if (never) {
    Icon = Clock;
    iconCls = 'text-neutral-500';
    text = compact ? 'Not updated yet' : 'Topology not updated from NetBox yet';
  } else if (failed) {
    Icon = AlertTriangle;
    iconCls = 'text-red-400';
    tone = 'text-red-200 border-red-500/50';
    text = `${compact ? "Update failed" : "Last update failed"} ${ago(st.lastAt, nowTs)}`;
  } else {
    if (late) {
      Icon = AlertTriangle;
      iconCls = 'text-amber-300';
      tone = 'text-amber-100 border-amber-500/40';
    }
    text = `${compact ? 'Updated' : 'Topology updated'} ${ago(st.lastOkAt, nowTs)}`;
  }

  const sm = st.summary || {};
  return (
    <div className="relative min-w-0 text-xs" data-testid="site-sync-status">
      <div className={`flex items-center gap-1.5 h-10 bg-[#252526]/95 backdrop-blur-md border rounded-2xl pl-3 pr-1.5 shadow-2xl ${tone}`}>
        <Icon className={`w-3.5 h-3.5 shrink-0 ${iconCls}`} />
        <button
          type="button"
          onClick={() => setOpen(!open)}
          className="flex items-center gap-1.5 min-w-0 text-left"
          title={`Last update: ${when(st.lastAt)}${st.lastOkAt && st.lastOkAt !== st.lastAt ? ` · last good: ${when(st.lastOkAt)}` : ''}`}
          data-testid="site-sync-text"
        >
          <span className="truncate">{text}</span>
          {showHow && !compact && !running && !never && !failed && <span className="text-neutral-500 truncate hidden lg:inline">· {how(st)}</span>}
          {compact ? null : open ? <ChevronUp className="w-3 h-3 text-neutral-500 shrink-0" /> : <ChevronDown className="w-3 h-3 text-neutral-500 shrink-0" />}
        </button>
        {isAdmin && onSyncNow && (
          <button
            type="button"
            onClick={onSyncNow}
            disabled={running}
            className="ml-1 flex items-center gap-1 px-2.5 py-1.5 rounded-xl font-medium text-emerald-300 hover:text-white hover:bg-emerald-500/15 disabled:opacity-50 shrink-0"
            title="Sync this site from NetBox now (layout is kept)"
            data-testid="site-sync-now"
          >
            <RefreshCw className={`w-3 h-3 ${running ? 'animate-spin' : ''}`} />
            {!compact && <span>Sync now</span>}
          </button>
        )}
      </div>
      {open && (
        <div className="absolute top-full left-0 mt-1.5 w-[360px] max-w-[80vw] bg-[#252526]/97 backdrop-blur-md border border-neutral-700/80 rounded-xl px-3 py-2 shadow-xl text-neutral-300 space-y-1" data-testid="site-sync-detail">
          {failed && <div className="text-red-300 break-words">{st.error || 'Unknown error'}</div>}
          <div className="flex justify-between gap-3"><span className="text-neutral-500">Last update</span><span>{when(st.lastAt)}{st.lastAt ? ` · ${failed ? 'failed' : 'OK'}` : ''}</span></div>
          {st.lastOkAt && <div className="flex justify-between gap-3"><span className="text-neutral-500">Last good update</span><span>{when(st.lastOkAt)}</span></div>}
          {st.trigger && <div className="flex justify-between gap-3"><span className="text-neutral-500">By</span><span>{how(st)}</span></div>}
          {st.lastOkAt && <div className="flex justify-between gap-3"><span className="text-neutral-500">Changed</span><span className="text-right">{summaryText(sm)}</span></div>}
          {sm.nodes && <div className="flex justify-between gap-3"><span className="text-neutral-500">On the canvas</span><span>{sm.nodes.total} devices · {sm.links?.total ?? 0} links</span></div>}
          {st.durationMs !== null && st.durationMs !== undefined && <div className="flex justify-between gap-3"><span className="text-neutral-500">Took</span><span>{(st.durationMs / 1000).toFixed(1)} s</span></div>}
          <div className="flex justify-between gap-3">
            <span className="text-neutral-500">Automatic sync</span>
            <span>{auto?.enabled ? `on, every ${auto.intervalSec} s` : 'off'}</span>
          </div>
          {late && <div className="text-amber-300">Automatic sync is on but this site has not been updated for a while: check the NetBox connection.</div>}
        </div>
      )}
    </div>
  );
}
