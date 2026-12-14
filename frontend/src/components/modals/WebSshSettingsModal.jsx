import React, { useCallback, useEffect, useState } from 'react';
import { ShieldCheck, X, Save, Trash2, RefreshCw, KeyRound, Network, Users, Info } from 'lucide-react';
import { apiFetch } from '../../api/client';

const inputCls =
  'w-full px-2.5 py-1.5 rounded-lg bg-[#1b1b1e] border border-neutral-700 text-xs text-neutral-100 focus:outline-none focus:border-emerald-500';
const btnCls = 'flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-50';

async function api(path, options = {}) {
  const resp = await apiFetch(`/webssh${path}`, {
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

const fmtDate = (ts) => (ts ? new Date(ts).toLocaleString() : '-');

const isValidCidr = (line) => {
  const [addr, prefix, extra] = line.split('/');
  if (extra !== undefined) return false;
  const v4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(addr);
  const v6 = !v4 && addr.includes(':') && /^[0-9a-fA-F:.]+$/.test(addr);
  if (!v4 && !v6) return false;
  if (prefix === undefined) return true;
  const n = Number(prefix);
  return /^\d+$/.test(prefix) && n >= 0 && n <= (v4 ? 32 : 128);
};

function AccessTab({ onToast, onSaved }) {
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const cfg = await api('/config');
      setForm({
        viewerAccess: cfg.viewerAccess,
        allowedCidrs: cfg.allowedCidrs.join('\n'),
        allowedPorts: cfg.allowedPorts.join(', '),
        maxSessionsPerUser: String(cfg.maxSessionsPerUser),
        idleTimeoutMin: String(cfg.idleTimeoutMin),
        maxSessionHours: String(cfg.maxSessionHours)
      });
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (!form) {
    return <div className="p-6 text-xs text-neutral-400">{error || 'Loading...'}</div>;
  }

  const cidrLines = form.allowedCidrs.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
  const badCidrs = cidrLines.filter((l) => !isValidCidr(l));
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));

  const save = async () => {
    setError('');
    if (badCidrs.length) {
      setError(`Invalid subnet: ${badCidrs[0]}`);
      return;
    }
    setSaving(true);
    try {
      await api('/config', {
        method: 'PUT',
        body: {
          viewerAccess: form.viewerAccess,
          allowedCidrs: cidrLines,
          allowedPorts: form.allowedPorts,
          maxSessionsPerUser: Number(form.maxSessionsPerUser),
          idleTimeoutMin: Number(form.idleTimeoutMin),
          maxSessionHours: Number(form.maxSessionHours)
        }
      });
      await load();
      onToast?.('Web-SSH security settings saved');
      onSaved?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="p-5 space-y-5 overflow-y-auto">
      <section className="space-y-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-white">
          <Users className="w-4 h-4 text-blue-400" /> Who may open Web-SSH sessions
        </div>
        <label className="flex items-start gap-2.5 text-xs text-neutral-300 bg-[#1b1b1e] border border-neutral-800 rounded-lg p-3 cursor-pointer">
          <input type="checkbox" checked={form.viewerAccess} onChange={set('viewerAccess')} className="mt-0.5 accent-emerald-500" />
          <span>
            <span className="font-medium text-neutral-100">Allow Viewer accounts</span>
            <span className="block text-neutral-400 mt-0.5">
              Administrators can always use Web-SSH. When off, Viewers do not see Web-SSH and the server refuses their sessions.
              Viewers can never trust a new host key.
            </span>
          </span>
        </label>
      </section>

      <section className="space-y-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-white">
          <Network className="w-4 h-4 text-emerald-400" /> Allowed targets
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="sm:col-span-2">
            <label className="block text-[11px] text-neutral-400 mb-1">Allowed subnets (one per line, CIDR)</label>
            <textarea
              rows={6}
              value={form.allowedCidrs}
              onChange={set('allowedCidrs')}
              placeholder={'10.10.0.0/16\n172.16.50.0/24'}
              className={`${inputCls} font-mono ${badCidrs.length ? 'border-red-500' : ''}`}
            />
            {badCidrs.length > 0 && <div className="text-[11px] text-red-400 mt-1">Invalid: {badCidrs.join(', ')}</div>}
          </div>
          <div className="space-y-3">
            <div>
              <label className="block text-[11px] text-neutral-400 mb-1">Allowed TCP ports</label>
              <input value={form.allowedPorts} onChange={set('allowedPorts')} placeholder="22" className={`${inputCls} font-mono`} />
            </div>
            <div className="text-[11px] text-neutral-400 bg-[#1b1b1e] border border-neutral-800 rounded-lg p-2.5 leading-relaxed flex gap-2">
              <Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-neutral-500" />
              <span>
                {cidrLines.length
                  ? 'Only addresses inside these subnets are allowed, including topology devices outside them.'
                  : 'No subnets set: only the IP addresses of devices drawn in the topology are allowed.'}{' '}
                Host names are resolved on the server and checked by address.
              </span>
            </div>
          </div>
        </div>
      </section>

      <section className="space-y-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-white">
          <RefreshCw className="w-4 h-4 text-amber-400" /> Session limits
        </div>
        <div className="grid grid-cols-3 gap-3">
          <div>
            <label className="block text-[11px] text-neutral-400 mb-1">Open sessions per user (1-50)</label>
            <input type="number" min="1" max="50" value={form.maxSessionsPerUser} onChange={set('maxSessionsPerUser')} className={inputCls} />
          </div>
          <div>
            <label className="block text-[11px] text-neutral-400 mb-1">Idle timeout, minutes (1-1440)</label>
            <input type="number" min="1" max="1440" value={form.idleTimeoutMin} onChange={set('idleTimeoutMin')} className={inputCls} />
          </div>
          <div>
            <label className="block text-[11px] text-neutral-400 mb-1">Maximum session, hours (1-72)</label>
            <input type="number" min="1" max="72" value={form.maxSessionHours} onChange={set('maxSessionHours')} className={inputCls} />
          </div>
        </div>
      </section>

      {error && <div className="text-xs text-red-300 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2">{error}</div>}

      <div className="flex justify-end">
        <button
          type="button"
          onClick={save}
          disabled={saving || badCidrs.length > 0}
          className={`${btnCls} text-white bg-emerald-600 hover:bg-emerald-500`}
        >
          <Save className="w-3.5 h-3.5" /> {saving ? 'Saving...' : 'Save settings'}
        </button>
      </div>
    </div>
  );
}

function KnownHostsTab({ onToast }) {
  const [hosts, setHosts] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');

  const load = useCallback(async () => {
    try {
      setHosts((await api('/known-hosts')).hosts);
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const remove = async (h) => {
    if (!window.confirm(`Remove the trusted host key of ${h.host}:${h.port}?\n\nThe next connection will ask an administrator to verify the new key.`)) return;
    const key = `${h.host}:${h.port}`;
    setBusy(key);
    try {
      await api(`/known-hosts/${encodeURIComponent(h.host)}/${h.port}`, { method: 'DELETE' });
      onToast?.(`Removed host key of ${key}`);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="p-5 space-y-3 overflow-y-auto">
      <p className="text-[11px] text-neutral-400 leading-relaxed">
        A device's key is saved the first time an administrator confirms it. Later connections are refused if the key changes.
        Remove a key only when you know why it changed, for example after replacing the device or regenerating its SSH key.
      </p>
      {error && <div className="text-xs text-red-300 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2">{error}</div>}
      {!hosts ? (
        <div className="text-xs text-neutral-400">Loading...</div>
      ) : hosts.length === 0 ? (
        <div className="text-xs text-neutral-500 bg-[#1b1b1e] border border-neutral-800 rounded-lg p-4 text-center">
          No trusted host keys yet. They are added when an administrator connects to a device for the first time.
        </div>
      ) : (
        <div className="border border-neutral-800 rounded-lg overflow-hidden">
          <table className="w-full text-xs">
            <thead className="bg-[#1b1b1e] text-neutral-400">
              <tr>
                <th className="text-left font-medium px-3 py-2">Device</th>
                <th className="text-left font-medium px-3 py-2">Fingerprint</th>
                <th className="text-left font-medium px-3 py-2">Trusted by</th>
                <th className="text-left font-medium px-3 py-2">Last seen</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {hosts.map((h) => (
                <tr key={`${h.host}:${h.port}`} className="border-t border-neutral-800 align-top">
                  <td className="px-3 py-2 font-mono text-neutral-100 whitespace-nowrap">{h.host}:{h.port}</td>
                  <td className="px-3 py-2">
                    <div className="text-[10px] text-neutral-500">{h.keyType}</div>
                    <div className="font-mono text-[11px] text-neutral-200 break-all">{h.fingerprint}</div>
                  </td>
                  <td className="px-3 py-2 text-neutral-300 whitespace-nowrap">
                    {h.acceptedBy || '-'}
                    <div className="text-[10px] text-neutral-500">{fmtDate(h.firstSeenAt)}</div>
                  </td>
                  <td className="px-3 py-2 text-neutral-400 whitespace-nowrap">{fmtDate(h.lastSeenAt)}</td>
                  <td className="px-3 py-2 text-right">
                    <button
                      type="button"
                      onClick={() => remove(h)}
                      disabled={busy === `${h.host}:${h.port}`}
                      className={`${btnCls} text-red-300 bg-red-500/10 hover:bg-red-500/20 border border-red-500/30 ml-auto`}
                      title="Remove trusted key"
                    >
                      <Trash2 className="w-3.5 h-3.5" /> Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export default function WebSshSettingsModal({ isOpen, onClose, onToast, onSaved }) {
  const [tab, setTab] = useState('access');
  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[145] bg-black/75 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="w-full max-w-3xl max-h-[88vh] bg-[#232326] border border-neutral-700/90 rounded-2xl shadow-2xl flex flex-col overflow-hidden text-neutral-200">
        <div className="px-5 py-3.5 bg-[#1b1b1e] border-b border-neutral-800 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-emerald-500/15 border border-emerald-500/35 flex items-center justify-center">
              <ShieldCheck className="w-5 h-5 text-emerald-400" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-white tracking-wide">Web-SSH Security</h2>
              <p className="text-[11px] text-neutral-400">Access, allowed targets, session limits and trusted host keys</p>
            </div>
          </div>
          <button type="button" onClick={onClose} className="p-1.5 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-lg">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-5 pt-2.5 bg-[#1e1e22] border-b border-neutral-800 flex gap-2 shrink-0">
          {[
            ['access', 'Access & targets', ShieldCheck],
            ['hosts', 'Trusted host keys', KeyRound]
          ].map(([key, label, Icon]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className={`flex items-center gap-1.5 px-3 py-2 text-xs font-medium border-b-2 -mb-px transition-colors ${
                tab === key ? 'border-emerald-500 text-white' : 'border-transparent text-neutral-400 hover:text-neutral-200'
              }`}
            >
              <Icon className="w-3.5 h-3.5" /> {label}
            </button>
          ))}
        </div>

        <div className="flex-1 min-h-0 flex flex-col">
          {tab === 'access' ? <AccessTab onToast={onToast} onSaved={onSaved} /> : <KnownHostsTab onToast={onToast} />}
        </div>
      </div>
    </div>
  );
}
