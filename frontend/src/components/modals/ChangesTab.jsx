import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Loader2, Check, X, Upload, Trash2, ShieldAlert, Settings2, ChevronDown, ChevronRight, RotateCcw, CheckCircle2, AlertTriangle, Info } from 'lucide-react';
import { apiFetch } from '../../api/client';
import { pokeActivity } from '../layout/ActivityBar';

// Phase 2: review and apply change sets built from an inventory run. Writes to NetBox only
// after approval, only while "Allow writing to NetBox" is on, and never deletes anything.
const POLICY_LABELS = {
  os_version: 'OS version (custom field)',
  serial: 'Serial',
  device_type: 'Device type (model)',
  members: 'Stack / HA members (virtual chassis)',
  fex: 'FEX as new devices',
  link: 'Link unlinked targets',
  vlan: 'Site VLAN group + VLANs',
  iface_create: 'New interfaces',
  iface_description: 'Interface description',
  iface_attrs: 'Interface enabled / MTU',
  iface_lag: 'LAG membership',
  iface_vlan: 'Access / trunk VLANs',
  ip: 'IP addresses',
  ip_reassign: 'Reassign IPs from other devices',
  cable_create: 'New cables (LLDP/CDP)',
  cable_replace: 'Replace cables (deletes the old one)'
};
// deleting cables and taking IPs from other devices are never automatic (server enforces it too)
const NEVER_AUTO = new Set(['cable_replace', 'ip_reassign']);
const STATUS_CLS = {
  pending: 'bg-neutral-700/40 border-neutral-600 text-neutral-300',
  approved: 'bg-sky-500/15 border-sky-500/40 text-sky-300',
  rejected: 'bg-neutral-800 border-neutral-700 text-neutral-500 line-through',
  applied: 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300',
  failed: 'bg-red-500/15 border-red-500/40 text-red-300',
  stale: 'bg-amber-500/15 border-amber-500/40 text-amber-300'
};
const SET_CLS = {
  draft: 'text-sky-300',
  applying: 'text-violet-300',
  applied: 'text-emerald-300',
  partial: 'text-amber-300',
  discarded: 'text-neutral-500'
};
const inputCls = 'px-2.5 py-1.5 rounded-lg bg-[#1b1b1e] border border-neutral-700 text-xs text-neutral-100 focus:outline-none focus:border-violet-500';
const btn = 'flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-40';
const btnGrey = `${btn} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`;

async function api(path, options = {}) {
  const resp = await apiFetch(`/discovery${path}`, { ...options, body: options.body ? JSON.stringify(options.body) : undefined });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

const show = (v) => (v === null || v === undefined || v === '' ? <span className="text-neutral-600">(empty)</span> : String(v));
function proposedText(c) {
  const p = c.proposed || {};
  switch (c.kind) {
    case 'target.link':
      return `${p.name} (#${p.id})${p.by && p.by !== 'serial' ? ` · matched by ${p.by === 'ip' ? 'IP' : 'name'}` : ''}`;
    case 'device.device_type':
      return `${p.model}${p.manufacturer ? ` · ${p.manufacturer}` : ''}`;
    case 'vc.create':
      return `VC “${p.name}”, this device at position ${p.masterPosition}`;
    case 'vc.member_create':
      return `${p.name} · ${p.serial} · position ${p.position}${p.model ? ` · ${p.model}` : ''}`;
    case 'device.create':
      return `${p.name} · ${p.serial}${p.model ? ` · ${p.model}` : ''}`;
    case 'vlangroup.create':
      return `group “${p.name}” (${p.slug})`;
    case 'vlan.create':
      return `VLAN ${p.vid} “${p.name}” in ${p.groupSlug}`;
    case 'iface.create':
      return `${p.interface} · ${p.type}${p.description ? ` · ${p.description}` : ''}${p.lag ? ` · in ${p.lag}` : ''}${p.mode ? ` · ${p.mode}${p.untagged ? ` ${p.untagged}` : ''}${p.tagged?.length ? ` [${p.tagged.join(',')}]` : ''}` : ''}`;
    case 'iface.update':
      return `${p.interface}: ${Object.entries(p.set || {}).map(([k, v]) => `${k}=${Array.isArray(v) ? `[${v.join(',')}]` : v === '' ? '(empty)' : v}`).join(' ')}`;
    case 'ip.create':
      return `${p.address}${p.vrf ? ` vrf ${p.vrf}` : ''} on ${p.interface}`;
    case 'ip.assign':
    case 'ip.move':
    case 'ip.update':
      return `${p.address} on ${p.interface}`;
    case 'ip.reassign':
      return `${p.address}: ${p.from?.deviceName || '?'} ${p.from?.interfaceName || ''} → ${p.deviceName} ${p.interface}${p.fromRead === false ? ' · old device not read in this run' : ''}`;
    case 'cable.create':
    case 'cable.replace':
      return `${p.a.deviceName}:${p.a.ifaceName} ↔ ${p.b.deviceName}:${p.b.ifaceName} (${String(p.protocol || '').toUpperCase()})`;
    default:
      return typeof p === 'object' ? JSON.stringify(p) : String(p);
  }
}

function PolicyPanel({ onToast }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api('/policies').then(setData).catch((e) => onToast?.(e.message, 'error')), [onToast]);
  useEffect(() => {
    load();
  }, [load]);
  if (!data) return null;
  const save = async (patch) => {
    setBusy(true);
    try {
      setData(await api('/policies', { method: 'PUT', body: patch }));
      onToast?.('Discovery policies saved', 'success');
    } catch (e) {
      onToast?.(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="rounded-xl bg-[#1e1e22] border border-neutral-800">
      <button type="button" onClick={() => setOpen(!open)} className="w-full flex items-center gap-2 px-3 py-2.5 text-xs text-neutral-200">
        {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        <Settings2 className="w-3.5 h-3.5 text-neutral-400" /> Policies & safety
        <span className={`ml-auto px-2 py-0.5 rounded border text-[10px] ${data.writeEnabled ? 'border-emerald-500/40 text-emerald-300 bg-emerald-500/10' : 'border-neutral-600 text-neutral-400'}`}>
          Writing to NetBox: {data.writeEnabled ? 'ON' : 'OFF'}
        </span>
      </button>
      {open && (
        <div className="px-3 pb-3 space-y-3">
          <label className="flex items-start gap-2 text-xs text-neutral-200">
            <input type="checkbox" className="mt-0.5" checked={data.writeEnabled} disabled={busy} onChange={(e) => save({ writeEnabled: e.target.checked })} />
            <span>
              Allow writing to NetBox
              <span className="block text-[10px] text-neutral-500">
                Off: change sets can be built and reviewed, but Apply is refused. Turn it on after Phase 1 reports have been checked against the devices.
              </span>
            </span>
          </label>
          <div className="grid grid-cols-2 gap-x-4 gap-y-2">
            {Object.entries(POLICY_LABELS).map(([k, label]) => (
              <label key={k} className="flex items-center justify-between gap-2 text-xs text-neutral-300">
                {label}
                <select className={inputCls} value={data.policies[k]} disabled={busy} onChange={(e) => save({ policies: { [k]: e.target.value } })}>
                  {!NEVER_AUTO.has(k) && <option value="auto">Automatic</option>}
                  <option value="approve">Needs approval</option>
                  <option value="ignore">Ignore</option>
                </select>
              </label>
            ))}
          </div>
          <p className="text-[10px] text-neutral-500">
            Automatic changes are pre-approved but still written only when you press Apply. Hostname, platform and serial conflicts are never changed. The only deletion is an approved cable replacement; patch-panel cabling is never touched. Reassigning an IP from another device always needs approval (it also clears that device's primary / OOB IP when it was that address).
          </p>
        </div>
      )}
    </div>
  );
}

const fmtDur = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
  return `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`;
};

/** progress of a background apply: this set, the whole run, time left, retries, Stop */
function ApplyProgress({ job, onStop }) {
  const doneAll = job.applied + job.failed + job.stale;
  const leftSet = Math.max(0, job.setTotal - job.setDone);
  const leftAll = leftSet + (job.continueSets ? job.remainingAfter : 0);
  const elapsed = Date.now() - job.createdAt;
  const eta = doneAll > 3 ? (elapsed / doneAll) * leftAll : null;
  const pctSet = job.setTotal ? Math.round((job.setDone / job.setTotal) * 100) : 0;
  const pctAll = doneAll + leftAll ? Math.round((doneAll / (doneAll + leftAll)) * 100) : 0;
  const busyNow = /NetBox is busy/.test(job.message || '');
  return (
    <div data-testid="apply-progress" className="rounded-lg border border-violet-500/40 bg-violet-500/10 px-3 py-2.5 text-xs text-violet-100 space-y-2">
      <div className="flex items-center gap-2">
        <Loader2 className="w-4 h-4 animate-spin text-violet-300" />
        <b>Applying to NetBox</b>
        <span className="text-violet-200/80">set {job.setNumber} · {job.setDone}/{job.setTotal}</span>
        <span className="ml-auto text-violet-200/80">
          {job.applied} applied{job.failed ? ` · ${job.failed} failed` : ''}{job.stale ? ` · ${job.stale} stale` : ''}{job.retries ? ` · ${job.retries} retr${job.retries === 1 ? 'y' : 'ies'}` : ''}
        </span>
        <button type="button" onClick={onStop} className={`${btn} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`} title="Stop after the current change; the rest stays approved">
          <X className="w-3.5 h-3.5" /> Stop
        </button>
      </div>
      <div className="space-y-1">
        <div className="h-1.5 rounded bg-neutral-800 overflow-hidden"><div className="h-full bg-violet-400 transition-all" style={{ width: `${pctSet}%` }} /></div>
        {job.continueSets && job.remainingAfter > 0 && (
          <div className="h-1 rounded bg-neutral-800 overflow-hidden" title="The whole run"><div className="h-full bg-emerald-400/80 transition-all" style={{ width: `${pctAll}%` }} /></div>
        )}
      </div>
      <div className="flex items-center gap-3 text-[11px]">
        <span className={busyNow ? 'text-amber-200' : 'text-violet-200/80'}>{job.message}</span>
        <span className="ml-auto text-violet-200/70">
          {leftAll} left{job.continueSets && job.remainingAfter > 0 ? ` (${job.remainingAfter} in later sets)` : ''}{eta !== null ? ` · about ${fmtDur(eta)}` : ''}
        </span>
      </div>
      <div className="text-[10px] text-violet-200/60">Runs on the server: you can close this window; the activity bar at the bottom shows it.</div>
    </div>
  );
}

export default function ChangesTab({ onToast, focusId }) {
  const [sets, setSets] = useState([]);
  const [setId, setSetId] = useState(focusId || '');
  const [cs, setCs] = useState(null);
  const [sel, setSel] = useState({});
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [writeEnabled, setWriteEnabled] = useState(false);
  const [policyKey, setPolicyKey] = useState(0); // remounts the policy panel after the switch changes here
  const [confirmWrite, setConfirmWrite] = useState(false);
  const [lastApply, setLastApply] = useState(null);
  const [job, setJob] = useState(null); // background apply (8.1.0)
  const [continueSets, setContinueSets] = useState(true);
  const jobRunning = job?.status === 'running';
  const rowsAt = React.useRef(0);

  const loadList = useCallback(async () => {
    try {
      const [list, pol] = await Promise.all([api('/changesets'), api('/policies')]);
      setSets(list);
      setWriteEnabled(pol.writeEnabled);
      setSetId((cur) => cur || list[0]?.id || '');
    } catch (e) {
      onToast?.(e.message, 'error');
    }
  }, [onToast]);
  useEffect(() => {
    loadList();
  }, [loadList]);
  useEffect(() => {
    if (focusId) setSetId(focusId);
  }, [focusId]);

  // an apply started earlier (another tab, before a reload) keeps running: pick it up
  useEffect(() => {
    api('/apply-jobs?limit=1').then((list) => {
      if (list[0]?.status === 'running') {
        setJob(list[0]);
        setSetId(list[0].changesetId);
      }
    }).catch(() => {});
  }, []);

  // follow the running apply
  useEffect(() => {
    if (!jobRunning) return undefined;
    const t = setInterval(async () => {
      try {
        const j = await api(`/apply-jobs/${job.id}`);
        setJob(j);
        // the rows' statuses, every few seconds while it runs
        if (j.status === 'running' && Date.now() - (rowsAt.current || 0) > 3000 && j.changesetId === setId) {
          rowsAt.current = Date.now();
          api(`/changesets/${j.changesetId}`).then(setCs).catch(() => {});
        }
        if (j.changesetId !== setId) {
          setSetId(j.changesetId);
          loadList();
        }
        if (j.status !== 'running') {
          const fresh = await api(`/changesets/${j.changesetId}`);
          setCs(fresh);
          loadList();
          setLastApply({
            applied: j.applied, stale: j.stale, failed: j.failed, stoppedBy: j.stoppedBy || null,
            heldBack: 0, sets: j.setsDone, remaining: j.remainingAfter, review: j.toReview, message: j.message, at: Date.now()
          });
          onToast?.(j.status === 'done' ? `Apply finished: ${j.applied} applied${j.failed ? ` · ${j.failed} failed` : ''}` : j.message, j.status === 'done' && !j.failed ? 'success' : 'error');
        }
      } catch (_) {
        /* next tick */
      }
    }, 1000);
    return () => clearInterval(t);
  }, [jobRunning, job?.id, setId, loadList, onToast]);

  const load = useCallback(async (id) => {
    if (!id) return setCs(null);
    try {
      setCs(await api(`/changesets/${id}`));
    } catch (e) {
      onToast?.(e.message, 'error');
    }
  }, [onToast]);
  useEffect(() => {
    setSel({});
    setConfirm(false);
    setConfirmWrite(false);
    if (!jobRunning) setLastApply(null);
    load(setId);
  }, [setId, load]); // eslint-disable-line react-hooks/exhaustive-deps

  const editable = cs && ['draft', 'partial'].includes(cs.status);
  const selected = useMemo(() => Object.keys(sel).filter((k) => sel[k]), [sel]);
  const pendingIds = useMemo(() => (cs?.changes || []).filter((c) => c.status === 'pending').map((c) => c.id), [cs]);
  const approvedCount = cs?.counts.approved || 0;
  const approvedLinks = useMemo(() => (cs?.changes || []).filter((c) => c.status === 'approved' && c.kind === 'target.link').length, [cs]);
  const canApply = approvedCount > 0 && (writeEnabled || approvedLinks > 0);
  const applyCount = writeEnabled ? approvedCount : approvedLinks;

  const turnOnWriting = async () => {
    setConfirmWrite(false);
    try {
      const pol = await api('/policies', { method: 'PUT', body: { writeEnabled: true } });
      setWriteEnabled(pol.writeEnabled);
      setPolicyKey((k) => k + 1);
      onToast?.('Writing to NetBox is ON. Press Apply to write the approved changes.', 'success');
    } catch (e) {
      onToast?.(e.message, 'error');
    }
  };

  const decide = async (ids, decision) => {
    if (!ids.length) return;
    try {
      setCs(await api(`/changesets/${cs.id}/decide`, { method: 'POST', body: { ids, decision } }));
      setSel({});
    } catch (e) {
      onToast?.(e.message, 'error');
    }
  };
  // Apply runs in the backend: it goes on when this window closes, NetBox busy = wait and retry
  const apply = async () => {
    setConfirm(false);
    setLastApply(null);
    try {
      const j = await api(`/changesets/${cs.id}/apply-job`, { method: 'POST', body: { continueSets: Boolean(cs.truncated) && continueSets } });
      setJob(j);
      pokeActivity();
    } catch (e) {
      onToast?.(e.message, 'error');
      load(cs.id);
    }
  };
  const stopJob = async () => {
    try {
      setJob(await api(`/apply-jobs/${job.id}/cancel`, { method: 'POST' }));
    } catch (e) {
      onToast?.(e.message, 'error');
    }
  };
  const discard = async () => {
    try {
      setCs(await api(`/changesets/${cs.id}/discard`, { method: 'POST' }));
      loadList();
    } catch (e) {
      onToast?.(e.message, 'error');
    }
  };

  return (
    <div className="space-y-3">
      <PolicyPanel key={policyKey} onToast={(m, t) => { onToast?.(m, t); api('/policies').then((p) => setWriteEnabled(p.writeEnabled)).catch(() => {}); }} />

      {!sets.length && (
        <div className="text-xs text-neutral-500 py-8 text-center">
          No change set yet. Open the Inventory tab, pick a finished run and press “Create change set”.
        </div>
      )}

      {sets.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <select className={`${inputCls} min-w-[320px]`} value={setId} onChange={(e) => setSetId(e.target.value)}>
            {sets.map((s) => (
              <option key={s.id} value={s.id}>
                {new Date(s.createdAt).toLocaleString()} · {s.runLabel} · {s.status} · {s.total} change(s)
              </option>
            ))}
          </select>
          {cs && <span className={`text-xs font-medium ${SET_CLS[cs.status]}`}>{cs.status}</span>}
          {editable && (
            <div className="flex items-center gap-1.5 ml-auto">
              <button type="button" className={btnGrey} disabled={!selected.length} onClick={() => decide(selected, 'approve')}><Check className="w-3.5 h-3.5" /> Approve selected</button>
              <button type="button" className={btnGrey} disabled={!selected.length} onClick={() => decide(selected, 'reject')}><X className="w-3.5 h-3.5" /> Reject selected</button>
              <button type="button" className={btnGrey} disabled={!pendingIds.length} onClick={() => decide(pendingIds, 'approve')}><Check className="w-3.5 h-3.5" /> Approve all pending</button>
              <button type="button" className={btnGrey} onClick={discard}><Trash2 className="w-3.5 h-3.5" /> Discard</button>
              <button
                type="button"
                disabled={busy || jobRunning || !canApply}
                title={writeEnabled ? 'Write the approved changes to NetBox' : approvedLinks ? 'Writing to NetBox is off: only target links are applied' : 'Turn on “Allow writing to NetBox” first'}
                onClick={() => setConfirm(true)}
                className={`${btn} bg-violet-600 hover:bg-violet-500 text-white disabled:opacity-40`}
              >
                {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />} Apply {applyCount} approved
              </button>
            </div>
          )}
        </div>
      )}

      {confirm && (
        <div className="flex items-center gap-3 text-xs text-amber-100 bg-amber-500/10 border border-amber-500/40 rounded-lg px-3 py-2">
          <ShieldAlert className="w-4 h-4 text-amber-300" />
          {writeEnabled
            ? <>This writes {approvedCount} change(s) to NetBox. Each value is checked again before it is written.</>
            : <>This links {approvedLinks} target(s) to their NetBox device (TopoForge only). The other {approvedCount - approvedLinks} approved change(s) wait until writing to NetBox is on.</>}
          {writeEnabled && cs?.truncated > 0 && (
            <label className="flex items-center gap-1.5 text-[11px] text-amber-100 ml-2">
              <input type="checkbox" checked={continueSets} onChange={(e) => setContinueSets(e.target.checked)} />
              Then go on with the next sets of this run ({cs.truncated} more change(s)), approving them the same way
            </label>
          )}
          <button type="button" className={`${btn} bg-amber-500 text-black hover:bg-amber-400 ml-auto`} onClick={apply}>{writeEnabled ? 'Write to NetBox' : 'Link targets'}</button>
          <button type="button" className={btnGrey} onClick={() => setConfirm(false)}>Cancel</button>
        </div>
      )}
      {job && jobRunning && <ApplyProgress job={job} onStop={stopJob} />}

      {cs && editable && approvedCount > 0 && !confirm && !busy && !jobRunning && (
        <div data-testid="approved-waiting" className={`rounded-lg border px-3 py-2.5 text-xs ${writeEnabled ? 'border-violet-500/40 bg-violet-500/10 text-violet-100' : 'border-amber-500/40 bg-amber-500/10 text-amber-100'}`}>
          <div className="flex items-start gap-2">
            <Info className={`w-4 h-4 mt-0.5 shrink-0 ${writeEnabled ? 'text-violet-300' : 'text-amber-300'}`} />
            <div className="flex-1 space-y-1">
              <div>
                <b>{approvedCount} approved change(s) are not in NetBox yet.</b> Approve only marks a change; nothing is written until you press <b>Apply</b>.
              </div>
              {!writeEnabled && (
                <div className="text-amber-200/90">
                  Writing to NetBox is <b>OFF</b>, so Apply cannot write to NetBox.
                  {approvedLinks > 0 && <> The {approvedLinks} target link(s) can be applied now: they only change TopoForge.</>}
                </div>
              )}
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {!writeEnabled && !confirmWrite && (
                <button type="button" className={`${btn} bg-amber-500 text-black hover:bg-amber-400`} onClick={() => setConfirmWrite(true)}>Turn on writing to NetBox</button>
              )}
              {!writeEnabled && confirmWrite && (
                <>
                  <span className="text-[11px] text-amber-200">NetBox is changed only by Apply. Turn on?</span>
                  <button type="button" className={`${btn} bg-amber-500 text-black hover:bg-amber-400`} onClick={turnOnWriting}>Turn on</button>
                  <button type="button" className={btnGrey} onClick={() => setConfirmWrite(false)}>Cancel</button>
                </>
              )}
              {canApply && (
                <button type="button" className={`${btn} bg-violet-600 hover:bg-violet-500 text-white`} onClick={() => setConfirm(true)}>
                  <Upload className="w-3.5 h-3.5" /> Apply {applyCount}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {lastApply && (
        <div data-testid="apply-result" className={`rounded-lg border px-3 py-2.5 text-xs ${lastApply.stoppedBy || lastApply.failed ? 'border-red-500/40 bg-red-500/10 text-red-100' : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-100'}`}>
          <div className="flex items-start gap-2">
            {lastApply.stoppedBy || lastApply.failed ? <AlertTriangle className="w-4 h-4 mt-0.5 text-red-300 shrink-0" /> : <CheckCircle2 className="w-4 h-4 mt-0.5 text-emerald-300 shrink-0" />}
            <div className="flex-1 space-y-1">
              <div>
                <b>Apply finished:</b> {lastApply.applied} applied
                {lastApply.stale > 0 && <> · {lastApply.stale} stale (NetBox changed since the run; nothing written)</>}
                {lastApply.failed > 0 && <> · {lastApply.failed} failed</>}
                {lastApply.heldBack > 0 && <> · {lastApply.heldBack} still approved, waiting for writing to NetBox</>}
                {lastApply.sets > 1 && <> · {lastApply.sets} sets</>}
              </div>
              {lastApply.message && lastApply.message !== 'Done' && <div>{lastApply.message}</div>}
              {lastApply.stoppedBy && <div>Stopped on a NetBox error: <span className="font-mono">{lastApply.stoppedBy}</span>{/40[13]/.test(lastApply.stoppedBy) ? ' — the NetBox token probably lacks write permission for this object.' : ''}</div>}
              {(lastApply.failed > 0 || lastApply.stale > 0) && <div>The reason for each change is in its Status column below.</div>}
              <div className="text-[11px] opacity-80">
                The Inventory report you created this set from still shows the old differences. Run the inventory again to compare with NetBox as it is now.
              </div>
            </div>
            <button type="button" title="Close" onClick={() => setLastApply(null)} className="p-0.5 opacity-70 hover:opacity-100"><X className="w-3.5 h-3.5" /></button>
          </div>
        </div>
      )}

      {cs && (
        <>
          <div className="flex flex-wrap gap-1.5 text-[11px]">
            {Object.entries(cs.counts).filter(([, n]) => n).map(([k, n]) => (
              <span key={k} className={`px-2 py-0.5 rounded border ${STATUS_CLS[k]}`}>{k} {n}</span>
            ))}
            {cs.ignored > 0 && <span className="px-2 py-0.5 rounded border border-neutral-700 text-neutral-500">ignored by policy {cs.ignored}</span>}
            {cs.truncated > 0 && <span className="px-2 py-0.5 rounded border border-amber-500/40 text-amber-300">{cs.truncated} more after this set (at most {cs.maxChanges || 500} per set): apply this one, then Create change set again</span>}
          </div>

          {cs.changes.length > 0 && (
            <div className="rounded-xl border border-neutral-800 overflow-hidden">
              <table className="w-full text-[11px]">
                <thead className="bg-[#1b1b1e] text-neutral-500 text-left">
                  <tr>
                    <th className="px-3 py-2 w-6">
                      {editable && (
                        <input
                          type="checkbox"
                          checked={selected.length > 0 && selected.length === cs.changes.filter((c) => !['applied'].includes(c.status)).length}
                          onChange={(e) => setSel(e.target.checked ? Object.fromEntries(cs.changes.filter((c) => c.status !== 'applied').map((c) => [c.id, true])) : {})}
                        />
                      )}
                    </th>
                    <th className="font-normal py-2 pr-2">Device</th>
                    <th className="font-normal py-2 pr-2">Change</th>
                    <th className="font-normal py-2 pr-2">NetBox now</th>
                    <th className="font-normal py-2 pr-2">Proposed</th>
                    <th className="font-normal py-2 pr-2">Status</th>
                    <th className="font-normal py-2 pr-3 w-16" />
                  </tr>
                </thead>
                <tbody>
                  {cs.changes.map((c) => (
                    <tr key={c.id} className="border-t border-neutral-800 align-top">
                      <td className="px-3 py-2">
                        {editable && c.status !== 'applied' && (
                          <input type="checkbox" checked={Boolean(sel[c.id])} onChange={(e) => setSel((s) => ({ ...s, [c.id]: e.target.checked }))} />
                        )}
                      </td>
                      <td className="py-2 pr-2">
                        <div className="text-white font-medium">{c.netboxName || c.targetName}</div>
                        {c.netboxName && c.targetName !== c.netboxName && <div className="text-[10px] text-neutral-500">target {c.targetName}</div>}
                      </td>
                      <td className="py-2 pr-2 text-neutral-300">
                        {c.label}
                        <div className="text-[10px] text-neutral-500">{c.policy === 'auto' ? 'automatic' : 'needs approval'}</div>
                      </td>
                      <td className="py-2 pr-2 font-mono text-neutral-400">
                        {c.kind.startsWith('vc.') || c.kind.endsWith('.create')
                          ? '–'
                          : c.kind === 'cable.replace' && Array.isArray(c.current)
                            ? c.current.map((x) => (
                                <div key={x.id} className="text-red-300/90">
                                  delete #{x.id}: {x.from} ↔ {x.to}
                                </div>
                              ))
                          : c.current && typeof c.current === 'object'
                            ? Object.entries(c.current).map(([k, v]) => `${k}=${Array.isArray(v) ? `[${v.join(',')}]` : v ?? '–'}`).join(' ')
                            : show(c.current)}
                      </td>
                      <td className="py-2 pr-2 font-mono text-neutral-100">{proposedText(c)}</td>
                      <td className="py-2 pr-2">
                        <span className={`inline-block px-1.5 py-0.5 rounded border text-[10px] ${STATUS_CLS[c.status]}`}>{c.status}</span>
                        {c.result && <div className={`text-[10px] mt-0.5 ${c.status === 'applied' ? 'text-neutral-500' : 'text-amber-300'}`}>{c.result}</div>}
                      </td>
                      <td className="py-2 pr-3">
                        {editable && !['applied'].includes(c.status) && (
                          <div className="flex gap-1">
                            {c.status !== 'approved' && (
                              <button type="button" title="Approve" onClick={() => decide([c.id], 'approve')} className="p-1 rounded hover:bg-neutral-700 text-sky-300"><Check className="w-3.5 h-3.5" /></button>
                            )}
                            {c.status !== 'rejected' && (
                              <button type="button" title="Reject" onClick={() => decide([c.id], 'reject')} className="p-1 rounded hover:bg-neutral-700 text-neutral-400"><X className="w-3.5 h-3.5" /></button>
                            )}
                            {['rejected', 'stale', 'failed'].includes(c.status) && (
                              <button type="button" title="Back to pending" onClick={() => decide([c.id], 'reset')} className="p-1 rounded hover:bg-neutral-700 text-neutral-400"><RotateCcw className="w-3.5 h-3.5" /></button>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {cs.changes.length === 0 && <div className="text-xs text-neutral-500 py-4 text-center">Nothing to change: NetBox already matches this run.</div>}

          {cs.skipped.length > 0 && (
            <div className="rounded-xl border border-neutral-800 p-3">
              <div className="text-xs text-neutral-300 mb-1.5">Not changed automatically ({cs.skipped.length}) — needs a person</div>
              <ul className="space-y-1 text-[11px]">
                {cs.skipped.map((s, i) => (
                  <li key={i} className="text-neutral-400">
                    <span className="text-white">{s.targetName}</span> · <span className="font-mono text-fuchsia-300">{s.code}</span> · {s.message}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <p className="text-[10px] text-neutral-500">
            After applying, run the inventory again: a correct apply leaves nothing to change for those devices.
          </p>
        </>
      )}
    </div>
  );
}
