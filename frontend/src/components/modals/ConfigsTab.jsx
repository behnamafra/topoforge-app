import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { FileCode2, Loader2, Download, Search, CheckCircle2, AlertTriangle, Play, Columns2, Rows3, Eye, GitCompareArrows, Lock, Trash2, Archive, ChevronDown, ChevronRight, Hourglass } from 'lucide-react';
import { apiFetch } from '../../api/client';

// Phase 13 (9.7.0): configuration archive - versions per device, diff, download

const inputCls = 'px-2.5 py-1.5 rounded-lg bg-[#1b1b1e] border border-neutral-700 text-xs text-neutral-100 focus:outline-none focus:border-violet-500';
const btn = 'flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-40';
const btnGrey = `${btn} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`;
const btnViolet = `${btn} bg-violet-600 hover:bg-violet-500 text-white`;

async function api(path, options = {}) {
  const resp = await apiFetch(`/configs${path}`, { ...options, body: options.body ? JSON.stringify(options.body) : undefined });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

const timeAgo = (ts) => {
  if (!ts) return '-';
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  const d = Math.floor(s / 86400);
  return d === 1 ? 'yesterday' : `${d} days ago`;
};
const when = (ts) => (ts ? new Date(ts).toLocaleString([], { hour12: false }) : '-');
const size = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : b >= 1024 ? `${Math.round(b / 1024)} KB` : `${b} B`);
const busy = (s) => s === 'queued' || s === 'running';
const day = (ts) => (ts ? new Date(ts).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' }) : '-');
/** time left until ts: "in 12 days", "in 5 h", "soon" */
const left = (ts) => {
  const s = (ts - Date.now()) / 1000;
  if (s <= 3600) return 'soon';
  if (s < 86400) return `in ${Math.floor(s / 3600)} h`;
  const d = Math.round(s / 86400);
  return d === 1 ? 'in 1 day' : `in ${d} days`;
};

function ChangeBadge({ added, removed }) {
  if (added === null || added === undefined) return <span className="text-neutral-500">first</span>;
  return (
    <span className="font-mono">
      <span className="text-emerald-400">+{added}</span> <span className="text-red-400">−{removed}</span>
    </span>
  );
}

// ------------------------------------------------------------------ diff views
function UnifiedDiff({ d }) {
  return (
    <div className="font-mono text-[11px] leading-[1.45]" data-testid="config-diff-unified">
      {d.hunks.map((h, i) => (
        <div key={i} className="mb-2 border border-neutral-800 rounded-lg overflow-hidden">
          <div className="px-2 py-0.5 bg-[#1b1b1e] text-sky-300/80">@@ −{h.aStart},{h.aLen} +{h.bStart},{h.bLen} @@</div>
          {h.lines.map((l, k) => (
            <div key={k} className={`flex ${l.t === '+' ? 'bg-emerald-500/10 text-emerald-200' : l.t === '-' ? 'bg-red-500/10 text-red-200' : 'text-neutral-400'}`}>
              <span className="w-10 shrink-0 text-right pr-1.5 text-neutral-600 select-none">{l.a ?? ''}</span>
              <span className="w-10 shrink-0 text-right pr-1.5 text-neutral-600 select-none">{l.b ?? ''}</span>
              <span className="w-4 shrink-0 select-none">{l.t === ' ' ? '' : l.t === '-' ? '−' : '+'}</span>
              <span className="whitespace-pre-wrap break-all">{l.text}</span>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/** pair the removed and added lines of each block so a changed line sits next to its new form */
function sideRows(h) {
  const rows = [];
  let del = [], add = [];
  const flush = () => {
    const n = Math.max(del.length, add.length);
    for (let i = 0; i < n; i++) rows.push({ left: del[i] || null, right: add[i] || null });
    del = []; add = [];
  };
  for (const l of h.lines) {
    if (l.t === '-') del.push(l);
    else if (l.t === '+') add.push(l);
    else { flush(); rows.push({ left: l, right: l }); }
  }
  flush();
  return rows;
}

function SideDiff({ d }) {
  const cell = (l, side) => {
    if (!l) return <div className="flex-1 min-w-0 bg-neutral-900/60" />;
    const cls = l.t === ' ' ? 'text-neutral-400' : side === 'l' ? 'bg-red-500/10 text-red-200' : 'bg-emerald-500/10 text-emerald-200';
    return (
      <div className={`flex-1 min-w-0 flex ${cls}`}>
        <span className="w-10 shrink-0 text-right pr-1.5 text-neutral-600 select-none">{side === 'l' ? l.a : l.b}</span>
        <span className="whitespace-pre-wrap break-all">{l.text}</span>
      </div>
    );
  };
  return (
    <div className="font-mono text-[11px] leading-[1.45]" data-testid="config-diff-side">
      {d.hunks.map((h, i) => (
        <div key={i} className="mb-2 border border-neutral-800 rounded-lg overflow-hidden">
          <div className="px-2 py-0.5 bg-[#1b1b1e] text-sky-300/80">@@ −{h.aStart},{h.aLen} +{h.bStart},{h.bLen} @@</div>
          {sideRows(h).map((r, k) => (
            <div key={k} className="flex divide-x divide-neutral-800">{cell(r.left, 'l')}{cell(r.right, 'r')}</div>
          ))}
        </div>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ one device
function DeviceConfigs({ target, onToast, onBackup, refreshKey, onDeleted }) {
  const [data, setData] = useState(null);
  const [a, setA] = useState(null); // older
  const [b, setB] = useState(null); // newer
  const [mode, setMode] = useState('diff'); // diff | view
  const [layout, setLayout] = useState('unified');
  const [diff, setDiff] = useState(null);
  const [view, setView] = useState(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    try {
      const d = await api(`/targets/${target.targetId}/snapshots`);
      setData(d);
      const s = d.snapshots;
      setB((cur) => (cur && s.some((x) => x.id === cur) ? cur : s[0]?.id || null));
      setA((cur) => (cur && s.some((x) => x.id === cur) ? cur : s[1]?.id || null));
    } catch (err) {
      onToast?.(err.message, 'error');
    }
  }, [target.targetId, onToast]);
  useEffect(() => { setA(null); setB(null); setDiff(null); setView(null); load(); }, [target.targetId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (refreshKey) load(); }, [refreshKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    let live = true;
    const run = async () => {
      setLoading(true);
      try {
        if (mode === 'diff' && a && b) {
          const d = await api(`/diff?a=${a}&b=${b}`);
          if (live) setDiff(d);
        } else if (mode === 'view' && b) {
          const v = await api(`/snapshots/${b}`);
          if (live) setView(v);
        }
      } catch (err) {
        if (live) onToast?.(err.message, 'error');
      } finally {
        if (live) setLoading(false);
      }
    };
    run();
    return () => { live = false; };
  }, [mode, a, b]); // eslint-disable-line react-hooks/exhaustive-deps

  const download = async (id) => {
    try {
      const resp = await apiFetch(`/configs/snapshots/${id}/download`);
      if (!resp.ok) throw new Error((await resp.json().catch(() => ({}))).error || `HTTP ${resp.status}`);
      const name = (resp.headers.get('content-disposition') || '').match(/filename="([^"]+)"/)?.[1] || 'config.txt';
      const url = URL.createObjectURL(await resp.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      onToast?.(`Downloaded ${name} (full text, recorded in the audit log)`);
    } catch (err) {
      onToast?.(err.message, 'error');
    }
  };

  const removeHistory = async () => {
    if (!window.confirm(`Delete all ${snaps.length} configuration version(s) of ${target.name}? This cannot be undone.`)) return;
    try {
      const r = await api(`/deleted/${target.targetId}`, { method: 'DELETE' });
      onToast?.(`Configuration history of ${r.name} deleted (${r.versions} version(s))`);
      onDeleted?.();
    } catch (err) {
      onToast?.(err.message, 'error');
    }
  };

  const snaps = data?.snapshots || [];
  const pick = (id) => {
    // a click chooses the newer side; shift-click (or a click on an older one with B set) the older side
    const idx = snaps.findIndex((s) => s.id === id);
    const bi = snaps.findIndex((s) => s.id === b);
    if (mode === 'view' || bi < 0 || idx <= bi) { setB(id); if (snaps[idx + 1] && (!a || snaps.findIndex((s) => s.id === a) <= idx)) setA(snaps[idx + 1].id); }
    else setA(id);
  };

  return (
    <div className="flex flex-col min-h-0 h-full" data-testid="config-device">
      <div className="flex items-center gap-2 mb-2">
        <div className="min-w-0 flex-1">
          <div className="text-sm text-white font-medium truncate">{target.name}</div>
          <div className="text-[11px] text-neutral-500 font-mono">{target.mgmtIp}{target.siteName ? ` · ${target.siteName}` : ''}</div>
        </div>
        {target.deleted ? (
          <button type="button" className={`${btn} bg-red-600/80 hover:bg-red-600 text-white`} onClick={removeHistory} data-testid="config-delete-history">
            <Trash2 className="w-3.5 h-3.5" />Delete history
          </button>
        ) : (
          <button type="button" className={btnGrey} disabled={!target.canBackUp || busy(target.jobStatus)} onClick={() => onBackup([target.targetId])} title={target.canBackUp ? 'Back up this device now' : target.reason} data-testid="config-backup-one">
            {busy(target.jobStatus) ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}Back up now
          </button>
        )}
      </div>
      {data?.deleted && (
        <div className="mb-2 px-2.5 py-2 rounded-lg bg-amber-500/10 border border-amber-500/25 text-[11px] text-amber-100 space-y-0.5" data-testid="config-deleted-note">
          <div className="flex items-center gap-1.5"><Archive className="w-3.5 h-3.5 text-amber-300" />Deleted from Device Discovery {timeAgo(data.deletedAt)} ({day(data.deletedAt)}). No more backups.</div>
          {data.purgeAt && <div className="flex items-center gap-1.5" data-testid="config-purge"><Hourglass className="w-3.5 h-3.5 text-amber-300" />All versions are deleted {left(data.purgeAt)} ({day(data.purgeAt)}), {data.keepDays} days after the last backup.</div>}
          <div className="text-amber-200/70">A new target named “{data.name}” continues this history.</div>
        </div>
      )}
      {data && !data.deleted && snaps.length > 0 && (
        <div className="mb-1.5 text-[10px] text-neutral-500">Versions are kept {data.keepDays} days after they were last seen; the newest {data.keepMin} always stay.</div>
      )}
      {target.lastError && <div className="mb-2 text-[11px] text-red-300 flex gap-1.5"><AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" />Last backup failed: {target.lastError}</div>}
      {!data && <Loader2 className="w-4 h-4 animate-spin text-neutral-500" />}
      {data && !snaps.length && <div className="text-xs text-neutral-500 py-6 text-center">No configuration backed up yet.</div>}
      {snaps.length > 0 && (
        <>
          <div className="rounded-lg border border-neutral-800 max-h-44 overflow-y-auto mb-2" data-testid="config-versions">
            <table className="w-full text-[11px]">
              <thead className="text-neutral-500 sticky top-0 bg-[#1e1e22]">
                <tr><th className="text-left px-2 py-1 font-normal w-8">{mode === 'diff' ? 'A/B' : ''}</th><th className="text-left py-1 font-normal">Version</th><th className="text-left py-1 font-normal">Change</th><th className="text-left py-1 font-normal">Size</th><th className="text-left py-1 font-normal">Seen</th><th className="text-left py-1 font-normal">Kept until</th><th /></tr>
              </thead>
              <tbody>
                {snaps.map((s, i) => {
                  const isA = s.id === a, isB = s.id === b;
                  return (
                    <tr key={s.id} onClick={(e) => (e.shiftKey && mode === 'diff' ? setA(s.id) : pick(s.id))} className={`cursor-pointer border-t border-neutral-800/70 ${isB ? 'bg-violet-500/15' : isA && mode === 'diff' ? 'bg-sky-500/10' : 'hover:bg-neutral-800/50'}`} data-testid="config-version">
                      <td className="px-2 py-1 font-mono text-[10px]">{mode === 'diff' ? (isB ? <span className="text-violet-300">B</span> : isA ? <span className="text-sky-300">A</span> : '') : (isB ? <Eye className="w-3 h-3 text-violet-300" /> : '')}</td>
                      <td className="py-1 text-neutral-200 whitespace-nowrap" title={`first seen ${when(s.collectedAt)} · last seen ${when(s.lastSeenAt)}`}>{when(s.collectedAt)}{i === 0 && <span className="ml-1.5 text-[10px] text-emerald-400">latest</span>}</td>
                      <td className="py-1"><ChangeBadge added={s.added} removed={s.removed} /></td>
                      <td className="py-1 text-neutral-400">{size(s.size)} · {s.lines} lines</td>
                      <td className="py-1 text-neutral-500" title={`last seen ${when(s.lastSeenAt)}`}>{s.reads}×</td>
                      <td className="py-1 whitespace-nowrap" data-testid="config-expires">
                        {s.expiresAt === null ? <span className="text-neutral-500" title={`one of the newest ${data.keepMin}: not deleted`}>kept</span>
                          : <span className={s.expiresAt - Date.now() < 7 * 86400000 ? 'text-amber-300' : 'text-neutral-400'} title={when(s.expiresAt)}>{day(s.expiresAt)} · {left(s.expiresAt)}</span>}
                      </td>
                      <td className="py-1 pr-2 text-right">
                        <button type="button" onClick={(e) => { e.stopPropagation(); download(s.id); }} className="p-1 text-neutral-400 hover:text-white" title="Download the full text (secrets included; recorded in the audit log)" data-testid="config-download"><Download className="w-3 h-3" /></button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="flex items-center gap-2 mb-2">
            <div className="flex rounded-lg border border-neutral-700 overflow-hidden">
              <button type="button" onClick={() => setMode('diff')} disabled={snaps.length < 2} className={`px-2.5 py-1 text-[11px] flex items-center gap-1 disabled:opacity-40 ${mode === 'diff' ? 'bg-violet-600 text-white' : 'text-neutral-400 hover:text-white'}`} data-testid="config-mode-diff"><GitCompareArrows className="w-3 h-3" />Compare</button>
              <button type="button" onClick={() => setMode('view')} className={`px-2.5 py-1 text-[11px] flex items-center gap-1 ${mode === 'view' ? 'bg-violet-600 text-white' : 'text-neutral-400 hover:text-white'}`} data-testid="config-mode-view"><Eye className="w-3 h-3" />View</button>
            </div>
            {mode === 'diff' && (
              <div className="flex rounded-lg border border-neutral-700 overflow-hidden">
                <button type="button" onClick={() => setLayout('unified')} className={`px-2 py-1 ${layout === 'unified' ? 'bg-neutral-700 text-white' : 'text-neutral-400'}`} title="One column"><Rows3 className="w-3 h-3" /></button>
                <button type="button" onClick={() => setLayout('side')} className={`px-2 py-1 ${layout === 'side' ? 'bg-neutral-700 text-white' : 'text-neutral-400'}`} title="Side by side" data-testid="config-layout-side"><Columns2 className="w-3 h-3" /></button>
              </div>
            )}
            <span className="flex-1 text-[10px] text-neutral-500">
              {mode === 'diff' ? 'Click a version for B (newer); shift-click for A (older)' : 'Click a version to view it'}
            </span>
            {loading && <Loader2 className="w-3.5 h-3.5 animate-spin text-neutral-500" />}
            <span className="flex items-center gap-1 text-[10px] text-neutral-500" title="Passwords, keys and communities are shown as •••. The download has the full text."><Lock className="w-3 h-3" />secrets hidden</span>
          </div>
          <div className="flex-1 min-h-0 overflow-auto rounded-lg border border-neutral-800 bg-[#19191c] p-2">
            {mode === 'diff' && snaps.length < 2 && <div className="text-xs text-neutral-500 py-4 text-center">Only one version so far: nothing to compare.</div>}
            {mode === 'diff' && diff && a && b && (
              <>
                <div className="text-[11px] text-neutral-400 mb-2" data-testid="config-diff-summary">
                  A {when(diff.from.collectedAt)} → B {when(diff.to.collectedAt)} · <span className="text-emerald-400">+{diff.added}</span> <span className="text-red-400">−{diff.removed}</span>
                  {diff.truncated && <span className="text-amber-300"> · long diff, first 5000 lines shown</span>}
                </div>
                {!diff.hunks.length ? <div className="text-xs text-neutral-500 py-4 text-center">No differences (only hidden secrets or timestamps changed).</div> : layout === 'side' ? <SideDiff d={diff} /> : <UnifiedDiff d={diff} />}
              </>
            )}
            {mode === 'view' && view && (
              <pre className="font-mono text-[11px] leading-[1.45] text-neutral-300 whitespace-pre-wrap break-all" data-testid="config-view">
                {view.text.split('\n').map((line, i) => (
                  <div key={i} className="flex"><span className="w-10 shrink-0 text-right pr-2 text-neutral-600 select-none">{i + 1}</span><span>{line}</span></div>
                ))}
              </pre>
            )}
          </div>
        </>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ the tab
export default function ConfigsTab({ activeSite, status, onToast, focusTargetId }) {
  const [scope, setScope] = useState(activeSite && activeSite.kind !== 'custom' ? 'site' : 'all');
  const [targets, setTargets] = useState(null);
  const [deleted, setDeleted] = useState([]);
  const [showDeleted, setShowDeleted] = useState(true);
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(focusTargetId || null);
  const [checked, setChecked] = useState(new Set());
  const [refreshKey, setRefreshKey] = useState(0);

  const load = useCallback(async () => {
    try {
      const d = await api(`/targets${scope === 'site' && activeSite ? `?siteId=${encodeURIComponent(activeSite.id)}` : ''}`);
      setDeleted(d.deleted || []);
      setTargets((prev) => {
        // a backup just finished for the open device: reload its versions
        const before = new Map((prev || []).map((t) => [t.targetId, t]));
        if (d.targets.some((t) => t.targetId === sel && busy(before.get(t.targetId)?.jobStatus) && !busy(t.jobStatus))) setRefreshKey((k) => k + 1);
        return d.targets;
      });
    } catch (err) {
      onToast?.(err.message, 'error');
    }
  }, [scope, activeSite, onToast, sel]);
  useEffect(() => { load(); }, [scope, activeSite?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (focusTargetId) { setSel(focusTargetId); setScope('all'); } }, [focusTargetId]);
  const anyBusy = (targets || []).some((t) => busy(t.jobStatus));
  useEffect(() => {
    if (!anyBusy) return undefined;
    const id = setInterval(load, 2000);
    return () => clearInterval(id);
  }, [anyBusy, load]);

  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return (targets || []).filter((t) => !s || t.name.toLowerCase().includes(s) || t.mgmtIp.includes(s));
  }, [targets, q]);
  const shownDeleted = useMemo(() => {
    const s = q.trim().toLowerCase();
    return deleted.filter((t) => !s || t.name.toLowerCase().includes(s) || (t.mgmtIp || '').includes(s));
  }, [deleted, q]);
  const selected = (targets || []).find((t) => t.targetId === sel) || deleted.find((t) => t.targetId === sel) || null;

  const backup = async (body, label) => {
    try {
      const r = await api('/backup', { method: 'POST', body });
      const skip = r.skipped?.length ? ` · ${r.skipped.length} skipped (${r.skipped.slice(0, 2).map((x) => `${x.name}: ${x.reason}`).join('; ')}${r.skipped.length > 2 ? '…' : ''})` : '';
      onToast?.(`${r.queued} backup(s) queued${label ? ` for ${label}` : ''}${skip}`);
      setChecked(new Set());
      load();
    } catch (err) {
      onToast?.(err.message, 'error');
    }
  };

  const toggle = (id) => setChecked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const canSite = scope === 'site' && activeSite && activeSite.kind !== 'custom';

  return (
    <div className="text-xs" data-testid="configs-tab">
      {status && status.configSupported === false && (
        <div className="mb-3 px-3 py-2 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-200 flex gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />No collector 0.6.0 or newer is online: configuration backups wait until it is (update and restart topoforge-collector).
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <div className="flex rounded-lg border border-neutral-700 overflow-hidden">
          <button type="button" disabled={!activeSite || activeSite.kind === 'custom'} onClick={() => setScope('site')} className={`px-2.5 py-1.5 disabled:opacity-40 ${scope === 'site' ? 'bg-violet-600 text-white' : 'text-neutral-400 hover:text-white'}`}>{activeSite && activeSite.kind !== 'custom' ? activeSite.name : 'This site'}</button>
          <button type="button" onClick={() => setScope('all')} className={`px-2.5 py-1.5 ${scope === 'all' ? 'bg-violet-600 text-white' : 'text-neutral-400 hover:text-white'}`}>All sites</button>
        </div>
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-neutral-500 absolute left-2 top-1/2 -translate-y-1/2" />
          <input className={`${inputCls} pl-7 w-52`} placeholder="Device or IP" value={q} onChange={(e) => setQ(e.target.value)} data-testid="configs-search" />
        </div>
        <div className="flex-1" />
        {checked.size > 0 && <button type="button" className={btnViolet} onClick={() => backup({ targetIds: [...checked] }, `${checked.size} device(s)`)} data-testid="configs-backup-selected"><Play className="w-3.5 h-3.5" />Back up {checked.size} selected</button>}
        {canSite && <button type="button" className={btnGrey} onClick={() => backup({ siteId: activeSite.id }, activeSite.name)} data-testid="configs-backup-site"><Play className="w-3.5 h-3.5" />Back up {activeSite.name}</button>}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] gap-4 min-h-[420px]">
        <div className="rounded-xl border border-neutral-800 overflow-hidden self-start">
          {!targets && <div className="p-4"><Loader2 className="w-4 h-4 animate-spin text-neutral-500" /></div>}
          {targets && !shown.length && <div className="p-6 text-center text-neutral-500">{targets.length ? 'No device matches.' : 'No targets here yet (Targets tab).'}</div>}
          {shown.length > 0 && (
            <div className="max-h-[60vh] overflow-y-auto">
              <table className="w-full" data-testid="configs-devices">
                <thead className="text-neutral-500 sticky top-0 bg-[#1e1e22]">
                  <tr>
                    <th className="w-7 px-2 py-1.5"><input type="checkbox" checked={shown.filter((t) => t.canBackUp).every((t) => checked.has(t.targetId)) && shown.some((t) => t.canBackUp)} onChange={(e) => setChecked(e.target.checked ? new Set(shown.filter((t) => t.canBackUp).map((t) => t.targetId)) : new Set())} /></th>
                    <th className="text-left py-1.5 font-normal">Device</th>
                    <th className="text-left py-1.5 font-normal">Versions</th>
                    <th className="text-left py-1.5 font-normal">Last change</th>
                    <th className="text-left py-1.5 pr-2 font-normal">Last backup</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((t) => (
                    <tr key={t.targetId} onClick={() => setSel(t.targetId)} className={`cursor-pointer border-t border-neutral-800/70 ${sel === t.targetId ? 'bg-violet-500/15' : 'hover:bg-neutral-800/40'}`} data-testid="configs-device">
                      <td className="px-2 py-1.5" onClick={(e) => e.stopPropagation()}><input type="checkbox" disabled={!t.canBackUp} checked={checked.has(t.targetId)} onChange={() => toggle(t.targetId)} title={t.reason || ''} /></td>
                      <td className="py-1.5 min-w-0">
                        <div className="text-neutral-100 truncate max-w-[180px]">{t.name}</div>
                        <div className="text-[10px] text-neutral-500 font-mono">{t.mgmtIp}</div>
                      </td>
                      <td className="py-1.5 text-neutral-300">{t.versions || (t.canBackUp ? '0' : <span className="text-neutral-600" title={t.reason}>n/a</span>)}</td>
                      <td className="py-1.5 text-neutral-300" title={when(t.lastChangedAt)}>{t.lastChangedAt ? timeAgo(t.lastChangedAt) : '-'}</td>
                      <td className="py-1.5 pr-2 whitespace-nowrap">
                        {busy(t.jobStatus) ? <span className="flex items-center gap-1 text-violet-300"><Loader2 className="w-3 h-3 animate-spin" />{t.jobStatus}</span>
                          : t.lastError ? <span className="flex items-center gap-1 text-red-300" title={t.lastError}><AlertTriangle className="w-3 h-3" />failed</span>
                          : t.lastOkAt ? <span className="flex items-center gap-1 text-neutral-300" title={when(t.lastOkAt)}><CheckCircle2 className="w-3 h-3 text-emerald-400" />{timeAgo(t.lastOkAt)}</span>
                          : <span className="text-neutral-600">{t.canBackUp ? 'never' : t.reason.split(' (')[0]}</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {shownDeleted.length > 0 && (
            <div className="border-t border-neutral-800" data-testid="configs-deleted">
              <button type="button" onClick={() => setShowDeleted((v) => !v)} className="w-full flex items-center gap-1.5 px-2 py-1.5 bg-[#1e1e22] text-neutral-400 hover:text-neutral-200">
                {showDeleted ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}<Archive className="w-3.5 h-3.5" />Deleted devices ({shownDeleted.length})
              </button>
              {showDeleted && (
                <table className="w-full">
                  <tbody>
                    {shownDeleted.map((t) => (
                      <tr key={t.targetId} onClick={() => setSel(t.targetId)} className={`cursor-pointer border-t border-neutral-800/70 ${sel === t.targetId ? 'bg-violet-500/15' : 'hover:bg-neutral-800/40'}`} data-testid="configs-deleted-device">
                        <td className="w-7 px-2 py-1.5"><Archive className="w-3 h-3 text-neutral-600" /></td>
                        <td className="py-1.5">
                          <div className="text-neutral-300 truncate max-w-[180px]">{t.name}</div>
                          <div className="text-[10px] text-neutral-500 font-mono">{t.mgmtIp}</div>
                        </td>
                        <td className="py-1.5 text-neutral-400">{t.versions}</td>
                        <td className="py-1.5 text-neutral-500" title={when(t.deletedAt)}>deleted {timeAgo(t.deletedAt)}</td>
                        <td className="py-1.5 pr-2 whitespace-nowrap" title={`all versions deleted on ${when(t.purgeAt)}`} data-testid="configs-deleted-purge">
                          <span className={`flex items-center gap-1 ${t.purgeAt - Date.now() < 7 * 86400000 ? 'text-amber-300' : 'text-neutral-400'}`}><Hourglass className="w-3 h-3" />gone {left(t.purgeAt)}</span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}
        </div>
        <div className="rounded-xl border border-neutral-800 bg-[#1e1e22] p-3 min-h-[420px] max-h-[70vh] flex flex-col">
          {selected ? (
            <DeviceConfigs target={selected} onToast={onToast} refreshKey={refreshKey} onBackup={(ids) => backup({ targetIds: ids }, selected.name)} onDeleted={() => { setSel(null); load(); }} />
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center text-neutral-500 gap-2">
              <FileCode2 className="w-8 h-8 text-neutral-700" />
              Choose a device to see its configuration versions.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
