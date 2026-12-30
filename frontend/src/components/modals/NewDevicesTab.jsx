import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Loader2, Plus, Trash2, Save, Radar, Ban, Undo2, Search, ChevronDown, ChevronRight, Settings2, Play, X,
  CheckCircle2, AlertTriangle, PackagePlus, RefreshCw, Network
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { pokeActivity } from '../layout/ActivityBar';

// Phase 5: devices that are not in NetBox yet (LLDP/CDP neighbours, subnet sweeps, unknown targets).
// Nothing is created in NetBox until a row is approved here.

async function api(path, options = {}) {
  const resp = await apiFetch(`/discovery${path}`, { ...options, body: options.body ? JSON.stringify(options.body) : undefined });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

const inputCls = 'w-full px-2.5 py-1.5 rounded-lg bg-[#1b1b1e] border border-neutral-700 text-xs text-neutral-100 focus:outline-none focus:border-violet-500';
const btn = 'flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-40';
const btnGrey = `${btn} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`;
const CATEGORY_LABELS = { switch: 'Switch', router: 'Router', firewall: 'Firewall', ap: 'Access point', phone: 'Phone', server: 'Server', other: 'Other' };
const SOURCE_LABELS = { neighbor: 'LLDP/CDP', sweep: 'Sweep', target: 'Target' };
const STATUS_TABS = [['pending', 'Inbox'], ['ignored', 'Ignored'], ['created', 'Created'], ['failed', 'Failed']];
const SWEEP_CLS = { queued: 'text-neutral-400', running: 'text-sky-300', done: 'text-emerald-300', failed: 'text-red-300', cancelled: 'text-neutral-500' };

const timeAgo = (ts) => {
  if (!ts) return '–';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};

// ------------------------------------------------------------------ scope + sweeps
function ScopePanel({ sites, credentials, status, onToast, onSweepDone }) {
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState(null);
  const [draft, setDraft] = useState(null);
  const [newSubnet, setNewSubnet] = useState({ cidr: '', siteId: '', label: '' });
  const [sweeps, setSweeps] = useState([]);
  const [sweepCidr, setSweepCidr] = useState('');
  const [busy, setBusy] = useState(false);
  const snmpCreds = credentials.filter((c) => c.kind.startsWith('snmp'));

  const load = useCallback(async () => {
    try {
      const [s, sw] = await Promise.all([api('/newdevices/scope'), api('/newdevices/sweeps')]);
      setScope(s);
      setDraft(s);
      setSweeps(sw);
    } catch (e) {
      onToast?.(e.message, 'error');
    }
  }, [onToast]);
  useEffect(() => {
    load();
  }, [load]);

  // follow running sweeps
  const active = sweeps.some((s) => ['queued', 'running'].includes(s.status));
  useEffect(() => {
    if (!active) return undefined;
    const t = setInterval(async () => {
      try {
        const sw = await api('/newdevices/sweeps');
        const finished = sw.filter((s) => s.status === 'done' && sweeps.find((o) => o.id === s.id && o.status !== 'done'));
        setSweeps(sw);
        if (finished.length) onSweepDone?.(finished);
      } catch (_) {
        /* next tick */
      }
    }, 2000);
    return () => clearInterval(t);
  }, [active, sweeps, onSweepDone]);

  if (!scope || !draft) return null;
  const dirty = JSON.stringify(scope) !== JSON.stringify(draft);
  const siteName = (id) => sites.find((s) => s.id === id)?.name || '';

  const save = async () => {
    setBusy(true);
    try {
      const s = await api('/newdevices/scope', { method: 'PUT', body: draft });
      setScope(s);
      setDraft(s);
      onToast?.('Scope saved', 'success');
    } catch (e) {
      onToast?.(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const addSubnet = () => {
    if (!newSubnet.cidr.trim()) return;
    setDraft({ ...draft, subnets: [...draft.subnets, { cidr: newSubnet.cidr.trim(), siteId: newSubnet.siteId || null, label: newSubnet.label }] });
    setNewSubnet({ cidr: '', siteId: '', label: '' });
  };
  const startSweep = async (cidr) => {
    try {
      const s = await api('/newdevices/sweeps', { method: 'POST', body: { cidr } });
      pokeActivity();
      onToast?.(s.warning || `Sweep of ${s.cidr} queued`, s.warning ? 'error' : 'success');
      setSweeps(await api('/newdevices/sweeps'));
      setSweepCidr('');
    } catch (e) {
      onToast?.(e.message, 'error');
    }
  };
  const cancel = async (id) => {
    try {
      await api(`/newdevices/sweeps/${id}/cancel`, { method: 'POST' });
      setSweeps(await api('/newdevices/sweeps'));
    } catch (e) {
      onToast?.(e.message, 'error');
    }
  };

  return (
    <div className="rounded-xl bg-[#1e1e22] border border-neutral-800" data-testid="scope-panel">
      <button type="button" onClick={() => setOpen(!open)} className="w-full flex items-center gap-2 px-3 py-2.5 text-xs text-neutral-200">
        {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        <Settings2 className="w-3.5 h-3.5 text-neutral-400" /> Scope & sweeps
        <span className="ml-auto flex items-center gap-2 text-[10px] text-neutral-400">
          {scope.subnets.length ? `${scope.subnets.length} allowed subnet(s)` : <span className="text-amber-300">no allowed subnets: sweeps and new targets are off</span>}
          {active && <span className="flex items-center gap-1 text-sky-300"><Loader2 className="w-3 h-3 animate-spin" /> sweeping</span>}
        </span>
      </button>
      {open && (
        <div className="px-3 pb-3 space-y-3 text-xs">
          {status && !status.sweepSupported && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-amber-100">
              No online collector can sweep. Update the collector to 0.5.0 (this script does) and restart it. Neighbours and unknown targets are listed without it.
            </div>
          )}
          <div>
            <div className="text-[11px] text-neutral-400 mb-1.5">
              Allowed subnets. Sweeps run only inside them, and a new device gets a target only if its management IP is inside one.
            </div>
            <div className="rounded-lg border border-neutral-800 divide-y divide-neutral-800">
              {draft.subnets.map((s, i) => (
                <div key={s.cidr + i} className="flex items-center gap-2 px-2.5 py-1.5">
                  <span className="font-mono text-neutral-100 w-40">{s.cidr}</span>
                  <span className="text-neutral-400 w-40 truncate">{siteName(s.siteId) || '— any site —'}</span>
                  <span className="text-neutral-500 flex-1 truncate">{s.label}</span>
                  <button type="button" className="text-sky-300 hover:text-sky-200 flex items-center gap-1" disabled={dirty} title={dirty ? 'Save the scope first' : 'Sweep this subnet (at most /22)'} onClick={() => startSweep(s.cidr)}>
                    <Play className="w-3 h-3" /> Sweep
                  </button>
                  <button type="button" title="Remove" onClick={() => setDraft({ ...draft, subnets: draft.subnets.filter((_, j) => j !== i) })} className="p-1 text-neutral-500 hover:text-red-300"><Trash2 className="w-3.5 h-3.5" /></button>
                </div>
              ))}
              <div className="flex items-center gap-2 px-2.5 py-1.5">
                <input className={`${inputCls} !w-40 font-mono`} placeholder="10.10.0.0/24" value={newSubnet.cidr} onChange={(e) => setNewSubnet({ ...newSubnet, cidr: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && addSubnet()} />
                <select className={`${inputCls} !w-40`} value={newSubnet.siteId} onChange={(e) => setNewSubnet({ ...newSubnet, siteId: e.target.value })}>
                  <option value="">— any site —</option>
                  {sites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
                <input className={inputCls} placeholder="Label (optional)" value={newSubnet.label} onChange={(e) => setNewSubnet({ ...newSubnet, label: e.target.value })} />
                <button type="button" className={btnGrey} onClick={addSubnet}><Plus className="w-3.5 h-3.5" /> Add</button>
              </div>
            </div>
          </div>
          <div className="grid grid-cols-4 gap-3">
            <label className="space-y-1 text-[11px] text-neutral-400">
              <span>Crawl depth (hops from the first targets)</span>
              <input type="number" min="1" max="6" className={inputCls} value={draft.maxDepth} onChange={(e) => setDraft({ ...draft, maxDepth: Number(e.target.value) })} />
            </label>
            <label className="space-y-1 text-[11px] text-neutral-400">
              <span>Sweep rate (packets / second)</span>
              <input type="number" min="1" max="500" className={inputCls} value={draft.ratePps} onChange={(e) => setDraft({ ...draft, ratePps: Number(e.target.value) })} />
            </label>
            <label className="flex items-center gap-2 text-[11px] text-neutral-300 pt-5">
              <input type="checkbox" checked={draft.tcpCheck} onChange={(e) => setDraft({ ...draft, tcpCheck: e.target.checked })} />
              Also try TCP 22 / 443 (finds hosts that drop ping)
            </label>
            <div className="space-y-1 text-[11px] text-neutral-400">
              <span>SNMP credentials to try (in order)</span>
              <div className="space-y-1">
                {snmpCreds.length === 0 && <div className="text-neutral-500">No SNMP credential yet</div>}
                {snmpCreds.map((c) => (
                  <label key={c.id} className="flex items-center gap-2 text-neutral-300">
                    <input
                      type="checkbox"
                      checked={draft.snmpCredentialIds.includes(c.id)}
                      onChange={(e) => setDraft({ ...draft, snmpCredentialIds: e.target.checked ? [...draft.snmpCredentialIds, c.id] : draft.snmpCredentialIds.filter((x) => x !== c.id) })}
                    />
                    {c.name}
                  </label>
                ))}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" className={`${btn} bg-violet-600 hover:bg-violet-500 text-white`} disabled={!dirty || busy} onClick={save}>
              {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />} Save scope
            </button>
            {dirty && <button type="button" className={btnGrey} onClick={() => setDraft(scope)}>Undo</button>}
            <span className="ml-auto flex items-center gap-2">
              <input className={`${inputCls} !w-44 font-mono`} placeholder="Part of a subnet, e.g. 10.10.1.0/26" value={sweepCidr} onChange={(e) => setSweepCidr(e.target.value)} />
              <button type="button" className={btnGrey} disabled={!sweepCidr.trim() || dirty} onClick={() => startSweep(sweepCidr.trim())}><Radar className="w-3.5 h-3.5" /> Sweep</button>
            </span>
          </div>
          {sweeps.length > 0 && (
            <div className="rounded-lg border border-neutral-800">
              <div className="px-2.5 py-1.5 text-[11px] text-neutral-400 border-b border-neutral-800">Recent sweeps</div>
              {sweeps.slice(0, 8).map((s) => (
                <div key={s.id} className="flex items-center gap-3 px-2.5 py-1.5 text-[11px] border-b border-neutral-800/60 last:border-0" data-testid="sweep-row">
                  <span className="font-mono text-neutral-100 w-36">{s.cidr}</span>
                  <span className={`w-16 ${SWEEP_CLS[s.status]}`}>{s.status === 'running' ? <span className="flex items-center gap-1"><Loader2 className="w-3 h-3 animate-spin" /> running</span> : s.status}</span>
                  <span className="text-neutral-400 flex-1">
                    {s.status === 'done' ? `${s.scanned} addresses · ${s.alive} answered · ${s.snmp} via SNMP · ${s.added} new` : s.error || (s.candidateId ? 'probe of one device' : '')}
                  </span>
                  <span className="text-neutral-500">{timeAgo(s.finishedAt || s.createdAt)}</span>
                  {['queued', 'running'].includes(s.status) && <button type="button" onClick={() => cancel(s.id)} className="text-neutral-400 hover:text-red-300">Cancel</button>}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ approval form
const L = ({ label, children, hint }) => (
  <label className="space-y-1 text-[11px] text-neutral-400 block">
    <span>{label}{hint && <span className="text-neutral-600"> · {hint}</span>}</span>
    {children}
  </label>
);

function ApproveForm({ candidate, credentials, sites, drivers, writeEnabled, onDone, onCancel, onToast }) {
  const [data, setData] = useState(null);
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    api(`/newdevices/candidates/${candidate.id}/suggest`)
      .then((d) => {
        if (!alive) return;
        setData(d);
        const s = d.suggestion;
        setForm({
          name: s.name,
          siteId: s.siteId || '',
          roleId: s.roleId || '',
          deviceTypeId: s.deviceTypeId || (s.newType ? 'new' : ''),
          newModel: s.newType?.model || '',
          newManufacturer: s.newType?.manufacturer || '',
          platformId: s.platformId || '',
          serial: s.serial,
          createTarget: s.createTarget,
          topoSiteId: s.topoSiteId || '',
          driver: s.driver,
          credentialId: s.credentialId || '',
          snmpCredentialId: s.snmpCredentialId || '',
          runInventory: s.runInventory
        });
      })
      .catch((e) => setError(e.message));
    return () => {
      alive = false;
    };
  }, [candidate.id]);

  if (error && !data) return <div className="text-[11px] text-red-300 px-3 py-2">{error}</div>;
  if (!data || !form) return <div className="px-3 py-3 text-[11px] text-neutral-400 flex items-center gap-2"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Reading NetBox sites, roles and types…</div>;
  const o = data.options;
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const s = data.suggestion;
  const primary = credentials.filter((c) => c.kind === 'ssh' || c.kind === 'api_token');
  const snmp = credentials.filter((c) => c.kind.startsWith('snmp'));
  const canTarget = Boolean(candidate.ip) && candidate.inScope;

  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      const body = {
        name: form.name,
        siteId: Number(form.siteId) || null,
        roleId: Number(form.roleId) || null,
        deviceTypeId: form.deviceTypeId && form.deviceTypeId !== 'new' ? Number(form.deviceTypeId) : null,
        newType: form.deviceTypeId === 'new' ? { model: form.newModel, manufacturer: form.newManufacturer } : null,
        platformId: Number(form.platformId) || null,
        serial: form.serial,
        createTarget: form.createTarget,
        topoSiteId: form.topoSiteId || null,
        driver: form.driver,
        credentialId: form.credentialId || null,
        snmpCredentialId: form.snmpCredentialId || null,
        runInventory: form.runInventory
      };
      const r = await api(`/newdevices/candidates/${candidate.id}/approve`, { method: 'POST', body });
      onToast?.(`${r.notes.join(' · ')}`, 'success');
      onDone(r);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="p-3.5 bg-[#1b1b20] border-t border-violet-500/30 space-y-3" data-testid="approve-form">
      {!writeEnabled && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-100">
          Writing to NetBox is OFF. Turn it on in the Changes tab (Policies & safety) to create devices.
        </div>
      )}
      <div className="grid grid-cols-4 gap-2.5">
        <L label="Name in NetBox"><input className={inputCls} value={form.name} onChange={set('name')} /></L>
        <L label="NetBox site" hint={s.siteId ? 'suggested' : 'choose'}>
          <select className={inputCls} value={form.siteId} onChange={set('siteId')}>
            <option value="">— choose —</option>
            {o.sites.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
        </L>
        <L label="Role" hint={s.roleId ? `suggested for ${CATEGORY_LABELS[candidate.category] || candidate.category}` : 'choose'}>
          <select className={inputCls} value={form.roleId} onChange={set('roleId')}>
            <option value="">— choose —</option>
            {o.roles.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
        </L>
        <L label="Platform" hint="optional">
          <select className={inputCls} value={form.platformId} onChange={set('platformId')}>
            <option value="">— none —</option>
            {o.platforms.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
        </L>
        <L label="Device type" hint={s.deviceTypeId ? 'matched by model' : candidate.model ? `no type for ${candidate.model}` : 'choose'}>
          <select className={inputCls} value={form.deviceTypeId} onChange={set('deviceTypeId')}>
            <option value="">— choose —</option>
            <option value="new">+ New device type…</option>
            {o.types.map((x) => <option key={x.id} value={x.id}>{x.manufacturer ? `${x.manufacturer} · ` : ''}{x.model}{x.part_number ? ` (${x.part_number})` : ''}</option>)}
          </select>
        </L>
        {form.deviceTypeId === 'new' ? (
          <>
            <L label="New type: model"><input className={inputCls} value={form.newModel} onChange={set('newModel')} placeholder="WS-C2960X-48TS-L" /></L>
            <L label="New type: manufacturer">
              <input className={inputCls} list="nd-manufacturers" value={form.newManufacturer} onChange={set('newManufacturer')} placeholder="Cisco" />
              <datalist id="nd-manufacturers">{o.manufacturers.map((m) => <option key={m.id} value={m.name} />)}</datalist>
            </L>
          </>
        ) : (
          <div className="col-span-2" />
        )}
        <L label="Serial" hint="optional"><input className={`${inputCls} font-mono`} value={form.serial} onChange={set('serial')} /></L>
      </div>

      <div className="rounded-lg border border-neutral-800 p-2.5 space-y-2">
        {s.targetExists ? (
          <div className="text-[11px] text-neutral-300">Its existing target will be linked to the new NetBox device.</div>
        ) : (
          <label className={`flex items-center gap-2 text-[11px] ${canTarget ? 'text-neutral-200' : 'text-neutral-500'}`}>
            <input type="checkbox" disabled={!canTarget} checked={form.createTarget && canTarget} onChange={set('createTarget')} />
            Create a target for {candidate.ip || 'it'} so the collector reads it
            {!candidate.ip && <span className="text-neutral-500">(no management IP known)</span>}
            {candidate.ip && !candidate.inScope && <span className="text-amber-300">({candidate.ip} is outside the allowed subnets)</span>}
          </label>
        )}
        {(s.targetExists || (form.createTarget && canTarget)) && (
          <div className="grid grid-cols-4 gap-2.5">
            {!s.targetExists && (
              <>
                <L label="TopoForge site">
                  <select className={inputCls} value={form.topoSiteId} onChange={set('topoSiteId')}>
                    <option value="">— none —</option>
                    {sites.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                  </select>
                </L>
                <L label="Driver">
                  <select className={inputCls} value={form.driver} onChange={set('driver')}>
                    {Object.entries(drivers).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                  </select>
                </L>
                <L label="Primary credential (SSH / API)">
                  <select className={inputCls} value={form.credentialId} onChange={set('credentialId')}>
                    <option value="">— none —</option>
                    {primary.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </L>
                <L label="SNMP credential">
                  <select className={inputCls} value={form.snmpCredentialId} onChange={set('snmpCredentialId')}>
                    <option value="">— none —</option>
                    {snmp.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </L>
              </>
            )}
            <label className="flex items-center gap-2 text-[11px] text-neutral-300 col-span-4">
              <input type="checkbox" checked={form.runInventory} onChange={set('runInventory')} />
              Run the inventory for it right away (interfaces, IPs and cables then come as change sets)
            </label>
          </div>
        )}
      </div>

      {error && <div className="text-[11px] text-red-300 bg-red-500/10 border border-red-500/30 rounded-lg px-2.5 py-1.5">{error}</div>}
      <div className="flex justify-end gap-2">
        <button type="button" className={btnGrey} onClick={onCancel}>Cancel</button>
        <button type="button" disabled={busy || !writeEnabled} onClick={submit} className={`${btn} bg-violet-600 hover:bg-violet-500 text-white`}>
          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <PackagePlus className="w-3.5 h-3.5" />} Create in NetBox
        </button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ tab
export default function NewDevicesTab({ credentials, status, drivers, onToast, onOpenInventory, onTargetsChanged }) {
  const [statusTab, setStatusTab] = useState('pending');
  const [data, setData] = useState({ candidates: [], counts: {} });
  const [loading, setLoading] = useState(false);
  const [category, setCategory] = useState('');
  const [query, setQuery] = useState('');
  const [openId, setOpenId] = useState(null);
  const [sites, setSites] = useState([]);
  const [writeEnabled, setWriteEnabled] = useState(false);
  const [lastCreated, setLastCreated] = useState(null);

  const load = useCallback(async (st = statusTab) => {
    setLoading(true);
    try {
      setData(await api(`/newdevices/candidates?status=${st}`));
    } catch (e) {
      onToast?.(e.message, 'error');
    } finally {
      setLoading(false);
    }
  }, [statusTab, onToast]);
  useEffect(() => {
    load(statusTab);
  }, [statusTab, load]);
  useEffect(() => {
    apiFetch('/sites').then((r) => r.json()).then((s) => setSites(Array.isArray(s) ? s : [])).catch(() => {});
    api('/policies').then((p) => setWriteEnabled(p.writeEnabled)).catch(() => {});
  }, []);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return data.candidates.filter((c) => (!category || c.category === category) &&
      (!q || [c.name, c.ip, c.model, c.serial, c.foundVia, c.vendor].some((v) => String(v || '').toLowerCase().includes(q))));
  }, [data, category, query]);
  const catCounts = useMemo(() => {
    const m = {};
    for (const c of data.candidates) m[c.category] = (m[c.category] || 0) + 1;
    return m;
  }, [data]);

  // a filter on a category that has no rows left (e.g. after ignoring the last one) shows everything again
  useEffect(() => {
    if (category && !catCounts[category]) setCategory('');
  }, [category, catCounts]);

  const act = async (c, action) => {
    try {
      const r = await api(`/newdevices/candidates/${c.id}/${action}`, { method: 'POST' });
      if (action === 'probe') onToast?.(r.warning || `Probing ${c.ip} with SNMP…`, r.warning ? 'error' : 'success');
      load();
    } catch (e) {
      onToast?.(e.message, 'error');
    }
  };

  return (
    <div className="space-y-3">
      <p className="text-[11px] text-neutral-400">
        Devices that are not in NetBox yet: LLDP/CDP neighbours of your targets, addresses that answer a subnet sweep, and targets that match no NetBox device.
        Nothing is created until you press <b>Create in NetBox</b> on a row.
      </p>
      <ScopePanel sites={sites} credentials={credentials} status={status} onToast={onToast} onSweepDone={() => load()} />

      {lastCreated && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-100" data-testid="created-banner">
          <CheckCircle2 className="w-4 h-4 text-emerald-300" />
          <span className="flex-1">{lastCreated.notes.join(' · ')}</span>
          {lastCreated.runId && <button type="button" className={btnGrey} onClick={() => onOpenInventory?.(lastCreated.runId)}>Open inventory</button>}
          <button type="button" onClick={() => setLastCreated(null)} className="p-0.5 opacity-70 hover:opacity-100"><X className="w-3.5 h-3.5" /></button>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {STATUS_TABS.map(([k, label]) => (
          <button key={k} type="button" onClick={() => { setStatusTab(k); setOpenId(null); }}
            className={`px-2.5 py-1 rounded-lg border text-[11px] ${statusTab === k ? 'border-violet-500/60 bg-violet-500/15 text-white' : 'border-neutral-800 text-neutral-400 hover:text-neutral-200'}`}>
            {label} {data.counts[k] ? `(${data.counts[k]})` : ''}
          </button>
        ))}
        <span className="w-px h-5 bg-neutral-800 mx-1" />
        {Object.entries(CATEGORY_LABELS).filter(([k]) => catCounts[k]).map(([k, label]) => (
          <button key={k} type="button" onClick={() => setCategory(category === k ? '' : k)}
            className={`px-2 py-1 rounded-lg border text-[11px] ${category === k ? 'border-sky-500/60 bg-sky-500/15 text-sky-100' : 'border-neutral-800 text-neutral-400 hover:text-neutral-200'}`}>
            {label} {catCounts[k]}
          </button>
        ))}
        <div className="relative ml-auto w-56">
          <Search className="w-3.5 h-3.5 absolute left-2.5 top-2 text-neutral-500" />
          <input className={`${inputCls} pl-8`} placeholder="Filter name, IP, model…" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        <button type="button" className={btnGrey} onClick={() => load()} title="Refresh">{loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}</button>
      </div>

      {rows.length === 0 && (
        <div className="text-xs text-neutral-500 py-8 text-center">
          {statusTab === 'pending'
            ? 'Nothing waiting. Run an inventory (neighbours of linked targets are listed after each run) or sweep an allowed subnet.'
            : 'Nothing here.'}
        </div>
      )}

      {rows.length > 0 && (
        <div className="rounded-xl border border-neutral-800 overflow-hidden">
          <table className="w-full text-[11px]">
            <thead className="bg-[#1b1b1e] text-neutral-500 text-left">
              <tr>
                <th className="font-normal px-3 py-2">Device</th>
                <th className="font-normal py-2 pr-2">Kind</th>
                <th className="font-normal py-2 pr-2">Model / serial</th>
                <th className="font-normal py-2 pr-2">Found via</th>
                <th className="font-normal py-2 pr-2">Last seen</th>
                <th className="font-normal py-2 pr-3 text-right" />
              </tr>
            </thead>
            <tbody>
              {rows.map((c) => (
                <React.Fragment key={c.id}>
                  <tr className={`border-t border-neutral-800 align-top ${openId === c.id ? 'bg-violet-500/5' : ''}`} data-testid="candidate-row">
                    <td className="px-3 py-2">
                      <div className="text-white font-medium">{c.name || <span className="text-neutral-500">(no name)</span>}</div>
                      <div className="flex items-center gap-1.5 mt-0.5">
                        <span className="font-mono text-neutral-400">{c.ip || 'no IP'}</span>
                        {c.ip && (c.inScope
                          ? <span className="px-1 rounded border border-emerald-500/30 text-emerald-300 text-[10px]" title={`inside ${c.subnet}`}>in scope</span>
                          : <span className="px-1 rounded border border-neutral-700 text-neutral-500 text-[10px]" title="Outside the allowed subnets: no target, no probe">outside scope</span>)}
                      </div>
                    </td>
                    <td className="py-2 pr-2">
                      <div className="text-neutral-200">{CATEGORY_LABELS[c.category] || c.category}</div>
                      <div className="text-neutral-500">{[c.vendor, c.platform].filter(Boolean).join(' · ') || '–'}</div>
                    </td>
                    <td className="py-2 pr-2 font-mono">
                      <div className="text-neutral-200">{c.model || '–'}</div>
                      <div className="text-neutral-500">{c.serial || ''}</div>
                    </td>
                    <td className="py-2 pr-2 text-neutral-400">
                      <span className="px-1 mr-1 rounded bg-neutral-800 text-neutral-300 text-[10px]">{SOURCE_LABELS[c.source]}</span>
                      {c.foundVia}
                      {c.source === 'neighbor' && <span className="text-neutral-600"> · hop {c.depth}</span>}
                      {c.result && <div className={c.status === 'failed' ? 'text-red-300' : 'text-emerald-300/90'}>{c.result}</div>}
                    </td>
                    <td className="py-2 pr-2 text-neutral-500">{timeAgo(c.lastSeen)}{c.seenCount > 1 ? ` · ${c.seenCount}×` : ''}</td>
                    <td className="py-2 pr-3">
                      <div className="flex justify-end gap-1">
                        {['pending', 'failed'].includes(c.status) && (
                          <>
                            <button type="button" className={`${btn} bg-violet-600/20 border border-violet-500/40 text-violet-100 hover:bg-violet-600/30`} onClick={() => setOpenId(openId === c.id ? null : c.id)}>
                              <PackagePlus className="w-3.5 h-3.5" /> Create in NetBox
                            </button>
                            {c.ip && c.inScope && <button type="button" title="Ask it with SNMP (name, model)" className={btnGrey} onClick={() => act(c, 'probe')}><Network className="w-3.5 h-3.5" /></button>}
                            <button type="button" title="Ignore: never list it again" className={btnGrey} onClick={() => act(c, 'ignore')}><Ban className="w-3.5 h-3.5" /></button>
                          </>
                        )}
                        {c.status === 'ignored' && <button type="button" className={btnGrey} onClick={() => act(c, 'unignore')}><Undo2 className="w-3.5 h-3.5" /> Back to inbox</button>}
                        {c.status === 'created' && c.netboxDeviceId && <span className="text-emerald-300">NetBox #{c.netboxDeviceId}</span>}
                      </div>
                    </td>
                  </tr>
                  {openId === c.id && (
                    <tr>
                      <td colSpan={6} className="p-0">
                        <ApproveForm
                          candidate={c}
                          credentials={credentials}
                          sites={sites}
                          drivers={drivers}
                          writeEnabled={writeEnabled}
                          onToast={onToast}
                          onCancel={() => setOpenId(null)}
                          onDone={(r) => {
                            setOpenId(null);
                            setLastCreated(r);
                            onTargetsChanged?.();
                            load();
                          }}
                        />
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {statusTab === 'pending' && rows.some((c) => !c.ip) && (
        <p className="text-[10px] text-neutral-500 flex items-center gap-1"><AlertTriangle className="w-3 h-3" /> Rows without an IP can be created in NetBox, but get no target until their management IP is known.</p>
      )}
    </div>
  );
}
