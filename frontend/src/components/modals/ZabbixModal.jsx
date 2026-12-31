import React, { useState, useEffect } from 'react';
import {
  BellRing,
  Settings,
  X,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Flame,
  ExternalLink,
  PlugZap,
  Save,
  Crosshair
} from 'lucide-react';
import ItemMappingTab from './ItemMappingTab';
import { apiFetch } from '../../api/client';

function getSeverityBadge(priority) {
  if (priority >= 5) {
    return {
      label: 'Disaster',
      cls: 'bg-red-600/25 text-red-200 border-red-500/60',
      icon: Flame
    };
  }
  if (priority === 4) {
    return {
      label: 'High',
      cls: 'bg-red-500/20 text-red-300 border-red-500/45',
      icon: AlertTriangle
    };
  }
  if (priority === 3) {
    return {
      label: 'Average',
      cls: 'bg-orange-500/20 text-orange-300 border-orange-500/45',
      icon: AlertTriangle
    };
  }
  return {
    label: 'Warning',
    cls: 'bg-amber-500/20 text-amber-200 border-amber-500/45',
    icon: AlertTriangle
  };
}

export default function ZabbixModal({
  isOpen,
  isAdmin,
  zabbixData,
  zabbixSyncing,
  onSyncNow,
  onUpdatedSnapshot,
  onJumpToDevice,
  onToast,
  onClose
}) {
  const [activeTab, setActiveTab] = useState('problems');

  const cfg = zabbixData?.config || {};
  const meta = zabbixData?.meta || {};
  const summary = zabbixData?.summary || {
    matchedHosts: 0,
    totalProblems: 0,
    disasterHighCount: 0,
    warningAvgCount: 0
  };
  const problems = zabbixData?.activeProblems || [];

  const [url, setUrl] = useState('');
  const [authMode, setAuthMode] = useState('token');
  const [token, setToken] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [intervalSec, setIntervalSec] = useState(30);
  const [minSeverity, setMinSeverity] = useState(2);
  const [ignoreTlsErrors, setIgnoreTlsErrors] = useState(true);

  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testFeedback, setTestFeedback] = useState(null);

  useEffect(() => {
    if (!isOpen) return;
    setTestFeedback(null);
    if (!zabbixData?.configured && isAdmin) {
      setActiveTab('settings');
    } else {
      setActiveTab('problems');
    }
    setUrl(cfg.url || '');
    setAuthMode(cfg.authMode || 'token');
    setToken('');
    setUsername(cfg.username || '');
    setPassword('');
    setEnabled(cfg.enabled !== false);
    setIntervalSec(cfg.intervalSec || 30);
    setMinSeverity(cfg.minSeverity || 2);
    setIgnoreTlsErrors(cfg.ignoreTlsErrors !== false);
  }, [isOpen, zabbixData?.configured, isAdmin]);

  const handleTestConnection = async () => {
    setTesting(true);
    setTestFeedback(null);
    try {
      const resp = await apiFetch('/zabbix/test', {
        method: 'POST',
        body: JSON.stringify({
          url,
          authMode,
          token,
          username,
          password,
          ignoreTlsErrors
        })
      });
      const data = await resp.json();
      if (!resp.ok || !data.success) {
        throw new Error(data.error || 'Connection failed');
      }
      setTestFeedback({
        ok: true,
        message: `Connected to Zabbix v${data.version} (${data.hostCount} monitored hosts found)`
      });
    } catch (err) {
      setTestFeedback({
        ok: false,
        message: err.message || 'Zabbix connection test failed'
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSaveConfig = async (e) => {
    e.preventDefault();
    setSaving(true);
    setTestFeedback(null);
    try {
      const resp = await apiFetch('/zabbix/config', {
        method: 'POST',
        body: JSON.stringify({
          url,
          authMode,
          token,
          username,
          password,
          enabled,
          intervalSec: Number(intervalSec),
          minSeverity: Number(minSeverity),
          ignoreTlsErrors
        })
      });
      const data = await resp.json();
      if (!resp.ok) {
        throw new Error(data.error || 'Failed to save Zabbix configuration');
      }
      onUpdatedSnapshot?.(data);
      onToast?.('Zabbix settings saved & synchronized');
      setActiveTab('problems');
    } catch (err) {
      setTestFeedback({
        ok: false,
        message: err.message
      });
    } finally {
      setSaving(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[145] bg-black/75 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-4xl max-h-[88vh] bg-[#232326] border border-neutral-700/90 rounded-2xl shadow-2xl flex flex-col overflow-hidden text-neutral-200">
        {/* Header */}
        <div className="px-5 py-3.5 bg-[#1b1b1e] border-b border-neutral-800 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-red-500/15 border border-red-500/35 flex items-center justify-center">
              <BellRing className="w-5 h-5 text-red-400" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-bold text-white tracking-wide">
                  Zabbix Monitoring Integration
                </h2>
                {meta.zabbixVersion && (
                  <span className="px-1.5 py-0.5 rounded bg-neutral-800 border border-neutral-700 font-mono text-[10px] text-neutral-300">
                    v{meta.zabbixVersion}
                  </span>
                )}
              </div>
              <p className="text-[11px] text-neutral-400">
                Auto-match topology devices by IP/Hostname and overlay active Zabbix triggers
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {isAdmin && zabbixData?.configured && (
              <button
                type="button"
                onClick={onSyncNow}
                disabled={zabbixSyncing}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-500/15 hover:bg-red-500/25 border border-red-500/35 text-xs text-red-200 font-medium transition-colors disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${zabbixSyncing ? 'animate-spin' : ''}`} />
                <span>Sync Now</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-lg transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Navigation Tabs */}
        <div className="px-5 pt-2.5 bg-[#1e1e22] border-b border-neutral-800 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setActiveTab('problems')}
              className={`px-3.5 py-2 text-xs font-medium border-b-2 transition-colors flex items-center gap-2 ${
                activeTab === 'problems'
                  ? 'border-red-500 text-white'
                  : 'border-transparent text-neutral-400 hover:text-neutral-200'
              }`}
            >
              <span>Active Triggers</span>
              <span
                className={`px-1.5 py-0.2 rounded-full text-[10px] font-semibold ${
                  problems.length > 0
                    ? 'bg-red-500/25 text-red-300'
                    : 'bg-neutral-800 text-neutral-400'
                }`}
              >
                {problems.length}
              </span>
            </button>

            {isAdmin && (
              <button
                type="button"
                onClick={() => setActiveTab('settings')}
                className={`px-3.5 py-2 text-xs font-medium border-b-2 transition-colors flex items-center gap-1.5 ${
                  activeTab === 'settings'
                    ? 'border-blue-500 text-white'
                    : 'border-transparent text-neutral-400 hover:text-neutral-200'
                }`}
              >
                <Settings className="w-3.5 h-3.5" />
                <span>API Connection</span>
              </button>
            )}
            {isAdmin && (
              <button
                type="button"
                onClick={() => setActiveTab('mapping')}
                className={`px-3.5 py-2 text-xs font-medium border-b-2 transition-colors flex items-center gap-1.5 ${
                  activeTab === 'mapping'
                    ? 'border-blue-500 text-white'
                    : 'border-transparent text-neutral-400 hover:text-neutral-200'
                }`}
                data-testid="tab-mapping"
              >
                <span>Device panel items</span>
              </button>
            )}
          </div>

          <div className="hidden sm:flex items-center gap-3 pb-2 text-[11px] text-neutral-400">
            <span>
              Matched Devices: <strong className="text-white">{summary.matchedHosts}</strong>
            </span>
            {meta.lastSyncAt > 0 && (
              <span>
                Last Sync:{' '}
                <strong className="text-neutral-300">
                  {new Date(meta.lastSyncAt).toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit'
                  })}
                </strong>
              </span>
            )}
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 bg-[#18181b]">
          {meta.lastError && (
            <div className="mb-4 p-3 rounded-xl bg-red-500/10 border border-red-500/35 text-xs text-red-300 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>Zabbix Sync Error: {meta.lastError}</span>
            </div>
          )}

          {activeTab === 'mapping' ? (
            <ItemMappingTab onToast={onToast} />
          ) : activeTab === 'problems' ? (
            <div className="space-y-4">
              {/* Summary Cards */}
              <div className="grid grid-cols-3 gap-3">
                <div className="p-3 rounded-xl bg-[#202024] border border-neutral-800">
                  <div className="text-[11px] text-neutral-400">Matched Topology Nodes</div>
                  <div className="text-lg font-bold text-white mt-0.5">{summary.matchedHosts}</div>
                </div>
                <div className="p-3 rounded-xl bg-[#202024] border border-neutral-800">
                  <div className="text-[11px] text-neutral-400">Disaster / High Alerts</div>
                  <div className="text-lg font-bold text-red-400 mt-0.5">
                    {summary.disasterHighCount}
                  </div>
                </div>
                <div className="p-3 rounded-xl bg-[#202024] border border-neutral-800">
                  <div className="text-[11px] text-neutral-400">Warning / Average Alerts</div>
                  <div className="text-lg font-bold text-amber-300 mt-0.5">
                    {summary.warningAvgCount}
                  </div>
                </div>
              </div>

              {!zabbixData?.configured ? (
                <div className="p-8 rounded-2xl bg-[#202024] border border-neutral-800 text-center">
                  <BellRing className="w-10 h-10 text-neutral-600 mx-auto mb-2.5" />
                  <p className="text-sm font-medium text-neutral-300">
                    Zabbix integration is not configured yet
                  </p>
                  <p className="text-xs text-neutral-500 mt-1 max-w-md mx-auto">
                    Connect your Zabbix server URL and API token to automatically highlight impaired
                    switches, routers, and links on your topology canvas.
                  </p>
                  {isAdmin && (
                    <button
                      type="button"
                      onClick={() => setActiveTab('settings')}
                      className="mt-4 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold"
                    >
                      Configure Zabbix API
                    </button>
                  )}
                </div>
              ) : problems.length === 0 ? (
                <div className="p-8 rounded-2xl bg-[#202024] border border-neutral-800 text-center">
                  <CheckCircle2 className="w-10 h-10 text-emerald-400 mx-auto mb-2.5" />
                  <p className="text-sm font-semibold text-white">No Active Zabbix Triggers</p>
                  <p className="text-xs text-neutral-400 mt-1">
                    All {summary.matchedHosts} matched devices are operating normally.
                  </p>
                </div>
              ) : (
                <div className="space-y-2">
                  {problems.map((prob, idx) => {
                    const sev = getSeverityBadge(prob.priority);
                    const SevIcon = sev.icon;
                    return (
                      <div
                        key={`${prob.triggerid}-${prob.nodeId}-${idx}`}
                        className="p-3.5 rounded-xl bg-[#202024] border border-neutral-800 hover:border-neutral-700 flex items-start justify-between gap-3 transition-colors"
                      >
                        <div className="space-y-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10px] font-bold uppercase ${sev.cls}`}
                            >
                              <SevIcon className="w-3 h-3" />
                              <span>{sev.label}</span>
                            </span>
                            <span className="text-xs font-bold text-white">{prob.nodeName}</span>
                            {prob.siteName && (
                              <span className="text-[11px] text-neutral-400">
                                ({prob.siteName})
                              </span>
                            )}
                            <span className="text-[10px] font-mono text-neutral-500">
                              Matched via {prob.matchedBy}
                            </span>
                          </div>
                          <p className="text-xs text-neutral-200 leading-relaxed">
                            {prob.description}
                          </p>
                          {prob.lastchange > 0 && (
                            <div className="text-[10px] text-neutral-500 font-mono">
                              Triggered: {new Date(prob.lastchange).toLocaleString()}
                            </div>
                          )}
                        </div>

                        {prob.siteId && prob.nodeId && (
                          <button
                            type="button"
                            onClick={() => {
                              onJumpToDevice?.(prob.siteId, prob.nodeId);
                              onClose();
                            }}
                            className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-blue-600/15 hover:bg-blue-600/25 border border-blue-500/35 text-xs text-blue-300 font-medium transition-colors"
                            title="Locate device on topology canvas"
                          >
                            <Crosshair className="w-3.5 h-3.5" />
                            <span>Locate</span>
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            <form onSubmit={handleSaveConfig} className="space-y-4 text-xs">
              <div>
                <label className="block font-medium text-neutral-300 mb-1.5">
                  Zabbix Frontend / API URL
                </label>
                <input
                  type="text"
                  required
                  placeholder="https://zabbix.example.com/zabbix"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  className="w-full px-3.5 py-2 bg-[#202024] border border-neutral-700 rounded-xl text-white placeholder-neutral-500 focus:outline-none focus:border-blue-500"
                />
                <p className="text-[10px] text-neutral-500 mt-1">
                  Endpoint <code className="text-neutral-400">/api_jsonrpc.php</code> is appended
                  automatically if omitted.
                </p>
              </div>

              <div>
                <label className="block font-medium text-neutral-300 mb-1.5">
                  Authentication Method
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setAuthMode('token')}
                    className={`py-2 px-3 rounded-xl border font-medium transition-colors ${
                      authMode === 'token'
                        ? 'bg-blue-600/20 border-blue-500 text-blue-300'
                        : 'bg-[#202024] border-neutral-700 text-neutral-400 hover:text-white'
                    }`}
                  >
                    API Token (Zabbix 6.x / 7.x)
                  </button>
                  <button
                    type="button"
                    onClick={() => setAuthMode('credentials')}
                    className={`py-2 px-3 rounded-xl border font-medium transition-colors ${
                      authMode === 'credentials'
                        ? 'bg-blue-600/20 border-blue-500 text-blue-300'
                        : 'bg-[#202024] border-neutral-700 text-neutral-400 hover:text-white'
                    }`}
                  >
                    Username & Password
                  </button>
                </div>
              </div>

              {authMode === 'token' ? (
                <div>
                  <label className="block font-medium text-neutral-300 mb-1.5">
                    Zabbix API Token
                  </label>
                  <input
                    type="password"
                    placeholder={
                      cfg.hasToken
                        ? `Saved (${cfg.maskedToken}) — enter new token to replace`
                        : 'Paste Zabbix API token'
                    }
                    value={token}
                    onChange={(e) => setToken(e.target.value)}
                    className="w-full px-3.5 py-2 bg-[#202024] border border-neutral-700 rounded-xl text-white placeholder-neutral-500 focus:outline-none focus:border-blue-500"
                  />
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-medium text-neutral-300 mb-1.5">Username</label>
                    <input
                      type="text"
                      placeholder="Admin"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      className="w-full px-3.5 py-2 bg-[#202024] border border-neutral-700 rounded-xl text-white placeholder-neutral-500 focus:outline-none focus:border-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-neutral-300 mb-1.5">Password</label>
                    <input
                      type="password"
                      placeholder={cfg.hasPassword ? '•••••••• (saved)' : 'Enter password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className="w-full px-3.5 py-2 bg-[#202024] border border-neutral-700 rounded-xl text-white placeholder-neutral-500 focus:outline-none focus:border-blue-500"
                    />
                  </div>
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-neutral-300 mb-1.5">
                    Minimum Alert Severity
                  </label>
                  <select
                    value={minSeverity}
                    onChange={(e) => setMinSeverity(Number(e.target.value))}
                    className="w-full px-3 py-2 bg-[#202024] border border-neutral-700 rounded-xl text-white focus:outline-none focus:border-blue-500"
                  >
                    <option value={2}>Warning & Above (2+)</option>
                    <option value={3}>Average & Above (3+)</option>
                    <option value={4}>High & Disaster Only (4+)</option>
                    <option value={5}>Disaster Only (5)</option>
                  </select>
                </div>

                <div>
                  <label className="block font-medium text-neutral-300 mb-1.5">
                    Sync Interval
                  </label>
                  <select
                    value={intervalSec}
                    onChange={(e) => setIntervalSec(Number(e.target.value))}
                    className="w-full px-3 py-2 bg-[#202024] border border-neutral-700 rounded-xl text-white focus:outline-none focus:border-blue-500"
                  >
                    <option value={15}>Every 15 seconds</option>
                    <option value={30}>Every 30 seconds</option>
                    <option value={60}>Every 1 minute</option>
                    <option value={300}>Every 5 minutes</option>
                  </select>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <label className="inline-flex items-center gap-2 cursor-pointer text-neutral-300">
                  <input
                    type="checkbox"
                    checked={enabled}
                    onChange={(e) => setEnabled(e.target.checked)}
                    className="rounded bg-neutral-800 border-neutral-600 text-blue-500"
                  />
                  <span>Enable automatic background Zabbix polling</span>
                </label>

                <label className="inline-flex items-center gap-2 cursor-pointer text-neutral-400">
                  <input
                    type="checkbox"
                    checked={ignoreTlsErrors}
                    onChange={(e) => setIgnoreTlsErrors(e.target.checked)}
                    className="rounded bg-neutral-800 border-neutral-600 text-blue-500"
                  />
                  <span>Allow self-signed HTTPS certificates</span>
                </label>
              </div>

              {testFeedback && (
                <div
                  className={`p-3 rounded-xl border text-xs flex items-center gap-2 ${
                    testFeedback.ok
                      ? 'bg-emerald-500/10 border-emerald-500/35 text-emerald-300'
                      : 'bg-red-500/10 border-red-500/35 text-red-300'
                  }`}
                >
                  {testFeedback.ok ? (
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                  )}
                  <span>{testFeedback.message}</span>
                </div>
              )}

              <div className="pt-3 border-t border-neutral-800 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={handleTestConnection}
                  disabled={testing || !url}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 text-neutral-200 font-medium transition-colors disabled:opacity-50"
                >
                  <PlugZap className="w-3.5 h-3.5 text-amber-400" />
                  <span>{testing ? 'Testing...' : 'Test Connection'}</span>
                </button>

                <button
                  type="submit"
                  disabled={saving || !url}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-semibold transition-colors disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>{saving ? 'Saving & Syncing...' : 'Save & Sync'}</span>
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
