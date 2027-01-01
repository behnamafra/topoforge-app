import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Search, X, Plus, Loader2, Cable, CheckSquare, Square, ArrowRight, Layers, AlertTriangle } from 'lucide-react';
import { apiFetch } from '../../../api/client';

/**
 * 9.4.0: custom sites.
 *   AddFromNetboxModal  search devices of every NetBox site and put them on the canvas
 *   ConnectionsModal    the cabled interfaces of one device (from NetBox); pick which links to draw
 * Nothing here writes to NetBox.
 */

const shell = 'fixed inset-0 bg-black/55 backdrop-blur-sm flex items-center justify-center z-[110] p-4';
const card = 'bg-neutral-900 border border-neutral-800 rounded-2xl shadow-2xl w-full flex flex-col max-h-[86vh]';
const btn = 'px-3 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed';

function Header({ title, subtitle, onClose }) {
  return (
    <div className="px-5 pt-4 pb-3 border-b border-neutral-800 flex items-start gap-3">
      <div className="flex-1 min-w-0">
        <h3 className="text-sm font-semibold text-white">{title}</h3>
        {subtitle && <p className="text-[11px] text-neutral-400 mt-0.5">{subtitle}</p>}
      </div>
      <button type="button" onClick={onClose} className="p-1 rounded-md text-neutral-500 hover:text-white hover:bg-neutral-800" title="Close (Esc)">
        <X className="w-4 h-4" />
      </button>
    </div>
  );
}

const useEsc = (open, onClose) => {
  useEffect(() => {
    if (!open) return undefined;
    const h = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [open, onClose]);
};

export function AddFromNetboxModal({ open, site, onClose, onAdd, showToast }) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState([]);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [picked, setPicked] = useState(() => new Map());
  const [busy, setBusy] = useState(false);
  const [openConnections, setOpenConnections] = useState(true);
  const seq = useRef(0);
  useEsc(open, onClose);

  useEffect(() => {
    if (!open) return;
    setQ(''); setResults([]); setPicked(new Map()); setError(''); setMore(false);
  }, [open, site?.id]);

  useEffect(() => {
    if (!open || !site) return undefined;
    const text = q.trim();
    if (text.length < 2) { setResults([]); setError(''); return undefined; }
    const my = ++seq.current;
    const tm = setTimeout(async () => {
      setLoading(true);
      try {
        const r = await apiFetch(`/sites/${site.id}/custom/search?q=${encodeURIComponent(text)}`);
        const d = await r.json().catch(() => ({}));
        if (my !== seq.current) return;
        if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        setResults(d.devices || []); setMore(Boolean(d.more)); setError('');
      } catch (err) {
        if (my === seq.current) { setResults([]); setError(err.message); }
      } finally {
        if (my === seq.current) setLoading(false);
      }
    }, 300);
    return () => clearTimeout(tm);
  }, [q, open, site]);

  if (!open || !site) return null;
  const toggle = (d) => setPicked((prev) => {
    const next = new Map(prev);
    if (next.has(d.id)) next.delete(d.id); else next.set(d.id, d);
    return next;
  });
  const submit = async () => {
    if (!picked.size) return;
    setBusy(true);
    try {
      const data = await onAdd([...picked.keys()], { openConnections: openConnections && picked.size === 1 });
      const n = data?.added?.length || 0;
      const sk = data?.skipped || [];
      showToast?.(`${n} device(s) added${sk.length ? ` · skipped: ${sk.map((s) => `${s.name || s.id} (${s.reason})`).join(', ')}` : ''}`);
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={shell} onPointerDown={(e) => e.stopPropagation()} data-testid="custom-add-modal">
      <div className={`${card} max-w-2xl`}>
        <Header title="Add devices from NetBox" subtitle={`Search every NetBox site. Devices are added to "${site.name}" only; NetBox is not changed.`} onClose={onClose} />
        <div className="px-5 py-3 border-b border-neutral-800">
          <div className="relative">
            <Search className="w-4 h-4 text-neutral-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Name, IP, serial… (at least 2 characters)"
              className="w-full pl-9 pr-9 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-sm text-white placeholder-neutral-500 focus:outline-none focus:border-blue-500"
              data-testid="custom-search"
            />
            {loading && <Loader2 className="w-4 h-4 text-neutral-400 animate-spin absolute right-3 top-1/2 -translate-y-1/2" />}
          </div>
        </div>
        <div className="flex-1 overflow-y-auto px-2 py-2 min-h-[220px]">
          {error && <div className="mx-3 my-2 text-xs text-red-300 bg-red-950/40 border border-red-800/50 rounded-lg px-3 py-2">{error}</div>}
          {!error && q.trim().length >= 2 && !loading && results.length === 0 && <div className="text-xs text-neutral-500 text-center py-10">No device found</div>}
          {q.trim().length < 2 && <div className="text-xs text-neutral-500 text-center py-10">Type to search devices in all NetBox sites</div>}
          {results.map((d) => {
            const on = picked.has(d.id);
            const already = Boolean(d.nodeId);
            return (
              <button
                key={d.id}
                type="button"
                disabled={already}
                onClick={() => toggle(d)}
                className={`w-full text-left px-3 py-2 rounded-lg flex items-center gap-3 transition-colors ${already ? 'opacity-50 cursor-default' : on ? 'bg-blue-600/15' : 'hover:bg-neutral-800'}`}
                data-testid="custom-result"
              >
                {already ? <CheckSquare className="w-4 h-4 text-neutral-500 shrink-0" /> : on ? <CheckSquare className="w-4 h-4 text-blue-400 shrink-0" /> : <Square className="w-4 h-4 text-neutral-500 shrink-0" />}
                <div className="flex-1 min-w-0">
                  <div className="text-sm text-white truncate">{d.name}</div>
                  <div className="text-[11px] text-neutral-400 truncate">{[d.role, d.model, d.ip].filter(Boolean).join(' · ')}</div>
                </div>
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-cyan-500/10 text-cyan-300 border border-cyan-500/30 shrink-0">{d.site || '—'}</span>
                {already && <span className="text-[10px] text-neutral-500 shrink-0">on canvas</span>}
              </button>
            );
          })}
          {more && <div className="text-[11px] text-neutral-500 text-center py-2">More devices match: type more to narrow the list</div>}
        </div>
        <div className="px-5 py-3 border-t border-neutral-800 flex items-center gap-3">
          <label className={`flex items-center gap-2 text-[11px] ${picked.size === 1 ? 'text-neutral-300' : 'text-neutral-600'}`} title="After adding one device, show its connections">
            <input type="checkbox" checked={openConnections} onChange={(e) => setOpenConnections(e.target.checked)} disabled={picked.size !== 1} />
            Show its connections next
          </label>
          <div className="flex-1" />
          <button type="button" onClick={onClose} className={`${btn} text-neutral-400 hover:text-white`}>Cancel</button>
          <button type="button" disabled={!picked.size || busy} onClick={submit} className={`${btn} bg-blue-600 hover:bg-blue-700 text-white flex items-center gap-1.5`} data-testid="custom-add-submit">
            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
            Add {picked.size || ''} device{picked.size === 1 ? '' : 's'}
          </button>
        </div>
      </div>
    </div>
  );
}

export function ConnectionsModal({ open, site, node, onClose, onAdd, showToast }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [picked, setPicked] = useState(() => new Set());
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState('');
  useEsc(open, onClose);

  const load = async () => {
    if (!site || !node) return;
    setLoading(true); setError('');
    try {
      const r = await apiFetch(`/sites/${site.id}/custom/nodes/${node.id}/connections`);
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      setData(d);
    } catch (err) {
      setError(err.message); setData(null);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    if (!open) return;
    setPicked(new Set()); setFilter(''); setData(null);
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, site?.id, node?.id]);

  const rows = useMemo(() => {
    const all = data?.rows || [];
    const f = filter.trim().toLowerCase();
    if (!f) return all;
    return all.filter((r) => [r.peer.name, r.peer.site, r.label, ...r.localPorts, ...r.peerPorts].join(' ').toLowerCase().includes(f));
  }, [data, filter]);
  const addable = rows.filter((r) => !r.onCanvas);

  if (!open || !site || !node) return null;
  const toggle = (k) => setPicked((prev) => { const n = new Set(prev); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const allOn = addable.length > 0 && addable.every((r) => picked.has(r.key));
  const toggleAll = () => setPicked((prev) => {
    const n = new Set(prev);
    if (allOn) addable.forEach((r) => n.delete(r.key)); else addable.forEach((r) => n.add(r.key));
    return n;
  });
  const submit = async () => {
    setBusy(true);
    try {
      const res = await onAdd([...picked]);
      const sk = res?.skipped || [];
      showToast?.(`${res?.links?.length || 0} link(s) and ${res?.nodes?.length || 0} device(s) added${sk.length ? ` · ${sk.length} skipped` : ''}`);
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  const total = data?.rows?.length || 0;
  const onCanvas = (data?.rows || []).filter((r) => r.onCanvas).length;

  return (
    <div className={shell} onPointerDown={(e) => e.stopPropagation()} data-testid="custom-connections-modal">
      <div className={`${card} max-w-3xl`}>
        <Header
          title={`Connections of ${node.name}`}
          subtitle={`From NetBox cables${data?.node?.site ? ` · NetBox site ${data.node.site}` : ''}. Choose which to draw; the device at the other end is added if needed. NetBox is not changed.`}
          onClose={onClose}
        />
        <div className="px-5 py-2.5 border-b border-neutral-800 flex items-center gap-3">
          <button type="button" onClick={toggleAll} disabled={!addable.length} className="flex items-center gap-1.5 text-[11px] text-neutral-300 hover:text-white disabled:opacity-40" data-testid="conn-select-all">
            {allOn ? <CheckSquare className="w-4 h-4 text-blue-400" /> : <Square className="w-4 h-4 text-neutral-500" />}
            Select all not on the canvas
          </button>
          <div className="flex-1" />
          <span className="text-[11px] text-neutral-500">{total} connection{total === 1 ? '' : 's'} · {onCanvas} on canvas</span>
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-neutral-500 absolute left-2 top-1/2 -translate-y-1/2" />
            <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter" className="w-36 pl-7 pr-2 py-1 bg-neutral-800 border border-neutral-700 rounded-md text-xs text-white placeholder-neutral-500 focus:outline-none focus:border-blue-500" />
          </div>
        </div>
        <div className="flex-1 overflow-y-auto px-2 py-2 min-h-[200px]">
          {loading && <div className="flex items-center justify-center gap-2 text-xs text-neutral-400 py-12"><Loader2 className="w-4 h-4 animate-spin" /> Reading NetBox…</div>}
          {error && <div className="mx-3 my-2 text-xs text-red-300 bg-red-950/40 border border-red-800/50 rounded-lg px-3 py-2">{error}</div>}
          {!loading && !error && total === 0 && <div className="text-xs text-neutral-500 text-center py-12">This device has no cabled interfaces in NetBox</div>}
          {rows.map((r) => {
            const on = picked.has(r.key);
            return (
              <button
                key={r.key}
                type="button"
                disabled={r.onCanvas}
                onClick={() => toggle(r.key)}
                className={`w-full text-left px-3 py-2 rounded-lg flex items-center gap-3 transition-colors ${r.onCanvas ? 'opacity-55 cursor-default' : on ? 'bg-blue-600/15' : 'hover:bg-neutral-800'}`}
                data-testid="conn-row"
              >
                {r.onCanvas ? <CheckSquare className="w-4 h-4 text-emerald-500/70 shrink-0" /> : on ? <CheckSquare className="w-4 h-4 text-blue-400 shrink-0" /> : <Square className="w-4 h-4 text-neutral-500 shrink-0" />}
                <div className="w-[34%] min-w-0">
                  <div className="text-xs font-mono text-neutral-200 truncate" title={r.localPorts.join(', ')}>
                    {r.type === 'port-channel' ? <span className="inline-flex items-center gap-1"><Layers className="w-3 h-3 text-violet-300" />{r.label}</span> : r.localPorts[0]}
                  </div>
                  {r.type === 'port-channel' && <div className="text-[10px] text-neutral-500 font-mono truncate">{r.localPorts.join(', ')}</div>}
                </div>
                <ArrowRight className="w-3.5 h-3.5 text-neutral-600 shrink-0" />
                <div className="flex-1 min-w-0">
                  <div className="text-xs text-white truncate">
                    {r.peer.name} <span className="font-mono text-neutral-400">{r.peerPorts.join(', ')}</span>
                  </div>
                  <div className="text-[10px] text-neutral-500 truncate">
                    {[r.peer.site && `NetBox site ${r.peer.site}`, r.peer.role, r.capacity, r.via && `via ${r.via}`].filter(Boolean).join(' · ')}
                  </div>
                </div>
                <span className={`text-[10px] px-2 py-0.5 rounded-full border shrink-0 ${r.onCanvas ? 'text-emerald-300 border-emerald-500/30 bg-emerald-500/10' : r.peer.nodeId ? 'text-sky-300 border-sky-500/30 bg-sky-500/10' : 'text-neutral-400 border-neutral-700'}`}>
                  {r.onCanvas ? 'on canvas' : r.peer.nodeId ? 'device on canvas' : 'adds device'}
                </span>
              </button>
            );
          })}
          {(data?.other || []).length > 0 && (
            <div className="mt-2 mx-3 border-t border-neutral-800 pt-2">
              <div className="text-[10px] uppercase tracking-wider text-neutral-500 mb-1 flex items-center gap-1"><AlertTriangle className="w-3 h-3" /> Cabled, but not to a device interface</div>
              {data.other.map((o) => (
                <div key={`${o.port}-${o.cableId}`} className="text-[11px] text-neutral-400 py-0.5"><span className="font-mono text-neutral-300">{o.port}</span> — {o.what}</div>
              ))}
            </div>
          )}
        </div>
        <div className="px-5 py-3 border-t border-neutral-800 flex items-center gap-3">
          <Cable className="w-4 h-4 text-neutral-500" />
          <span className="text-[11px] text-neutral-500">Links drawn from NetBox are solid; links you draw by hand are dashed.</span>
          <div className="flex-1" />
          <button type="button" onClick={onClose} className={`${btn} text-neutral-400 hover:text-white`}>Close</button>
          <button type="button" disabled={!picked.size || busy} onClick={submit} className={`${btn} bg-blue-600 hover:bg-blue-700 text-white flex items-center gap-1.5`} data-testid="conn-add-submit">
            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
            Add {picked.size || ''} to canvas
          </button>
        </div>
      </div>
    </div>
  );
}
