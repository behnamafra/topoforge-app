import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Radar,
  X,
  KeyRound,
  Server,
  Plus,
  Trash2,
  Pencil,
  Play,
  Loader2,
  CheckCircle2,
  AlertTriangle,
  Download,
  Save,
  ShieldCheck,
  ClipboardList,
  GitPullRequestArrow,
  Link2,
  Search,
  PackagePlus,
  Check,
  Wand2,
  ChevronDown,
  ChevronRight,
  CalendarClock,
  Bell,
  FileCode2
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import InventoryTab from './InventoryTab';
import ChangesTab from './ChangesTab';
import NewDevicesTab from './NewDevicesTab';
import SchedulesTab from './SchedulesTab';
import AlertsTab from './AlertsTab';
import ConfigsTab from './ConfigsTab';

const KIND_LABELS = { ssh: 'SSH', snmp_v2c: 'SNMP v2c', snmp_v3: 'SNMP v3', api_token: 'API token' };
const DRIVER_LABELS = {
  auto: 'Auto (via SNMP)',
  snmp: 'SNMP only',
  ios: 'Cisco IOS / IOS-XE',
  nxos: 'Cisco NX-OS',
  junos: 'Juniper Junos',
  fortigate: 'FortiGate (REST API)'
};
const SECRET_FIELDS = {
  ssh: [['password', 'Password'], ['enable_secret', 'Enable secret (optional)']],
  snmp_v2c: [['community', 'Community']],
  snmp_v3: [['auth_key', 'Auth key'], ['priv_key', 'Priv key']],
  api_token: [['token', 'API token']]
};
const DEFAULT_PORTS = { ssh: 22, snmp_v2c: 161, snmp_v3: 161, api_token: 443 };

const inputCls =
  'w-full px-2.5 py-1.5 rounded-lg bg-[#1b1b1e] border border-neutral-700 text-xs text-neutral-100 focus:outline-none focus:border-violet-500';
const btnCls = 'flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-50';

async function api(path, options = {}) {
  const resp = await apiFetch(`/discovery${path}`, {
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

const timeAgo = (ts) => {
  if (!ts) return 'never';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};

// ------------------------------------------------------------------ credentials
function CredentialForm({ initial, onSaved, onCancel, onToast }) {
  const editing = Boolean(initial?.id);
  const [kind, setKind] = useState(initial?.kind || 'ssh');
  const [name, setName] = useState(initial?.name || '');
  const [username, setUsername] = useState(initial?.username || '');
  const [params, setParams] = useState(initial?.params || {});
  const [secret, setSecret] = useState({});
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true);
    try {
      const body = { kind, name, username, params, secret };
      const saved = editing
        ? await api(`/credentials/${initial.id}`, { method: 'PUT', body })
        : await api('/credentials', { method: 'POST', body });
      onToast?.(`Credential "${saved.name}" saved`, 'success');
      onSaved(saved);
    } catch (err) {
      onToast?.(err.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const needsUser = kind === 'ssh' || kind === 'snmp_v3';
  return (
    <div className="p-3.5 rounded-xl bg-[#1e1e22] border border-violet-500/30 space-y-2.5">
      <div className="grid grid-cols-2 gap-2.5">
        <label className="text-[11px] text-neutral-400 space-y-1">
          <span>Name</span>
          <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. core-ssh-readonly" />
        </label>
        <label className="text-[11px] text-neutral-400 space-y-1">
          <span>Type</span>
          <select className={inputCls} value={kind} disabled={editing} onChange={(e) => { setKind(e.target.value); setParams({}); setSecret({}); }}>
            {Object.entries(KIND_LABELS).map(([k, l]) => (
              <option key={k} value={k}>{l}</option>
            ))}
          </select>
        </label>
        {needsUser && (
          <label className="text-[11px] text-neutral-400 space-y-1">
            <span>{kind === 'ssh' ? 'Username' : 'SNMPv3 user'}</span>
            <input className={inputCls} value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" />
          </label>
        )}
        <label className="text-[11px] text-neutral-400 space-y-1">
          <span>Port</span>
          <input
            className={inputCls}
            type="number"
            value={params.port ?? ''}
            placeholder={String(DEFAULT_PORTS[kind])}
            onChange={(e) => setParams({ ...params, port: e.target.value ? Number(e.target.value) : undefined })}
          />
        </label>
        {kind === 'snmp_v3' && (
          <>
            <label className="text-[11px] text-neutral-400 space-y-1">
              <span>Auth protocol</span>
              <select className={inputCls} value={params.auth_protocol || 'sha'} onChange={(e) => setParams({ ...params, auth_protocol: e.target.value })}>
                {['md5', 'sha', 'sha224', 'sha256', 'sha384', 'sha512', 'none'].map((p) => <option key={p}>{p}</option>)}
              </select>
            </label>
            <label className="text-[11px] text-neutral-400 space-y-1">
              <span>Priv protocol</span>
              <select className={inputCls} value={params.priv_protocol || 'aes'} onChange={(e) => setParams({ ...params, priv_protocol: e.target.value })}>
                {['des', 'aes', 'aes192', 'aes256', 'none'].map((p) => <option key={p}>{p}</option>)}
              </select>
            </label>
          </>
        )}
        {kind === 'api_token' && (
          <label className="text-[11px] text-neutral-400 flex items-center gap-2 pt-5">
            <input type="checkbox" checked={Boolean(params.verify_tls)} onChange={(e) => setParams({ ...params, verify_tls: e.target.checked })} />
            <span>Verify TLS certificate</span>
          </label>
        )}
        {SECRET_FIELDS[kind].map(([field, label]) => (
          <label key={field} className="text-[11px] text-neutral-400 space-y-1">
            <span>
              {label}
              {editing && initial?.secretsSet?.[field] && <span className="ml-1 text-emerald-400">(set - leave empty to keep)</span>}
            </span>
            <input
              className={inputCls}
              type="password"
              autoComplete="new-password"
              value={secret[field] || ''}
              onChange={(e) => setSecret({ ...secret, [field]: e.target.value })}
            />
          </label>
        ))}
      </div>
      <div className="flex items-center justify-between pt-1">
        <p className="text-[10px] text-neutral-500 flex items-center gap-1">
          <ShieldCheck className="w-3 h-3 text-emerald-500" /> Encrypted at rest. Secrets are never sent back to the browser.
        </p>
        <div className="flex gap-2">
          <button type="button" onClick={onCancel} className={`${btnCls} text-neutral-300 hover:bg-neutral-800`}>Cancel</button>
          <button type="button" disabled={busy} onClick={save} className={`${btnCls} bg-violet-600 hover:bg-violet-500 text-white`}>
            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />} Save
          </button>
        </div>
      </div>
    </div>
  );
}

function CredentialsTab({ credentials, reload, onToast }) {
  const [editing, setEditing] = useState(null); // null | {} (new) | credential

  const remove = async (c) => {
    if (!window.confirm(`Delete credential "${c.name}"?`)) return;
    try {
      await api(`/credentials/${c.id}`, { method: 'DELETE' });
      onToast?.(`Deleted "${c.name}"`, 'success');
      reload();
    } catch (err) {
      onToast?.(err.message, 'error');
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex justify-between items-center">
        <p className="text-[11px] text-neutral-400">Reusable credential profiles. Assign one primary (SSH / API) and one SNMP credential per target.</p>
        {!editing && (
          <button type="button" onClick={() => setEditing({})} className={`${btnCls} bg-violet-600/20 border border-violet-500/40 text-violet-200 hover:bg-violet-600/30`}>
            <Plus className="w-3.5 h-3.5" /> New credential
          </button>
        )}
      </div>
      {editing && (
        <CredentialForm
          initial={editing.id ? editing : null}
          onToast={onToast}
          onCancel={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            reload();
          }}
        />
      )}
      {credentials.length === 0 && !editing && <div className="text-xs text-neutral-500 py-8 text-center">No credentials yet.</div>}
      {credentials.map((c) => (
        <div key={c.id} className="p-3 rounded-xl bg-[#202024] border border-neutral-800 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <KeyRound className="w-3.5 h-3.5 text-violet-400" />
              <span className="text-xs font-semibold text-white">{c.name}</span>
              <span className="px-1.5 py-0.5 rounded bg-neutral-800 border border-neutral-700 text-[10px] text-neutral-300">{KIND_LABELS[c.kind]}</span>
            </div>
            <div className="text-[11px] text-neutral-400 mt-1">
              {c.username && <span className="mr-3">user: <span className="font-mono text-neutral-300">{c.username}</span></span>}
              {c.params?.port && <span className="mr-3">port {c.params.port}</span>}
              {Object.entries(c.secretsSet || {}).map(([f, set]) => (
                <span key={f} className={`mr-2 ${set ? 'text-emerald-400' : 'text-neutral-600'}`}>{f} {set ? '✓' : '–'}</span>
              ))}
              <span className="text-neutral-500">· used by {c.usedBy} target(s)</span>
            </div>
          </div>
          <div className="flex gap-1">
            <button type="button" title="Edit" onClick={() => setEditing(c)} className="p-1.5 rounded-lg text-neutral-400 hover:text-white hover:bg-neutral-800"><Pencil className="w-3.5 h-3.5" /></button>
            <button type="button" title="Delete" onClick={() => remove(c)} className="p-1.5 rounded-lg text-neutral-400 hover:text-red-400 hover:bg-neutral-800"><Trash2 className="w-3.5 h-3.5" /></button>
          </div>
        </div>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ targets
/** Pick the NetBox device a target belongs to: search by name, serial, IP or ID. */
function NetboxDevicePicker({ value, onChange, defaultQuery }) {
  const [label, setLabel] = useState(null);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  // show the name of the linked device
  useEffect(() => {
    let alive = true;
    if (!value) { setLabel(null); return undefined; }
    if (label && label.id === Number(value)) return undefined;
    api(`/netbox-devices?q=${encodeURIComponent(String(value))}`)
      .then((r) => { if (alive) setLabel(r[0] || { id: Number(value), name: `#${value}`, missing: true }); })
      .catch(() => { if (alive) setLabel({ id: Number(value), name: `#${value}` }); });
    return () => { alive = false; };
  }, [value]); // eslint-disable-line react-hooks/exhaustive-deps

  const search = async (q) => {
    const text = String(q ?? query).trim();
    if (!text) return;
    setBusy(true);
    setError('');
    try {
      setResults(await api(`/netbox-devices?q=${encodeURIComponent(text)}`));
    } catch (e) {
      setError(e.message);
      setResults(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="col-span-3 rounded-lg border border-neutral-800 bg-[#18181b] p-2.5 space-y-2" data-testid="netbox-picker">
      <div className="flex items-center gap-2 text-[11px] text-neutral-400">
        <Link2 className="w-3.5 h-3.5" /> NetBox device
        {value ? (
          <span className={`px-1.5 py-0.5 rounded border text-[11px] ${label?.missing ? 'border-red-500/40 text-red-300' : 'border-emerald-500/40 text-emerald-200 bg-emerald-500/10'}`}>
            {label ? `${label.name} (#${label.id})${label.site ? ` · ${label.site}` : ''}${label.missing ? ' · not found in NetBox' : ''}` : `#${value}`}
          </span>
        ) : (
          <span className="px-1.5 py-0.5 rounded border border-sky-500/40 text-sky-300 text-[11px]">not linked: Inventory cannot compare this target</span>
        )}
        {value && <button type="button" onClick={() => onChange(null)} className="text-neutral-500 hover:text-red-300 text-[11px] underline">unlink</button>}
      </div>
      <div className="flex gap-2">
        <input
          className={inputCls}
          value={query}
          placeholder={`Search NetBox: name, serial, IP or #ID${defaultQuery ? ` (e.g. ${defaultQuery})` : ''}`}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); search(); } }}
        />
        <button type="button" disabled={busy} onClick={() => search(query || defaultQuery)} className={`${btnCls} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700 shrink-0`}>
          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />} Search
        </button>
      </div>
      {error && <div className="text-[11px] text-red-300">{error}</div>}
      {results && results.length === 0 && <div className="text-[11px] text-neutral-500">No NetBox device found.</div>}
      {results && results.length > 0 && (
        <div className="max-h-44 overflow-y-auto rounded border border-neutral-800 divide-y divide-neutral-800">
          {results.map((d) => (
            <button
              type="button"
              key={d.id}
              onClick={() => { onChange(d.id); setLabel(d); setResults(null); setQuery(''); }}
              className={`w-full text-left px-2.5 py-1.5 text-[11px] hover:bg-neutral-800 ${Number(value) === d.id ? 'bg-emerald-500/10' : ''}`}
            >
              <span className="text-white font-medium">{d.name}</span>
              <span className="text-neutral-500"> #{d.id}{d.site ? ` · ${d.site}` : ''}{d.model ? ` · ${d.model}` : ''}{d.primaryIp ? ` · ${d.primaryIp}` : ''}{d.serial ? ` · SN ${d.serial}` : ''}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function TargetForm({ initial, credentials, onSaved, onCancel, onToast }) {
  const [form, setForm] = useState({
    name: initial?.name || '',
    mgmtIp: initial?.mgmtIp || '',
    driver: initial?.driver || 'auto',
    credentialId: initial?.credentialId || '',
    snmpCredentialId: initial?.snmpCredentialId || '',
    enabled: initial?.enabled !== false,
    netboxDeviceId: initial?.netboxDeviceId || null
  });
  const [busy, setBusy] = useState(false);
  const primary = credentials.filter((c) => c.kind === 'ssh' || c.kind === 'api_token');
  const snmp = credentials.filter((c) => c.kind.startsWith('snmp'));

  const save = async () => {
    setBusy(true);
    try {
      const saved = initial?.id
        ? await api(`/targets/${initial.id}`, { method: 'PUT', body: form })
        : await api('/targets', { method: 'POST', body: form });
      onToast?.(`Target "${saved.name}" saved`, 'success');
      onSaved(saved);
    } catch (err) {
      onToast?.(err.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });

  return (
    <div className="p-3.5 rounded-xl bg-[#1e1e22] border border-violet-500/30 space-y-2.5">
      <div className="grid grid-cols-3 gap-2.5">
        <label className="text-[11px] text-neutral-400 space-y-1"><span>Name</span><input className={inputCls} value={form.name} onChange={set('name')} /></label>
        <label className="text-[11px] text-neutral-400 space-y-1"><span>Management IP</span><input className={inputCls} value={form.mgmtIp} onChange={set('mgmtIp')} placeholder="10.10.1.1" /></label>
        <label className="text-[11px] text-neutral-400 space-y-1">
          <span>Driver</span>
          <select className={inputCls} value={form.driver} onChange={set('driver')}>
            {Object.entries(DRIVER_LABELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </label>
        <label className="text-[11px] text-neutral-400 space-y-1">
          <span>Primary credential (SSH / API)</span>
          <select className={inputCls} value={form.credentialId} onChange={set('credentialId')}>
            <option value="">— none —</option>
            {primary.map((c) => <option key={c.id} value={c.id}>{c.name} ({KIND_LABELS[c.kind]})</option>)}
          </select>
        </label>
        <label className="text-[11px] text-neutral-400 space-y-1">
          <span>SNMP credential</span>
          <select className={inputCls} value={form.snmpCredentialId} onChange={set('snmpCredentialId')}>
            <option value="">— none —</option>
            {snmp.map((c) => <option key={c.id} value={c.id}>{c.name} ({KIND_LABELS[c.kind]})</option>)}
          </select>
        </label>
        <label className="text-[11px] text-neutral-400 flex items-center gap-2 pt-5">
          <input type="checkbox" checked={form.enabled} onChange={set('enabled')} /> <span>Enabled</span>
        </label>
        <NetboxDevicePicker value={form.netboxDeviceId} defaultQuery={form.name || form.mgmtIp} onChange={(id) => setForm((f) => ({ ...f, netboxDeviceId: id }))} />
      </div>
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} className={`${btnCls} text-neutral-300 hover:bg-neutral-800`}>Cancel</button>
        <button type="button" disabled={busy} onClick={save} className={`${btnCls} bg-violet-600 hover:bg-violet-500 text-white`}>
          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />} Save
        </button>
      </div>
    </div>
  );
}

function ProbeResult({ job }) {
  if (!job) return null;
  if (job.status === 'failed') {
    return <div className="mt-2 text-[11px] text-red-300 bg-red-500/10 border border-red-500/30 rounded-lg px-2.5 py-1.5">{job.error}</div>;
  }
  const r = job.result;
  if (job.status !== 'done' || !r) return null;
  const d = r.device || {};
  return (
    <div className="mt-2 text-[11px] bg-emerald-500/10 border border-emerald-500/30 rounded-lg px-2.5 py-1.5 space-y-0.5">
      <div className="text-emerald-200">
        <span className="font-semibold">{d.hostname || '(no hostname)'}</span>
        {d.vendor && <span className="ml-2">{d.vendor}</span>}
        {d.platform && <span className="ml-1 text-emerald-300/80">({d.platform})</span>}
        {d.os_version && <span className="ml-2 font-mono">v{d.os_version}</span>}
        {d.model && <span className="ml-2">{d.model}</span>}
        {d.serial && <span className="ml-2 font-mono">SN {d.serial}</span>}
        <span className="ml-2 text-neutral-400">via {r.driver} · {r.duration_ms} ms</span>
      </div>
      {(r.warnings || []).map((w) => <div key={w} className="text-amber-300">⚠ {w}</div>)}
    </div>
  );
}

/** 8.2.0: credentials and driver by brand, and the preview of what they change on the targets */
function BrandRules({ credentials, activeSite, onToast, reload }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState(null);
  const [draft, setDraft] = useState(null);
  const [preview, setPreview] = useState(null);
  const [pick, setPick] = useState({});
  const [busy, setBusy] = useState(false);
  const [scope, setScope] = useState('site');

  useEffect(() => {
    api('/credential-rules').then((d) => { setData(d); setDraft(d); }).catch((e) => onToast?.(e.message, 'error'));
  }, [onToast]);
  if (!data || !draft) return null;
  const dirty = JSON.stringify(data) !== JSON.stringify(draft);
  const ruleCount = Object.values(data.rules).filter((r) => r.credentialId || r.snmpCredentialId).length;
  const setRule = (d, k, v) => setDraft({ ...draft, rules: { ...draft.rules, [d]: { ...draft.rules[d], [k]: v || null } } });
  const save = async () => {
    setBusy(true);
    try {
      const d = await api('/credential-rules', { method: 'PUT', body: { rules: draft.rules, applyOnImport: draft.applyOnImport } });
      setData(d);
      setDraft(d);
      onToast?.('Brand rules saved', 'success');
    } catch (e) {
      onToast?.(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const loadPreview = async () => {
    setBusy(true);
    try {
      const p = await api('/credential-rules/plan', { method: 'POST', body: { siteId: scope === 'site' && activeSite ? activeSite.id : null } });
      setPreview(p);
      setPick(Object.fromEntries(p.rows.filter((x) => x.changes.length && !x.problem).map((x) => [x.targetId, true])));
    } catch (e) {
      onToast?.(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const applyPicked = async () => {
    const ids = Object.keys(pick).filter((k) => pick[k]);
    if (!ids.length) return;
    setBusy(true);
    try {
      const r = await api('/credential-rules/apply', { method: 'POST', body: { targetIds: ids } });
      onToast?.(`${r.changed} target(s) updated${r.errors.length ? ` · ${r.errors.length} error(s)` : ''}`, r.errors.length ? 'error' : 'success');
      if (r.errors.length) onToast?.(r.errors.slice(0, 3).join(' | '), 'error');
      setPreview(null);
      reload();
    } catch (e) {
      onToast?.(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const credOptions = (kind) => credentials.filter((c) => (kind === 'snmp' ? c.kind.startsWith('snmp') : c.kind === kind));
  const show = (o) => `${DRIVER_LABELS[o.driver] || o.driver}${o.credentialName ? ` · ${o.credentialName}` : ''}${o.snmpCredentialName ? ` · ${o.snmpCredentialName}` : ''}`;

  return (
    <div className="rounded-xl bg-[#1e1e22] border border-neutral-800" data-testid="brand-rules">
      <button type="button" onClick={() => setOpen(!open)} className="w-full flex items-center gap-2 px-3 py-2.5 text-xs text-neutral-200">
        {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        <KeyRound className="w-3.5 h-3.5 text-neutral-400" /> Credentials by brand
        <span className="ml-auto text-[10px] text-neutral-400">{ruleCount ? `${ruleCount} brand rule(s)` : <span className="text-amber-300">no rules: every target uses the credential given to it</span>}</span>
      </button>
      {open && (
        <div className="px-3 pb-3 space-y-3 text-xs">
          <p className="text-[11px] text-neutral-400">
            The brand of a target comes from its NetBox device (platform, else manufacturer and model), else from what the collector read.
            FortiGates are read through the REST API (API token); Cisco and Juniper through SSH.
          </p>
          <table className="w-full text-[11px]">
            <thead className="text-neutral-500 text-left"><tr><th className="font-normal py-1">Brand / driver</th><th className="font-normal">Primary credential</th><th className="font-normal">SNMP credential</th></tr></thead>
            <tbody>
              {Object.keys(draft.rules).map((d) => (
                <tr key={d} className="border-t border-neutral-800">
                  <td className="py-1.5 pr-2 text-neutral-200">{data.labels[d]}</td>
                  <td className="py-1.5 pr-2">
                    <select className={inputCls} value={draft.rules[d].credentialId || ''} onChange={(e) => setRule(d, 'credentialId', e.target.value)} data-testid={`rule-${d}-primary`}>
                      <option value="">— keep the target's —</option>
                      {credOptions(data.primaryKind[d]).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </select>
                    {!credOptions(data.primaryKind[d]).length && <div className="text-[10px] text-amber-300 mt-0.5">No {data.primaryKind[d] === 'ssh' ? 'SSH' : 'API token'} credential yet (Credentials tab)</div>}
                  </td>
                  <td className="py-1.5">
                    <select className={inputCls} value={draft.rules[d].snmpCredentialId || ''} onChange={(e) => setRule(d, 'snmpCredentialId', e.target.value)}>
                      <option value="">— keep the target's —</option>
                      {credOptions('snmp').map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-2 text-[11px] text-neutral-300">
              <input type="checkbox" checked={draft.applyOnImport} onChange={(e) => setDraft({ ...draft, applyOnImport: e.target.checked })} /> Use these rules when importing a site
            </label>
            <button type="button" className={`${btnCls} bg-violet-600 hover:bg-violet-500 text-white ml-auto`} disabled={!dirty || busy} onClick={save}><Save className="w-3.5 h-3.5" /> Save rules</button>
            <select className={`${inputCls} !w-auto`} value={scope} onChange={(e) => setScope(e.target.value)}>
              {activeSite && <option value="site">Targets of {activeSite.name}</option>}
              <option value="all">All targets</option>
            </select>
            <button type="button" className={`${btnCls} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`} disabled={dirty || busy} title={dirty ? 'Save the rules first' : ''} onClick={loadPreview}>
              {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Wand2 className="w-3.5 h-3.5" />} Preview on targets
            </button>
          </div>
          {preview && (
            <div className="rounded-lg border border-neutral-800" data-testid="rules-preview">
              {preview.netboxError && <div className="px-3 py-2 text-[11px] text-amber-300">NetBox could not be read ({preview.netboxError}); brands come only from what the collector read.</div>}
              <table className="w-full text-[11px]">
                <thead className="text-neutral-500 text-left bg-[#1b1b1e]"><tr><th className="w-8" /><th className="font-normal py-1.5">Target</th><th className="font-normal">Brand</th><th className="font-normal">Now</th><th className="font-normal">After</th></tr></thead>
                <tbody>
                  {preview.rows.map((x) => (
                    <tr key={x.targetId} className="border-t border-neutral-800 align-top" data-testid="rules-row">
                      <td className="py-1.5 pl-2"><input type="checkbox" disabled={!x.changes.length} checked={Boolean(pick[x.targetId])} onChange={(e) => setPick({ ...pick, [x.targetId]: e.target.checked })} /></td>
                      <td className="py-1.5 pr-2"><div className="text-neutral-100">{x.name}</div><div className="text-neutral-500 font-mono">{x.mgmtIp}</div></td>
                      <td className="py-1.5 pr-2 text-neutral-300">{x.brand || '–'}<div className="text-neutral-500">{x.detected ? `→ ${DRIVER_LABELS[x.detected]} (${x.by})` : x.by}</div></td>
                      <td className="py-1.5 pr-2 text-neutral-400">{show(x.from)}</td>
                      <td className="py-1.5 pr-2">
                        {x.changes.length ? <span className="text-emerald-300">{show(x.to)}</span> : <span className="text-neutral-500">no change</span>}
                        {x.problem && <div className="text-amber-300">{x.problem}</div>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="flex justify-end gap-2 px-3 py-2 border-t border-neutral-800">
                <button type="button" className={`${btnCls} text-neutral-300 hover:bg-neutral-800`} onClick={() => setPreview(null)}>Close</button>
                <button type="button" className={`${btnCls} bg-violet-600 hover:bg-violet-500 text-white`} disabled={busy || !Object.values(pick).some(Boolean)} onClick={applyPicked}>
                  <Check className="w-3.5 h-3.5" /> Apply to {Object.values(pick).filter(Boolean).length} target(s)
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function TargetsTab({ targets, credentials, activeSite, reload, onToast }) {
  const [editing, setEditing] = useState(null);
  const [probing, setProbing] = useState({}); // targetId -> job
  const [importing, setImporting] = useState(false);
  const [importCreds, setImportCreds] = useState({ credentialId: '', snmpCredentialId: '', driver: 'auto' });
  const pollers = useRef({});

  useEffect(() => () => Object.values(pollers.current).forEach(clearTimeout), []);

  const poll = useCallback(
    (targetId, jobId, startedAt) => {
      pollers.current[targetId] = setTimeout(async () => {
        try {
          const job = await api(`/jobs/${jobId}`);
          setProbing((p) => ({ ...p, [targetId]: job }));
          if (job.status === 'queued' || job.status === 'running') {
            if (Date.now() - startedAt > 120000) {
              setProbing((p) => ({ ...p, [targetId]: { ...job, status: 'failed', error: 'No collector picked up the job (is topoforge-collector running?)' } }));
              return;
            }
            poll(targetId, jobId, startedAt);
          } else {
            reload();
          }
        } catch (err) {
          onToast?.(err.message, 'error');
        }
      }, 700);
    },
    [reload, onToast]
  );

  const probe = async (t) => {
    try {
      const job = await api(`/targets/${t.id}/probe`, { method: 'POST' });
      setProbing((p) => ({ ...p, [t.id]: job }));
      poll(t.id, job.id, Date.now());
    } catch (err) {
      onToast?.(err.message, 'error');
    }
  };

  const remove = async (t) => {
    if (!window.confirm(`Remove target "${t.name}"? (Only the discovery target; nothing changes in NetBox.)`)) return;
    try {
      await api(`/targets/${t.id}`, { method: 'DELETE' });
      reload();
    } catch (err) {
      onToast?.(err.message, 'error');
    }
  };

  const importSite = async () => {
    try {
      const r = await api(`/targets/import-site/${activeSite.id}`, { method: 'POST', body: importCreds });
      onToast?.(`Imported ${r.created} target(s) from ${r.site}${r.ruled ? `, driver and credentials of ${r.ruled} set by brand` : ''}${r.linked ? `, linked ${r.linked} existing target(s) to NetBox` : ''}${r.skipped ? `, ${r.skipped} already existed` : ''}`, 'success');
      if (r.errors?.length) onToast?.(r.errors.slice(0, 3).join(' | '), 'error');
      setImporting(false);
      reload();
    } catch (err) {
      onToast?.(err.message, 'error');
    }
  };

  const credName = (id) => credentials.find((c) => c.id === id)?.name;
  const isBusy = (j) => j && (j.status === 'queued' || j.status === 'running');

  return (
    <div className="space-y-3">
      <div className="flex justify-between items-center gap-2">
        <p className="text-[11px] text-neutral-400">Devices the collector talks to. <span className="text-neutral-500">Test</span> checks every assigned credential.</p>
        <div className="flex gap-2 shrink-0">
          {activeSite && !importing && (
            <button type="button" onClick={() => setImporting(true)} className={`${btnCls} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`}>
              <Download className="w-3.5 h-3.5" /> Import “{activeSite.name}”
            </button>
          )}
          {!editing && (
            <button type="button" onClick={() => setEditing({})} className={`${btnCls} bg-violet-600/20 border border-violet-500/40 text-violet-200 hover:bg-violet-600/30`}>
              <Plus className="w-3.5 h-3.5" /> New target
            </button>
          )}
        </div>
      </div>

      <BrandRules credentials={credentials} activeSite={activeSite} onToast={onToast} reload={reload} />

      {importing && (
        <div className="p-3.5 rounded-xl bg-[#1e1e22] border border-sky-500/30 space-y-2.5">
          <p className="text-[11px] text-neutral-300">Create a target for every device of <b>{activeSite.name}</b> that has a NetBox primary IP, using these defaults (the brand rules, when set, then choose driver and credentials per device):</p>
          <div className="grid grid-cols-3 gap-2.5">
            <select className={inputCls} value={importCreds.driver} onChange={(e) => setImportCreds({ ...importCreds, driver: e.target.value })}>
              {Object.entries(DRIVER_LABELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
            <select className={inputCls} value={importCreds.credentialId} onChange={(e) => setImportCreds({ ...importCreds, credentialId: e.target.value })}>
              <option value="">Primary: none</option>
              {credentials.filter((c) => c.kind === 'ssh' || c.kind === 'api_token').map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <select className={inputCls} value={importCreds.snmpCredentialId} onChange={(e) => setImportCreds({ ...importCreds, snmpCredentialId: e.target.value })}>
              <option value="">SNMP: none</option>
              {credentials.filter((c) => c.kind.startsWith('snmp')).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setImporting(false)} className={`${btnCls} text-neutral-300 hover:bg-neutral-800`}>Cancel</button>
            <button type="button" onClick={importSite} className={`${btnCls} bg-sky-600 hover:bg-sky-500 text-white`}><Download className="w-3.5 h-3.5" /> Import</button>
          </div>
        </div>
      )}

      {editing && (
        <TargetForm
          initial={editing.id ? editing : null}
          credentials={credentials}
          onToast={onToast}
          onCancel={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            reload();
          }}
        />
      )}

      {targets.length === 0 && !editing && !importing && (
        <div className="text-xs text-neutral-500 py-8 text-center">No targets yet. Create credentials first, then import a site or add a target.</div>
      )}

      {targets.map((t) => {
        const job = probing[t.id];
        return (
          <div key={t.id} className={`p-3 rounded-xl bg-[#202024] border ${t.enabled ? 'border-neutral-800' : 'border-neutral-800 opacity-60'}`}>
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  {t.lastStatus === 'ok' ? <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" /> : t.lastStatus === 'error' ? <AlertTriangle className="w-3.5 h-3.5 text-amber-400" /> : <Server className="w-3.5 h-3.5 text-neutral-500" />}
                  <span className="text-xs font-semibold text-white">{t.name}</span>
                  <span className="font-mono text-[11px] text-neutral-300">{t.mgmtIp}</span>
                  <span className="px-1.5 py-0.5 rounded bg-neutral-800 border border-neutral-700 text-[10px] text-neutral-300">{DRIVER_LABELS[t.driver] || t.driver}</span>
                  {t.netboxDeviceId ? (
                    <span className="px-1.5 py-0.5 rounded border border-emerald-500/30 text-[10px] text-emerald-300" title="Linked NetBox device">NetBox #{t.netboxDeviceId}</span>
                  ) : (
                    <button type="button" onClick={() => setEditing(t)} className="px-1.5 py-0.5 rounded border border-sky-500/40 text-[10px] text-sky-300 hover:bg-sky-500/10" title="Inventory cannot compare a target without a NetBox device">not linked to NetBox · link</button>
                  )}
                </div>
                <div className="text-[11px] text-neutral-500 mt-1">
                  {credName(t.credentialId) ? <span className="mr-3">primary: {credName(t.credentialId)}</span> : <span className="mr-3">primary: –</span>}
                  {credName(t.snmpCredentialId) ? <span className="mr-3">snmp: {credName(t.snmpCredentialId)}</span> : <span className="mr-3">snmp: –</span>}
                  <span>last seen {timeAgo(t.lastSeenAt)}</span>
                  {t.lastStatus === 'error' && !job && <span className="ml-2 text-amber-400/90">{t.lastError}</span>}
                </div>
              </div>
              <div className="flex gap-1 shrink-0">
                <button type="button" disabled={isBusy(job)} onClick={() => probe(t)} className={`${btnCls} bg-emerald-600/20 border border-emerald-500/40 text-emerald-200 hover:bg-emerald-600/30`}>
                  {isBusy(job) ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
                  {isBusy(job) ? (job.status === 'queued' ? 'Queued' : 'Testing') : 'Test'}
                </button>
                <button type="button" title="Edit" onClick={() => setEditing(t)} className="p-1.5 rounded-lg text-neutral-400 hover:text-white hover:bg-neutral-800"><Pencil className="w-3.5 h-3.5" /></button>
                <button type="button" title="Remove" onClick={() => remove(t)} className="p-1.5 rounded-lg text-neutral-400 hover:text-red-400 hover:bg-neutral-800"><Trash2 className="w-3.5 h-3.5" /></button>
              </div>
            </div>
            <ProbeResult job={job} />
          </div>
        );
      })}
    </div>
  );
}

// ------------------------------------------------------------------ modal
export default function DiscoveryModal({ isOpen, onClose, activeSite, onToast, initialTab, initialTabKey, initialFocus }) {
  const [tab, setTab] = useState('targets');
  // opened from the activity bar: go to that tab
  useEffect(() => {
    if (isOpen && initialTab) setTab(initialTab);
  }, [isOpen, initialTab, initialTabKey]);
  const [focusChangeset, setFocusChangeset] = useState('');
  const [credentials, setCredentials] = useState([]);
  const [targets, setTargets] = useState([]);
  const [status, setStatus] = useState(null);
  const [alertSum, setAlertSum] = useState(null);

  const reload = useCallback(async () => {
    try {
      const [c, t, s] = await Promise.all([api('/credentials'), api('/targets'), api('/status')]);
      setCredentials(c);
      setTargets(t);
      setStatus(s);
    } catch (err) {
      onToast?.(err.message, 'error');
    }
  }, [onToast]);

  useEffect(() => {
    if (!isOpen) return undefined;
    reload();
    const sum = () => api('/alerts/summary').then(setAlertSum).catch(() => {});
    sum();
    const id = setInterval(() => {
      api('/status').then(setStatus).catch(() => {});
      sum();
    }, 10000);
    window.addEventListener('topoforge:alerts', sum);
    return () => {
      clearInterval(id);
      window.removeEventListener('topoforge:alerts', sum);
    };
  }, [isOpen, reload]);

  if (!isOpen) return null;
  const online = (status?.collectors || []).filter((c) => c.online);

  return (
    <div className="fixed inset-0 z-[145] bg-black/75 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="w-full max-w-6xl max-h-[90vh] bg-[#232326] border border-neutral-700/90 rounded-2xl shadow-2xl flex flex-col overflow-hidden text-neutral-200">
        <div className="px-5 py-3.5 bg-[#1b1b1e] border-b border-neutral-800 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-violet-500/15 border border-violet-500/35 flex items-center justify-center">
              <Radar className="w-5 h-5 text-violet-400" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-white tracking-wide">Device Discovery</h2>
              <p className="text-[11px] text-neutral-400">Credentials, targets, inventory, NetBox changes and new devices ·</p>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <span
              className={`flex items-center gap-1.5 px-2 py-1 rounded-lg border text-[11px] ${online.length ? 'bg-emerald-500/10 border-emerald-500/35 text-emerald-300' : 'bg-red-500/10 border-red-500/35 text-red-300'}`}
              title={online.length ? online.map((c) => `${c.id} v${c.version}`).join('\n') : 'No collector has contacted the backend in the last 30s'}
            >
              <span className={`w-2 h-2 rounded-full ${online.length ? 'bg-emerald-400' : 'bg-red-500 animate-pulse'}`} />
              {online.length ? `Collector online${online[0].version ? ` · v${online[0].version}` : ''}` : 'Collector offline'}
            </span>
            <button type="button" onClick={onClose} className="p-1.5 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-lg"><X className="w-4 h-4" /></button>
          </div>
        </div>

        <div className="px-5 pt-2.5 bg-[#1e1e22] border-b border-neutral-800 flex gap-2 shrink-0">
          {[
            ['targets', `Targets (${targets.length})`, Server],
            ['credentials', `Credentials (${credentials.length})`, KeyRound],
            ['inventory', 'Inventory', ClipboardList],
            ['changes', 'Changes', GitPullRequestArrow],
            ['newdevices', 'New devices', PackagePlus],
            ['configs', 'Configs', FileCode2],
            ['schedules', 'Schedules', CalendarClock],
            ['alerts', `Alerts${alertSum?.open ? ` (${alertSum.open})` : ''}`, Bell]
          ].map(([key, label, Icon]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className={`flex items-center gap-1.5 px-3 py-2 text-xs font-medium border-b-2 -mb-px ${tab === key ? 'border-violet-500 text-white' : 'border-transparent text-neutral-400 hover:text-neutral-200'}`}
            >
              <Icon className="w-3.5 h-3.5" /> {label}
            </button>
          ))}
        </div>

        <div className="p-5 overflow-y-auto">
          {tab === 'targets' && (
            <TargetsTab targets={targets} credentials={credentials} activeSite={activeSite} reload={reload} onToast={onToast} />
          )}
          {tab === 'credentials' && <CredentialsTab credentials={credentials} reload={reload} onToast={onToast} />}
          {tab === 'inventory' && (
            <InventoryTab
              activeSite={activeSite}
              targets={targets}
              status={status}
              onToast={onToast}
              onChangesetCreated={(id) => {
                setFocusChangeset(id);
                setTab('changes');
                reload();
              }}
            />
          )}
          {tab === 'changes' && <ChangesTab onToast={onToast} focusId={focusChangeset} />}
          {tab === 'configs' && <ConfigsTab activeSite={activeSite} status={status} onToast={onToast} focusTargetId={initialTab === 'configs' ? initialFocus : null} />}
          {tab === 'schedules' && <SchedulesTab onToast={onToast} />}
          {tab === 'alerts' && <AlertsTab onToast={onToast} onGo={setTab} />}
          {tab === 'newdevices' && (
            <NewDevicesTab
              credentials={credentials}
              status={status}
              drivers={DRIVER_LABELS}
              onToast={onToast}
              onTargetsChanged={reload}
              onOpenInventory={() => setTab('inventory')}
            />
          )}
        </div>
      </div>
    </div>
  );
}
