import React, { useEffect, useMemo, useState } from 'react';
import { Plus, Trash2, Save, Search, Loader2, Info } from 'lucide-react';
import { apiFetch } from '../../api/client';

// 9.3.0: which Zabbix item the device panel shows as CPU, memory, ... for templates the panel does not
// recognise by itself (custom templates). A rule: template (empty = every host) + metric + item key
// (exact, or a pattern with * such as custom.cpu.load[*]).

const METRICS = [
  ['cpu', 'CPU %'], ['memory', 'Memory %'], ['temperature', 'Temperature'], ['latency', 'Latency (seconds item)'],
  ['loss', 'Packet loss %'], ['uptime', 'Uptime (seconds)'], ['ping', 'Ping up/down (1/0)']
];
const inputCls = 'px-2 py-1.5 rounded-lg bg-[#141416] border border-neutral-700 text-xs text-neutral-100 focus:outline-none focus:border-blue-500';
const btn = 'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-40';

async function call(path, options = {}) {
  const r = await apiFetch(path, { ...options, body: options.body ? JSON.stringify(options.body) : undefined });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}

export default function ItemMappingTab({ onToast }) {
  const [rules, setRules] = useState(null);
  const [saved, setSaved] = useState('[]');
  const [busy, setBusy] = useState(false);
  const [nodes, setNodes] = useState([]);
  const [nodeId, setNodeId] = useState('');
  const [q, setQ] = useState('');
  const [found, setFound] = useState(null);
  const [finding, setFinding] = useState(false);

  useEffect(() => {
    call('/zabbix/panel-items').then((d) => { setRules(d.rules); setSaved(JSON.stringify(d.rules)); }).catch((e) => onToast?.(e.message));
    call('/nodes').then((ns) => setNodes((ns || []).filter((n) => n.type !== 'remote_peer').sort((a, b) => a.name.localeCompare(b.name)))).catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const dirty = rules && JSON.stringify(rules) !== saved;
  const templates = useMemo(() => [...new Set([...(found?.templates || []), ...(rules || []).map((r) => r.template).filter(Boolean)])], [found, rules]);

  const set = (i, patch) => setRules(rules.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const save = async () => {
    setBusy(true);
    try {
      const d = await call('/zabbix/panel-items', { method: 'PUT', body: { rules } });
      setRules(d.rules);
      setSaved(JSON.stringify(d.rules));
      onToast?.('Item mapping saved');
    } catch (e) {
      onToast?.(e.message);
    } finally {
      setBusy(false);
    }
  };
  const find = async (e) => {
    e?.preventDefault();
    if (!nodeId) return;
    setFinding(true);
    try {
      setFound(await call(`/zabbix/node/${nodeId}/items?q=${encodeURIComponent(q)}`));
    } catch (err) {
      onToast?.(err.message);
    } finally {
      setFinding(false);
    }
  };
  const use = (item, metric) => {
    const template = found?.templates?.length === 1 ? found.templates[0] : '';
    setRules([...(rules || []), { template, metric, key: item.key }]);
  };

  if (!rules) return <Loader2 className="w-4 h-4 animate-spin text-neutral-500" />;
  return (
    <div className="space-y-5 text-xs" data-testid="item-mapping">
      <div className="flex gap-2 p-3 rounded-xl bg-[#202024] border border-neutral-800 text-neutral-400">
        <Info className="w-4 h-4 shrink-0 text-blue-300" />
        <div>
          The device panel finds CPU, memory, temperature, uptime and ICMP items of the standard Zabbix templates by itself.
          For other templates, tell it here which item is which. A rule with no template applies to every host; a key may contain
          <code className="mx-1 text-neutral-200">*</code>(for example <code className="text-neutral-200">custom.cpu.load[*]</code>).
          When a rule matches, the panel uses only the mapped items for that metric.
        </div>
      </div>

      <div>
        <div className="flex items-center mb-2">
          <h4 className="text-[11px] font-semibold uppercase tracking-wider text-neutral-400 flex-1">Rules</h4>
          <button type="button" className={`${btn} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700 mr-2`} onClick={() => setRules([...rules, { template: '', metric: 'cpu', key: '' }])} data-testid="rule-add"><Plus className="w-3.5 h-3.5" />Add rule</button>
          <button type="button" className={`${btn} bg-blue-600 hover:bg-blue-700 text-white`} disabled={!dirty || busy} onClick={save} data-testid="rule-save"><Save className="w-3.5 h-3.5" />Save</button>
        </div>
        {!rules.length ? (
          <div className="text-neutral-500 py-2" data-testid="rule-none">No rules: only the standard templates are recognised.</div>
        ) : (
          <table className="w-full">
            <thead>
              <tr className="text-left text-[10px] uppercase tracking-wider text-neutral-500">
                <th className="pb-1 pr-2 font-medium">Template (empty = all hosts)</th>
                <th className="pb-1 pr-2 font-medium">Shown as</th>
                <th className="pb-1 pr-2 font-medium">Item key or pattern</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rules.map((r, i) => (
                <tr key={i} data-testid="rule-row">
                  <td className="py-1 pr-2"><input className={`${inputCls} w-full`} list="zbx-templates" value={r.template} onChange={(e) => set(i, { template: e.target.value })} placeholder="All hosts" /></td>
                  <td className="py-1 pr-2">
                    <select className={inputCls} value={r.metric} onChange={(e) => set(i, { metric: e.target.value })}>
                      {METRICS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                    </select>
                  </td>
                  <td className="py-1 pr-2"><input className={`${inputCls} w-full font-mono`} value={r.key} onChange={(e) => set(i, { key: e.target.value })} placeholder="custom.cpu.load[*]" /></td>
                  <td className="py-1"><button type="button" className="p-1.5 text-neutral-500 hover:text-red-300" onClick={() => setRules(rules.filter((_, j) => j !== i))} title="Delete"><Trash2 className="w-3.5 h-3.5" /></button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <datalist id="zbx-templates">{templates.map((t) => <option key={t} value={t} />)}</datalist>
      </div>

      <div>
        <h4 className="text-[11px] font-semibold uppercase tracking-wider text-neutral-400 mb-2">Find items on a device</h4>
        <form onSubmit={find} className="flex flex-wrap gap-2 mb-2">
          <select className={inputCls} value={nodeId} onChange={(e) => setNodeId(e.target.value)} data-testid="find-node">
            <option value="">Pick a device…</option>
            {nodes.map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}
          </select>
          <input className={`${inputCls} flex-1 min-w-[160px]`} value={q} onChange={(e) => setQ(e.target.value)} placeholder="name or key contains (empty = all)" data-testid="find-q" />
          <button type="submit" className={`${btn} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`} disabled={!nodeId || finding} data-testid="find-go">
            {finding ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}Find
          </button>
        </form>
        {found && !found.matched && <div className="text-neutral-500">This device has no Zabbix host.</div>}
        {found?.matched && (
          <>
            <div className="text-[11px] text-neutral-500 mb-1.5">Templates: {found.templates.length ? found.templates.join(', ') : 'none'} · {found.items.length} numeric item(s){found.items.length >= 300 ? ' (first 300: narrow the search)' : ''}</div>
            <div className="max-h-[320px] overflow-y-auto rounded-lg border border-neutral-800">
              <table className="w-full">
                <tbody>
                  {found.items.map((it) => (
                    <tr key={it.itemid} className="border-t border-neutral-800 first:border-0 align-top" data-testid="found-item">
                      <td className="px-2 py-1.5">
                        <div className="text-neutral-200">{it.name}</div>
                        <div className="text-[10px] text-neutral-500 font-mono break-all">{it.key}</div>
                      </td>
                      <td className="px-2 py-1.5 text-neutral-300 whitespace-nowrap">{it.lastvalue}{it.units ? ` ${it.units}` : ''}</td>
                      <td className="px-2 py-1.5 text-right">
                        {it.metric ? (
                          <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-200 text-[10px]">shown as {it.metric}</span>
                        ) : (
                          <select className={`${inputCls} py-1`} value="" onChange={(e) => e.target.value && use(it, e.target.value)} data-testid="found-use">
                            <option value="">Use as…</option>
                            {METRICS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                          </select>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
