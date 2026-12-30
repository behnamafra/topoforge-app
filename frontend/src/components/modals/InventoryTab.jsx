import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Play,
  Loader2,
  Square,
  RefreshCw,
  FileDown,
  ChevronRight,
  ChevronDown,
  ExternalLink,
  AlertTriangle,
  Info,
  Search,
  GitPullRequestArrow,
  RotateCw
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { pokeActivity } from '../layout/ActivityBar';

// Phase 1: read-only inventory runs and the drift report. Nothing here writes to NetBox.
const STATUS = {
  pending: { label: 'Pending', cls: 'bg-neutral-700/40 border-neutral-600 text-neutral-300', hint: 'Job not finished yet' },
  unreachable: { label: 'Unreachable', cls: 'bg-red-500/15 border-red-500/40 text-red-300', hint: 'Every transport failed' },
  netbox_error: { label: 'NetBox error', cls: 'bg-red-500/15 border-red-500/40 text-red-300', hint: 'NetBox could not be read' },
  unlinked: { label: 'Not linked', cls: 'bg-sky-500/15 border-sky-500/40 text-sky-300', hint: 'Target has no NetBox device' },
  conflict: { label: 'Serial conflict', cls: 'bg-fuchsia-500/15 border-fuchsia-500/40 text-fuchsia-300', hint: 'A serial belongs to another NetBox device' },
  drift: { label: 'Drift', cls: 'bg-amber-500/15 border-amber-500/40 text-amber-300', hint: 'A NetBox field differs from the device' },
  missing: { label: 'Missing members', cls: 'bg-orange-500/15 border-orange-500/40 text-orange-300', hint: 'Stack / HA / FEX members not in NetBox' },
  match: { label: 'Match', cls: 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300', hint: 'Everything compared is equal' }
};
const ORDER = Object.keys(STATUS);
const SEVERITY_CLS = {
  conflict: 'text-fuchsia-300',
  drift: 'text-amber-300',
  missing: 'text-orange-300',
  info: 'text-neutral-400'
};

const inputCls =
  'px-2.5 py-1.5 rounded-lg bg-[#1b1b1e] border border-neutral-700 text-xs text-neutral-100 focus:outline-none focus:border-violet-500';
const btnCls = 'flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-50';

async function api(path, options = {}) {
  const resp = await apiFetch(`/discovery${path}`, { ...options, body: options.body ? JSON.stringify(options.body) : undefined });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

const fmtTime = (ts) => (ts ? new Date(ts).toLocaleString() : '–');
const runLabel = (r) => `${fmtTime(r.createdAt)} · ${r.scopeLabel || r.scope} · ${r.status}`;

function StatusBadge({ status }) {
  const s = STATUS[status] || STATUS.pending;
  return (
    <span title={s.hint} className={`inline-block px-1.5 py-0.5 rounded border text-[10px] font-medium whitespace-nowrap ${s.cls}`}>
      {s.label}
    </span>
  );
}

function Cell({ device, netbox, differs }) {
  return (
    <div className="leading-tight">
      <div className={`font-mono ${differs ? 'text-amber-200' : 'text-neutral-200'}`}>{device || <span className="text-neutral-600">–</span>}</div>
      {netbox !== undefined && <div className="font-mono text-[10px] text-neutral-500">NB: {netbox || '–'}</div>}
    </div>
  );
}

const fmtVal = (v) => (v === null || v === undefined || v === '' ? '–' : Array.isArray(v) ? (v.length ? v.join(',') : '–') : String(v));

function InterfaceDiff({ ifc }) {
  const [all, setAll] = useState(false);
  const items = ifc.items || [];
  const shown = all ? items : items.slice(0, 40);
  const label = { create: 'create', update: 'update', ip_create: 'new IP', ip_assign: 'assign IP', ip_move: 'move IP', ip_update: 'IP prefix' };
  return (
    <div>
      <div className="text-neutral-500 mb-1">
        Interfaces: {ifc.seen} on device · {ifc.matched} match · <span className="text-amber-300">{ifc.create} to create</span> ·{' '}
        <span className="text-amber-300">{ifc.update} to update</span> · <span className="text-amber-300">{ifc.ips} IP change(s)</span>
        {ifc.notSeen ? ` · ${ifc.notSeen} in NetBox only (kept)` : ''}
      </div>
      {items.length > 0 && (
        <table className="w-full">
          <thead>
            <tr className="text-neutral-500 text-left">
              <th className="font-normal pb-1 w-20">Change</th>
              <th className="font-normal pb-1">Interface</th>
              <th className="font-normal pb-1">NetBox device</th>
              <th className="font-normal pb-1">Device → NetBox</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((it, k) => (
              <tr key={k} className="align-top border-t border-neutral-800">
                <td className="py-1 pr-2 text-amber-300">{label[it.kind] || it.kind}</td>
                <td className="py-1 pr-2 font-mono text-neutral-200">{it.name}</td>
                <td className="py-1 pr-2 text-neutral-400">{it.deviceName}</td>
                <td className="py-1 font-mono text-neutral-300">
                  {it.kind === 'update' &&
                    it.fields.map((f) => (
                      <div key={f.field}>
                        {f.field}: {fmtVal(f.device)} <span className="text-neutral-500">(NetBox {fmtVal(f.netbox)})</span>
                      </div>
                    ))}
                  {it.kind === 'create' && `${it.proposed.type}${it.proposed.description ? ` · ${it.proposed.description}` : ''}${it.proposed.lag ? ` · in ${it.proposed.lag}` : ''}${it.proposed.mode ? ` · ${it.proposed.mode}` : ''}`}
                  {it.kind.startsWith('ip_') && `${it.address}${it.current ? ` (NetBox ${it.current})` : ''}`}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {items.length > 40 && (
        <button type="button" className="mt-1 text-[10px] text-violet-300 hover:text-violet-200" onClick={() => setAll(!all)}>
          {all ? 'Show first 40' : `Show all ${items.length}`}
        </button>
      )}
      {(ifc.skipped || []).length > 0 && (
        <div className="mt-1 text-neutral-500">
          Not compared: {ifc.skipped.slice(0, 5).map((x) => `${x.name} (${x.reason})`).join('; ')}
          {ifc.skipped.length > 5 ? ` … +${ifc.skipped.length - 5}` : ''}
        </div>
      )}
    </div>
  );
}

function NeighborDiff({ nbr }) {
  const [all, setAll] = useState(false);
  const items = nbr.items || [];
  const shown = all ? items : items.slice(0, 40);
  const label = { create: 'new cable', replace: 'replace', conflict: 'conflict' };
  const cls = { create: 'text-amber-300', replace: 'text-orange-300', conflict: 'text-red-300' };
  const end = (e) => `${e.deviceName}:${e.ifaceName}`;
  return (
    <div>
      <div className="text-neutral-500 mb-1">
        Neighbours (LLDP/CDP): {nbr.seen} seen · {nbr.matched} cable(s) match · <span className="text-amber-300">{nbr.create} to create</span> ·{' '}
        <span className="text-orange-300">{nbr.replace} to replace</span>
        {nbr.conflict ? <span className="text-red-300"> · {nbr.conflict} conflict(s)</span> : ''}
        {nbr.unknown ? ` · ${nbr.unknown} not in NetBox` : ''}
      </div>
      {items.length > 0 && (
        <table className="w-full">
          <thead>
            <tr className="text-neutral-500 text-left">
              <th className="font-normal pb-1 w-20">Change</th>
              <th className="font-normal pb-1">This side</th>
              <th className="font-normal pb-1">Neighbour</th>
              <th className="font-normal pb-1">NetBox now</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((it) => (
              <tr key={it.key} className="align-top border-t border-neutral-800">
                <td className={`py-1 pr-2 ${cls[it.kind]}`}>{label[it.kind] || it.kind}</td>
                <td className="py-1 pr-2 font-mono text-neutral-200">{end(it.a)}</td>
                <td className="py-1 pr-2 font-mono text-neutral-200">
                  {end(it.b)} <span className="text-neutral-500">({String(it.protocol).toUpperCase()})</span>
                </td>
                <td className="py-1 font-mono text-neutral-400">
                  {it.oldCables.length ? it.oldCables.map((c) => <div key={c.id}>#{c.id}: {c.from} → {c.to}{c.direct ? '' : ` (via ${c.via})`}</div>) : 'no cable'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {items.length > 40 && (
        <button type="button" className="mt-1 text-[10px] text-violet-300 hover:text-violet-200" onClick={() => setAll(!all)}>
          {all ? 'Show first 40' : `Show all ${items.length}`}
        </button>
      )}
      {(nbr.unresolved || []).length > 0 && (
        <div className="mt-1 text-neutral-500">
          Not matched: {nbr.unresolved.slice(0, 6).map((u) => `${u.local} → ${u.remote}${u.remoteIf ? `:${u.remoteIf}` : ''} (${u.reason})`).join('; ')}
          {nbr.unresolved.length > 6 ? ` … +${nbr.unresolved.length - 6}` : ''}
        </div>
      )}
    </div>
  );
}

function RowDetails({ row }) {
  const d = row.device || {};
  const nb = row.netbox;
  return (
    <div className="px-3 pb-3 pt-1 space-y-2.5 text-[11px]">
      {row.error && <div className="text-red-300 bg-red-500/10 border border-red-500/30 rounded-lg px-2.5 py-1.5">{row.error}</div>}
      {row.issues.length > 0 && (
        <table className="w-full">
          <thead>
            <tr className="text-neutral-500 text-left">
              <th className="font-normal pb-1 w-24">Field</th>
              <th className="font-normal pb-1">Device</th>
              <th className="font-normal pb-1">NetBox</th>
              <th className="font-normal pb-1">What it means</th>
            </tr>
          </thead>
          <tbody>
            {row.issues.map((i, k) => (
              <tr key={k} className="align-top border-t border-neutral-800">
                <td className={`py-1 pr-2 ${SEVERITY_CLS[i.severity] || ''}`}>
                  {i.severity === 'info' ? <Info className="inline w-3 h-3 mr-1" /> : <AlertTriangle className="inline w-3 h-3 mr-1" />}
                  {i.field}
                </td>
                <td className="py-1 pr-2 font-mono text-neutral-200">{i.device ?? '–'}</td>
                <td className="py-1 pr-2 font-mono text-neutral-400">{i.netbox === '' ? '(empty)' : i.netbox ?? '–'}</td>
                <td className="py-1 text-neutral-300">{i.message}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {(d.members || []).length > 0 && (
        <div>
          <div className="text-neutral-500 mb-1">Members seen on the device</div>
          <div className="flex flex-wrap gap-1.5">
            {d.members.map((m) => (
              <span key={m.serial} className="px-1.5 py-0.5 rounded bg-neutral-800 border border-neutral-700 font-mono text-[10px] text-neutral-300">
                {m.role === 'fex' ? `FEX ${m.position}` : `#${m.position ?? '?'}`}
                {m.role && m.role !== 'fex' ? ` ${m.role}` : ''} · {m.serial}
                {m.model ? ` · ${m.model}` : ''}
              </span>
            ))}
          </div>
        </div>
      )}
      {nb?.virtualChassis && (
        <div className="text-neutral-500">
          NetBox virtual chassis <span className="text-neutral-300">{nb.virtualChassis.name}</span>:{' '}
          {nb.virtualChassis.members.map((m) => `${m.name} (${m.serial || 'no serial'})`).join(', ')}
        </div>
      )}
      {row.interfaces && <InterfaceDiff ifc={row.interfaces} />}
      {row.neighbors && <NeighborDiff nbr={row.neighbors} />}
      {(row.warnings || []).map((w) => (
        <div key={w} className="text-amber-300/90">⚠ {w}</div>
      ))}
      <div className="text-neutral-500">
        {row.driver && <span className="mr-3">via {row.driver}</span>}
        {row.collectedAt && <span className="mr-3">collected {fmtTime(Date.parse(row.collectedAt))}</span>}
        {d.uptime_sec ? <span className="mr-3">uptime {Math.round(d.uptime_sec / 86400)} days</span> : null}
        {nb?.site && <span>site {nb.site}</span>}
      </div>
    </div>
  );
}

export default function InventoryTab({ activeSite, targets, status, onToast, onChangesetCreated }) {
  const [runs, setRuns] = useState([]);
  const [runId, setRunId] = useState('');
  const [run, setRun] = useState(null);
  const [report, setReport] = useState(null);
  const [scope, setScope] = useState(activeSite ? 'site' : 'all');
  const [targetId, setTargetId] = useState('');
  const [busy, setBusy] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [compareNote, setCompareNote] = useState(null);
  const [filter, setFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState({});
  const timer = useRef(null);

  const loadRuns = useCallback(async (selectNewest = false) => {
    try {
      const list = await api('/runs');
      setRuns(list);
      if (list.length && (selectNewest || !runId)) setRunId(list[0].id);
    } catch (err) {
      onToast?.(err.message, 'error');
    }
  }, [onToast, runId]);

  useEffect(() => {
    loadRuns();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const loadReport = useCallback(async (id, refresh = false) => {
    if (!id) return;
    try {
      const [r, rep] = await Promise.all([api(`/runs/${id}`), api(`/runs/${id}/report${refresh ? '?refresh=1' : ''}`)]);
      setRun(r);
      setReport(rep);
      if (r.status === 'running') {
        timer.current = setTimeout(() => loadReport(id), 2000);
      } else {
        setRuns((list) => list.map((x) => (x.id === r.id ? r : x)));
      }
      return rep;
    } catch (err) {
      onToast?.(err.message, 'error');
      return null;
    }
  }, [onToast]);

  // Re-compare: the same device data as this run, against NetBox as it is now
  const countBy = (rep) => {
    const m = {};
    for (const r of rep?.rows || []) m[r.status] = (m[r.status] || 0) + 1;
    return m;
  };
  const recompare = async () => {
    const before = countBy(report);
    setComparing(true);
    setCompareNote(null);
    const rep = await loadReport(runId, true);
    setComparing(false);
    if (!rep) return;
    const after = countBy(rep);
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => (before[k] || 0) !== (after[k] || 0));
    const changed = keys.map((k) => `${STATUS[k]?.label || k} ${before[k] || 0} → ${after[k] || 0}`).join(' · ');
    const note = { at: rep.generatedAt, text: changed || 'no status changed' };
    setCompareNote(note);
    onToast?.(`Compared again with NetBox: ${note.text}`, 'success');
  };

  // Re-read devices: a new run over the same scope (the collector reads every device again)
  const rereadDevices = async () => {
    if (!run) return;
    const body = run.scope === 'site' ? { scope: 'site', siteId: run.scopeId } : run.scope === 'target' ? { scope: 'target', targetId: run.scopeId } : { scope: 'all' };
    setBusy(true);
    try {
      const r = await api('/runs', { method: 'POST', body });
      pokeActivity();
      onToast?.(`New run started for ${r.total} target(s): the devices are read again`, 'success');
      await loadRuns(true);
      setRunId(r.id);
    } catch (err) {
      onToast?.(err.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    clearTimeout(timer.current);
    setCompareNote(null);
    setReport(null);
    setRun(null);
    setOpen({});
    if (runId) loadReport(runId);
    return () => clearTimeout(timer.current);
  }, [runId, loadReport]);

  const start = async () => {
    const body = scope === 'site' ? { scope, siteId: activeSite?.id } : scope === 'target' ? { scope, targetId } : { scope: 'all' };
    setBusy(true);
    try {
      const r = await api('/runs', { method: 'POST', body });
      pokeActivity();
      onToast?.(`Inventory run started for ${r.total} target(s)${r.skipped ? ` · ${r.skipped} skipped (disabled or no credential)` : ''}`, 'success');
      await loadRuns(true);
      setRunId(r.id);
    } catch (err) {
      onToast?.(err.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    try {
      await api(`/runs/${runId}/cancel`, { method: 'POST' });
      clearTimeout(timer.current);
      loadReport(runId);
      loadRuns();
    } catch (err) {
      onToast?.(err.message, 'error');
    }
  };

  const createChangeset = async () => {
    setBusy(true);
    try {
      const cs = await api('/changesets', { method: 'POST', body: { runId } });
      onToast?.(`Change set created: ${cs.total} change(s), ${cs.counts.approved} automatic, ${cs.skipped.length} need a person`, 'success');
      onChangesetCreated?.(cs.id);
    } catch (err) {
      onToast?.(err.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const exportCsv = async () => {
    try {
      const resp = await apiFetch(`/discovery/runs/${runId}/report.csv`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      const name = (resp.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/)?.[1] || 'topoforge-inventory.csv';
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      onToast?.(`CSV export failed: ${err.message}`, 'error');
    }
  };

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (report?.rows || []).filter(
      (r) =>
        (filter === 'all' || r.status === filter) &&
        (!q || [r.name, r.mgmtIp, r.device?.serial, r.device?.model, r.netbox?.name].some((v) => String(v || '').toLowerCase().includes(q)))
    );
  }, [report, filter, query]);

  const p = run?.progress;
  const finished = p ? p.done + p.failed + p.cancelled : 0;
  const pct = run?.total ? Math.round((finished / run.total) * 100) : 0;
  const differs = (r, code) => r.issues.some((i) => i.code === code);

  return (
    <div className="space-y-3">
      {status && !status.inventorySupported && (
        <div className="text-[11px] text-amber-200 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">
          No online collector supports inventory (collector 0.2.0 or newer is needed). Runs will wait in the queue until one connects.
        </div>
      )}

      <div className="p-3 rounded-xl bg-[#1e1e22] border border-neutral-800 flex flex-wrap items-center gap-2">
        <span className="text-[11px] text-neutral-400">Collect device facts, interfaces and LLDP/CDP neighbours from</span>
        <select className={inputCls} value={scope} onChange={(e) => setScope(e.target.value)}>
          {activeSite && <option value="site">Site “{activeSite.name}”</option>}
          <option value="all">All targets</option>
          <option value="target">One target…</option>
        </select>
        {scope === 'target' && (
          <select className={inputCls} value={targetId} onChange={(e) => setTargetId(e.target.value)}>
            <option value="">— choose —</option>
            {targets.map((t) => (
              <option key={t.id} value={t.id}>{t.name} ({t.mgmtIp})</option>
            ))}
          </select>
        )}
        <button
          type="button"
          disabled={busy || (scope === 'target' && !targetId)}
          onClick={start}
          className={`${btnCls} bg-violet-600 hover:bg-violet-500 text-white ml-auto`}
        >
          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />} Run inventory
        </button>
      </div>
      <p className="text-[10px] text-neutral-500">
        Read-only: the collector runs only <span className="font-mono">show</span> commands, SNMP reads and API GETs. NetBox is changed only from the
        Changes tab, after review.
      </p>

      {runs.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <select className={`${inputCls} min-w-[280px]`} value={runId} onChange={(e) => setRunId(e.target.value)}>
            {runs.map((r) => (
              <option key={r.id} value={r.id}>{runLabel(r)}</option>
            ))}
          </select>
          {run?.status === 'running' && (
            <button type="button" onClick={cancel} className={`${btnCls} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`}>
              <Square className="w-3.5 h-3.5" /> Cancel
            </button>
          )}
          <button type="button" title="Compare this run's device data again with NetBox as it is now (the devices are not read again)" disabled={!run || run.status === 'running' || comparing} onClick={recompare} className={`${btnCls} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`}>
            {comparing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />} {comparing ? 'Comparing…' : 'Re-compare'}
          </button>
          <button type="button" title="Start a new run over the same scope: the collector reads every device again" disabled={!run || run.status === 'running' || busy} onClick={rereadDevices} className={`${btnCls} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`}>
            <RotateCw className="w-3.5 h-3.5" /> Re-read devices
          </button>
          <button type="button" disabled={!report} onClick={exportCsv} className={`${btnCls} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`}>
            <FileDown className="w-3.5 h-3.5" /> CSV
          </button>
          <button
            type="button"
            title="Turn the differences of this run into proposed NetBox changes"
            disabled={busy || !run || run.status === 'running'}
            onClick={createChangeset}
            className={`${btnCls} bg-violet-600/80 hover:bg-violet-500 text-white`}
          >
            <GitPullRequestArrow className="w-3.5 h-3.5" /> Create change set
          </button>
          {run && (
            <div className="flex items-center gap-2 ml-auto text-[11px] text-neutral-400">
              {run.status === 'running' && <Loader2 className="w-3.5 h-3.5 animate-spin text-violet-400" />}
              <div className="w-36 h-1.5 rounded bg-neutral-800 overflow-hidden">
                <div className="h-full bg-violet-500" style={{ width: `${pct}%` }} />
              </div>
              <span>
                {finished}/{run.total}
                {p?.failed ? ` · ${p.failed} failed` : ''}
                {p?.cancelled ? ` · ${p.cancelled} cancelled` : ''}
              </span>
            </div>
          )}
        </div>
      )}

      {report && (
        <div className="flex items-center gap-2 text-[11px] text-neutral-400" data-testid="compare-note">
          <span>
            Compared with NetBox {fmtTime(report.generatedAt)}
            {run?.finishedAt ? ` · devices read ${fmtTime(run.finishedAt)}` : ''}
          </span>
          {compareNote && <span className="px-1.5 py-0.5 rounded border border-emerald-500/40 bg-emerald-500/10 text-emerald-200">Re-compared: {compareNote.text}</span>}
        </div>
      )}

      {report?.netbox?.error && (
        <div className="text-[11px] text-red-300 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2">{report.netbox.error}</div>
      )}
      {report && !report.netbox?.osVersionField && report.netbox?.configured && (
        <p className="text-[10px] text-neutral-500">
          OS version is not compared: none of the linked NetBox devices has a custom field named os_version, software_version or sw_version.
        </p>
      )}

      {report && (
        <>
          <div className="flex flex-wrap items-center gap-1.5">
            <button type="button" onClick={() => setFilter('all')} className={`px-2 py-1 rounded-lg border text-[11px] ${filter === 'all' ? 'border-violet-500 text-white bg-violet-500/15' : 'border-neutral-700 text-neutral-400 hover:text-neutral-200'}`}>
              All {report.rows.length}
            </button>
            {ORDER.filter((s) => report.summary[s]).map((s) => (
              <button key={s} type="button" onClick={() => setFilter(filter === s ? 'all' : s)} className={`px-2 py-1 rounded-lg border text-[11px] ${STATUS[s].cls} ${filter === s ? 'ring-1 ring-white/40' : 'opacity-80 hover:opacity-100'}`}>
                {STATUS[s].label} {report.summary[s]}
              </button>
            ))}
            <div className="relative ml-auto">
              <Search className="w-3.5 h-3.5 text-neutral-500 absolute left-2 top-1/2 -translate-y-1/2" />
              <input className={`${inputCls} pl-7 w-52`} placeholder="Name, IP, serial, model" value={query} onChange={(e) => setQuery(e.target.value)} />
            </div>
          </div>

          <div className="rounded-xl border border-neutral-800 overflow-hidden">
            <table className="w-full text-[11px]">
              <thead className="bg-[#1b1b1e] text-neutral-500 text-left">
                <tr>
                  <th className="font-normal px-3 py-2 w-6" />
                  <th className="font-normal py-2 pr-2">Device</th>
                  <th className="font-normal py-2 pr-2">Status</th>
                  <th className="font-normal py-2 pr-2">Model</th>
                  <th className="font-normal py-2 pr-2">Serial</th>
                  <th className="font-normal py-2 pr-2">OS version</th>
                  <th className="font-normal py-2 pr-3">NetBox</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const isOpen = Boolean(open[r.targetId]);
                  const d = r.device || {};
                  const nb = r.netbox;
                  return (
                    <React.Fragment key={r.targetId}>
                      <tr
                        className="border-t border-neutral-800 hover:bg-neutral-800/40 cursor-pointer align-top"
                        onClick={() => setOpen((o) => ({ ...o, [r.targetId]: !o[r.targetId] }))}
                      >
                        <td className="px-3 py-2 text-neutral-500">{isOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}</td>
                        <td className="py-2 pr-2">
                          <div className="font-semibold text-white">{r.name}</div>
                          <div className="font-mono text-[10px] text-neutral-500">{r.mgmtIp}{d.hostname && d.hostname !== r.name ? ` · ${d.hostname}` : ''}</div>
                        </td>
                        <td className="py-2 pr-2">
                          <StatusBadge status={r.status} />
                          {r.issues.length > 0 && <div className="text-[10px] text-neutral-500 mt-0.5">{r.issues.length} note(s)</div>}
                          {r.interfaces && r.interfaces.create + r.interfaces.update + r.interfaces.ips > 0 && (
                            <div className="text-[10px] text-amber-300/80">{r.interfaces.create + r.interfaces.update + r.interfaces.ips} interface/IP change(s)</div>
                          )}
                          {r.neighbors && r.neighbors.create + r.neighbors.replace > 0 && (
                            <div className="text-[10px] text-orange-300/80">{r.neighbors.create + r.neighbors.replace} cable change(s)</div>
                          )}
                        </td>
                        <td className="py-2 pr-2"><Cell device={d.model} netbox={nb ? nb.partNumber || nb.model : undefined} differs={differs(r, 'model_mismatch')} /></td>
                        <td className="py-2 pr-2"><Cell device={d.serial} netbox={nb ? nb.serial : undefined} differs={differs(r, 'serial_mismatch') || differs(r, 'serial_empty')} /></td>
                        <td className="py-2 pr-2"><Cell device={d.os_version} netbox={nb?.osVersionField ? nb.osVersion : undefined} differs={differs(r, 'os_version_mismatch')} /></td>
                        <td className="py-2 pr-3">
                          {nb ? (
                            <a href={nb.url || undefined} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className="text-violet-300 hover:text-violet-200 inline-flex items-center gap-1">
                              {nb.name} <ExternalLink className="w-3 h-3" />
                            </a>
                          ) : (
                            <span className="text-neutral-600">{r.netboxDeviceId ? `#${r.netboxDeviceId}` : '–'}</span>
                          )}
                        </td>
                      </tr>
                      {isOpen && (
                        <tr className="bg-[#1e1e22]">
                          <td colSpan={7}><RowDetails row={r} /></td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={7} className="text-center text-neutral-500 py-6">No rows match this filter.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <p className="text-[10px] text-neutral-500">
            Compared {fmtTime(report.generatedAt)}. Hostname and platform differences are shown as notes only; they do not change the status.
          </p>
        </>
      )}

      {!runs.length && <div className="text-xs text-neutral-500 py-8 text-center">No inventory run yet. Pick a scope and press Run inventory.</div>}
    </div>
  );
}
