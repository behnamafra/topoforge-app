import React, { useCallback, useEffect, useState } from 'react';
import { Bell, AlertTriangle, AlertOctagon, Info, Check, CheckCheck, Loader2, RefreshCw } from 'lucide-react';
import { apiFetch } from '../../api/client';

// Phase 6: alerts of Device Discovery (in TopoForge only)

const btn = 'flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-40';
const btnGrey = `${btn} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`;
const inputCls = 'px-2 py-1 rounded-lg bg-[#1b1b1e] border border-neutral-700 text-xs text-neutral-100 focus:outline-none focus:border-violet-500';

async function api(path, options = {}) {
  const resp = await apiFetch(`/discovery${path}`, { ...options, body: options.body ? JSON.stringify(options.body) : undefined });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

export const pokeAlerts = () => window.dispatchEvent(new Event('topoforge:alerts'));

const SEV = {
  error: { Icon: AlertOctagon, cls: 'text-red-400', row: 'border-l-red-500' },
  warning: { Icon: AlertTriangle, cls: 'text-amber-300', row: 'border-l-amber-400' },
  info: { Icon: Info, cls: 'text-sky-300', row: 'border-l-sky-400' }
};
// where to go to act on an alert
const TAB = { read_failed: 'targets', stale: 'targets', schedule: 'schedules', review: 'changes', new_devices: 'newdevices', config_changed: 'configs', config_failed: 'configs' };
const KIND = { read_failed: 'Read failed', stale: 'Stale', schedule: 'Schedule', review: 'To review', new_devices: 'New devices', config_changed: 'Config changed', config_failed: 'Config backup' };
const when = (ts) => (ts ? new Date(ts).toLocaleString() : '-');

export default function AlertsTab({ onToast, onGo }) {
  const [status, setStatus] = useState('active');
  const [rows, setRows] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => api(`/alerts?status=${status}`).then(setRows).catch((err) => onToast?.(err.message, 'error')), [status, onToast]);
  useEffect(() => {
    setRows(null);
    load();
    const t = setInterval(load, 10000);
    return () => clearInterval(t);
  }, [load]);

  const act = async (fn) => {
    setBusy(true);
    try {
      await fn();
      pokeAlerts();
      await load();
    } catch (err) {
      onToast?.(err.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const openCount = (rows || []).filter((r) => r.status === 'open').length;

  return (
    <div className="text-xs" data-testid="alerts-tab">
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <Bell className="w-4 h-4 text-violet-300" />
        <select className={inputCls} value={status} onChange={(e) => setStatus(e.target.value)} data-testid="alerts-filter">
          <option value="active">Active (open + acknowledged)</option>
          <option value="open">Open</option>
          <option value="acknowledged">Acknowledged</option>
          <option value="resolved">Resolved</option>
          <option value="all">All</option>
        </select>
        <button type="button" className={btnGrey} disabled={busy} onClick={() => act(() => api('/alerts/check', { method: 'POST' }))} title="Check stale devices and the new-devices inbox now">
          <RefreshCw className="w-3.5 h-3.5" />Check now
        </button>
        <button type="button" className={`${btnGrey} ml-auto`} disabled={busy || !openCount} onClick={() => act(() => api('/alerts/ack-all', { method: 'POST' }))} data-testid="alerts-ack-all">
          <CheckCheck className="w-3.5 h-3.5" />Acknowledge all
        </button>
      </div>
      <p className="text-neutral-500 mb-3">
        Alerts close by themselves when the cause is gone (the device is read again, the inbox is empty, nothing waits for review).
        Acknowledge hides an alert from the counter until there is more of it.
      </p>
      {!rows ? (
        <Loader2 className="w-4 h-4 animate-spin text-neutral-500" />
      ) : !rows.length ? (
        <div className="text-neutral-500 py-6 text-center" data-testid="alerts-empty">No alerts</div>
      ) : (
        <div className="space-y-1.5">
          {rows.map((a) => {
            const s = SEV[a.severity] || SEV.info;
            return (
              <div key={a.id} className={`flex items-start gap-2.5 px-3 py-2 rounded-lg bg-[#1b1b1e] border border-neutral-800 border-l-2 ${s.row} ${a.status !== 'open' ? 'opacity-60' : ''}`} data-testid="alert-row">
                <s.Icon className={`w-4 h-4 mt-0.5 shrink-0 ${s.cls}`} />
                <div className="flex-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-x-2">
                    <span className="text-neutral-100 font-medium">{a.title}</span>
                    <span className="text-[10px] uppercase tracking-wider text-neutral-500">{KIND[a.kind] || a.kind}</span>
                    {a.siteName && <span className="text-[10px] text-neutral-400">{a.siteName}</span>}
                    {a.count > 1 && a.kind === 'read_failed' && <span className="text-[10px] text-red-300">{a.count}×</span>}
                  </div>
                  {a.detail && <div className="text-neutral-400 break-words">{a.detail}</div>}
                  <div className="text-[10px] text-neutral-600 mt-0.5">
                    since {when(a.firstAt)}{a.lastAt !== a.firstAt ? ` · last ${when(a.lastAt)}` : ''}
                    {a.ackedAt ? ` · acknowledged by ${a.ackedBy || '?'}` : ''}
                    {a.resolvedAt ? ` · resolved ${when(a.resolvedAt)}` : ''}
                  </div>
                </div>
                <div className="flex gap-1.5 shrink-0">
                  {TAB[a.kind] && onGo && (
                    <button type="button" className={btnGrey} onClick={() => (a.kind.startsWith('config_') && a.targetId ? window.dispatchEvent(new CustomEvent('topoforge:open-configs', { detail: { targetId: a.targetId } })) : onGo(TAB[a.kind]))}>Open</button>
                  )}
                  {a.status === 'open' && (
                    <button type="button" className={btnGrey} disabled={busy} onClick={() => act(() => api(`/alerts/${a.id}/ack`, { method: 'POST' }))} data-testid="alert-ack">
                      <Check className="w-3.5 h-3.5" />Acknowledge
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
