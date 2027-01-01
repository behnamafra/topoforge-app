import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  X,
  Server as NetboxIcon,
  Search,
  RefreshCw,
  Download,
  CheckCircle2,
  AlertCircle
} from 'lucide-react';
import { apiFetch } from '../../api/client';

export default function NetboxModal({
  isOpen,
  initialTab = 'import',
  netboxConfig,
  setNetboxConfig,
  sites,
  onImportedSite,
  onClose
}) {
  const [tab, setTab] = useState(initialTab);
  const [autoSyncEnabled, setAutoSyncEnabled] = useState(
    netboxConfig?.autoSyncEnabled !== undefined ? netboxConfig.autoSyncEnabled : true
  );
  // 9.6.0: TLS certificate check and CA file
  const [verifyTls, setVerifyTls] = useState(false);
  const [caFile, setCaFile] = useState('');
  const [syncIntervalSec, setSyncIntervalSec] = useState(
    netboxConfig?.syncIntervalSec || 10
  );
  const [netboxSites, setNetboxSites] = useState([]);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [feedback, setFeedback] = useState(null);

  const loadNetboxSites = useCallback(async () => {
    if (!netboxConfig.url || !netboxConfig.hasToken) {
      setTab('settings');
      return;
    }
    setLoading(true);
    setFeedback(null);
    try {
      const resp = await apiFetch('/netbox/sites');
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Failed to fetch NetBox sites');
      setNetboxSites(data || []);
    } catch (err) {
      setFeedback({ type: 'error', text: err.message });
    } finally {
      setLoading(false);
    }
  }, [netboxConfig.url, netboxConfig.hasToken]);

  // 9.0.2: typing the URL changes loadNetboxSites; the open effect must not run again for that
  // (it switched back to the import tab and put the saved URL back over what was being typed)
  const loadSitesRef = useRef(loadNetboxSites);
  loadSitesRef.current = loadNetboxSites;

  useEffect(() => {
    if (!isOpen) return;
    setTab(initialTab);
    setFeedback(null);

    // Load saved NetBox settings (including Background Auto-Sync) from server DB
    apiFetch('/netbox/config')
      .then((r) => (r.ok ? r.json() : null))
      .then((cfg) => {
        if (!cfg) return;
        setAutoSyncEnabled(cfg.autoSyncEnabled !== false);
        setSyncIntervalSec(cfg.syncIntervalSec || 10);
        setVerifyTls(Boolean(cfg.verifyTls));
        setCaFile(cfg.caFile || '');
        setNetboxConfig((prev) => ({
          ...prev,
          url: cfg.url ?? prev.url,
          hasToken: cfg.hasToken ?? prev.hasToken,
          maskedToken: cfg.maskedToken ?? prev.maskedToken,
          autoSyncEnabled: cfg.autoSyncEnabled !== false,
          syncIntervalSec: cfg.syncIntervalSec || 10
        }));
      })
      .catch(() => {});

    if (initialTab === 'import') {
      loadSitesRef.current();
    }
  }, [isOpen, initialTab]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!isOpen) return null;

  const handleSaveConfig = async (e) => {
    e.preventDefault();
    setFeedback(null);
    setLoading(true);
    try {
      const cleanSec = Math.min(3600, Math.max(5, Number(syncIntervalSec) || 10));
      const resp = await apiFetch('/netbox/config', {
        method: 'POST',
        body: JSON.stringify({
          url: netboxConfig.url,
          token: netboxConfig.token,
          autoSyncEnabled,
          syncIntervalSec: cleanSec,
          verifyTls,
          caFile
        })
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Failed to save NetBox settings');

      setAutoSyncEnabled(data.autoSyncEnabled !== false);
      setSyncIntervalSec(data.syncIntervalSec || cleanSec);
      setVerifyTls(Boolean(data.verifyTls));
      setCaFile(data.caFile || '');
      setNetboxConfig({
        url: data.url,
        token: '',
        hasToken: data.hasToken,
        maskedToken: data.maskedToken,
        autoSyncEnabled: data.autoSyncEnabled !== false,
        syncIntervalSec: data.syncIntervalSec || cleanSec
      });
      window.dispatchEvent(new CustomEvent('netbox-config-updated', { detail: data }));
      setFeedback({
        type: 'success',
        text: `NetBox settings saved (Auto-Sync: ${data.autoSyncEnabled ? `every ${data.syncIntervalSec}s` : 'Disabled'}).`
      });
    } catch (err) {
      setFeedback({ type: 'error', text: err.message });
    } finally {
      setLoading(false);
    }
  };

  const handleTestConnection = async () => {
    setFeedback(null);
    setLoading(true);
    try {
      const resp = await apiFetch('/netbox/test', {
        method: 'POST',
        body: JSON.stringify({ url: netboxConfig.url, token: netboxConfig.token })
      });
      const data = await resp.json();
      if (!resp.ok || !data.success) throw new Error(data.error || 'Connection test failed');

      setFeedback({
        type: 'success',
        text: `Successfully connected to NetBox! (${data.siteCount} sites found)`
      });
    } catch (err) {
      setFeedback({ type: 'error', text: err.message });
    } finally {
      setLoading(false);
    }
  };

  const handleImportSite = async (nbSite) => {
    setFeedback(null);
    setLoading(true);
    try {
      const resp = await apiFetch('/netbox/import-site', {
        method: 'POST',
        body: JSON.stringify({
          netboxSiteId: nbSite.id,
          netboxSiteName: nbSite.name,
          netboxSiteSlug: nbSite.slug
        })
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Import from NetBox failed');

      onImportedSite(data);
      onClose();
    } catch (err) {
      setFeedback({ type: 'error', text: err.message });
    } finally {
      setLoading(false);
    }
  };

  const filteredSites = netboxSites.filter(
    (s) =>
      s.name.toLowerCase().includes(search.toLowerCase()) ||
      s.slug.toLowerCase().includes(search.toLowerCase())
  );

  return (
    <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-[110] p-4">
      <div className="bg-neutral-900 border border-neutral-800 rounded-2xl shadow-2xl w-full max-w-2xl overflow-hidden flex flex-col max-h-[85vh]">
        <div className="px-6 py-4 border-b border-neutral-800 bg-[#252526] flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-cyan-500/15 text-cyan-400">
              <NetboxIcon className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-white">NetBox Integration</h3>
              <p className="text-xs text-neutral-400">
                Auto-discover sites, devices, interfaces, cables & Port-Channels from NetBox
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-lg"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex border-b border-neutral-800 bg-[#1e1e1e] px-6">
          <button
            onClick={() => {
              setTab('import');
              loadNetboxSites();
            }}
            className={`py-3 px-4 text-xs font-semibold uppercase tracking-wider border-b-2 transition-colors ${
              tab === 'import'
                ? 'border-cyan-400 text-cyan-300'
                : 'border-transparent text-neutral-400 hover:text-white'
            }`}
          >
            Import Site Topology
          </button>
          <button
            onClick={() => {
              setTab('settings');
              setFeedback(null);
            }}
            className={`py-3 px-4 text-xs font-semibold uppercase tracking-wider border-b-2 transition-colors ${
              tab === 'settings'
                ? 'border-cyan-400 text-cyan-300'
                : 'border-transparent text-neutral-400 hover:text-white'
            }`}
          >
            Connection Settings
          </button>
        </div>

        {feedback && (
          <div
            className={`mx-6 mt-4 p-3 rounded-xl border text-xs flex items-center gap-2.5 ${
              feedback.type === 'success'
                ? 'bg-emerald-500/10 border-emerald-500/40 text-emerald-300'
                : 'bg-red-500/10 border-red-500/40 text-red-300'
            }`}
          >
            {feedback.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            ) : (
              <AlertCircle className="w-4 h-4 shrink-0" />
            )}
            <span>{feedback.text}</span>
          </div>
        )}

        <div className="p-6 overflow-y-auto flex-1">
          {tab === 'import' ? (
            <div className="space-y-4">
              <div className="flex items-center gap-2">
                <div className="relative flex-1">
                  <Search className="w-4 h-4 text-neutral-500 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    placeholder="Search NetBox sites by name or slug..."
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    className="w-full pl-9 pr-3 py-2 bg-neutral-800 border border-neutral-700 rounded-xl text-sm text-white placeholder-neutral-500 focus:outline-none focus:border-cyan-500"
                  />
                </div>
                <button
                  onClick={loadNetboxSites}
                  disabled={loading}
                  className="p-2 bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 rounded-xl text-neutral-300"
                  title="Refresh site list"
                >
                  <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
                </button>
              </div>

              <div className="space-y-2.5">
                {filteredSites.map((nbSite) => {
                  const alreadyImported = sites.find(
                    (s) =>
                      s.netboxSiteId === nbSite.id ||
                      (s.netboxSiteSlug && s.netboxSiteSlug === nbSite.slug)
                  );
                  return (
                    <div
                      key={nbSite.id}
                      className="p-4 rounded-xl bg-[#1e1e1e] border border-neutral-800 flex items-center justify-between gap-4"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-semibold text-sm text-white">{nbSite.name}</span>
                          <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-neutral-800 text-neutral-400">
                            {nbSite.slug}
                          </span>
                          <span className="text-[11px] px-2 py-0.5 rounded-full bg-cyan-500/15 text-cyan-300">
                            {nbSite.deviceCount} devices
                          </span>
                          {alreadyImported && (
                            <span className="text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300">
                              Imported
                            </span>
                          )}
                        </div>
                        {nbSite.description && (
                          <p className="text-xs text-neutral-500 mt-1 truncate">
                            {nbSite.description}
                          </p>
                        )}
                      </div>
                      <button
                        onClick={() => handleImportSite(nbSite)}
                        disabled={loading}
                        className="px-3.5 py-2 bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 text-white text-xs font-semibold rounded-xl shrink-0 flex items-center gap-1.5"
                      >
                        <Download className="w-3.5 h-3.5" /> Import Topology
                      </button>
                    </div>
                  );
                })}
                {!loading && filteredSites.length === 0 && (
                  <p className="text-xs text-neutral-500 text-center py-6">
                    No matching NetBox sites found.
                  </p>
                )}
              </div>
            </div>
          ) : (
            <form onSubmit={handleSaveConfig} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-neutral-400 mb-1.5">
                  NetBox Server URL
                </label>
                <input
                  type="text"
                  required
                  placeholder="https://192.168.141.181"
                  value={netboxConfig.url}
                  onChange={(e) => setNetboxConfig({ ...netboxConfig, url: e.target.value })}
                  className="w-full px-3.5 py-2.5 bg-neutral-800 border border-neutral-700 rounded-xl text-sm text-white focus:outline-none focus:border-cyan-500"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-neutral-400 mb-1.5">
                  NetBox API Token{' '}
                  {netboxConfig.hasToken && (
                    <span className="text-emerald-400">(Saved: {netboxConfig.maskedToken})</span>
                  )}
                </label>
                <input
                  type="password"
                  placeholder={
                    netboxConfig.hasToken
                      ? 'Leave blank to keep saved token'
                      : 'Paste NetBox API token...'
                  }
                  value={netboxConfig.token}
                  onChange={(e) => setNetboxConfig({ ...netboxConfig, token: e.target.value })}
                  className="w-full px-3.5 py-2.5 bg-neutral-800 border border-neutral-700 rounded-xl text-sm text-white font-mono focus:outline-none focus:border-cyan-500"
                />
              </div>

              <div className="p-3.5 rounded-xl bg-[#1a1a1d] border border-neutral-800 space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <div className="text-xs font-semibold text-neutral-200">Background Auto-Sync</div>
                    <div className="text-[11px] text-neutral-500">
                      Automatically synchronize all linked sites with NetBox
                    </div>
                  </div>
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={autoSyncEnabled}
                      onChange={(e) => setAutoSyncEnabled(e.target.checked)}
                      className="w-4 h-4 rounded border-neutral-700 bg-neutral-900 text-cyan-500 focus:ring-0"
                    />
                    <span className="text-xs font-medium text-neutral-300">
                      {autoSyncEnabled ? 'Enabled' : 'Disabled'}
                    </span>
                  </label>
                </div>
                {autoSyncEnabled && (
                  <div className="flex items-center justify-between gap-3 pt-2 border-t border-neutral-800/80">
                    <label className="text-xs text-neutral-400">Sync Interval (seconds)</label>
                    <div className="flex items-center gap-1.5">
                      {[10, 30, 60].map((sec) => (
                        <button
                          key={sec}
                          type="button"
                          onClick={() => setSyncIntervalSec(sec)}
                          className={`px-2 py-1 rounded text-[11px] font-mono border ${
                            Number(syncIntervalSec) === sec
                              ? 'bg-cyan-500/20 border-cyan-500/50 text-cyan-300'
                              : 'bg-neutral-900 border-neutral-700 text-neutral-400 hover:text-white'
                          }`}
                        >
                          {sec}s
                        </button>
                      ))}
                      <input
                        type="number"
                        min={5}
                        max={3600}
                        value={syncIntervalSec}
                        onChange={(e) => setSyncIntervalSec(e.target.value)}
                        className="w-20 px-2.5 py-1 bg-neutral-900 border border-neutral-700 rounded-lg text-xs font-mono text-white text-center focus:outline-none focus:border-cyan-500"
                      />
                    </div>
                  </div>
                )}
              </div>

              <div className="p-3.5 rounded-xl bg-[#1a1a1d] border border-neutral-800 space-y-3" data-testid="tls-settings">
                <div className="flex items-center justify-between">
                  <div>
                    <div className="text-xs font-semibold text-neutral-200">Verify TLS certificate</div>
                    <div className="text-[11px] text-neutral-500">Refuse NetBox when its HTTPS certificate is not trusted (recommended)</div>
                  </div>
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={verifyTls}
                      onChange={(e) => setVerifyTls(e.target.checked)}
                      className="w-4 h-4 rounded border-neutral-700 bg-neutral-900 text-cyan-500 focus:ring-0"
                      data-testid="verify-tls"
                    />
                    <span className="text-xs font-medium text-neutral-300">{verifyTls ? 'On' : 'Off'}</span>
                  </label>
                </div>
                <div className="pt-2 border-t border-neutral-800/80">
                  <label className="text-xs text-neutral-400">CA file on the server (PEM, optional)</label>
                  <input
                    type="text"
                    value={caFile}
                    onChange={(e) => setCaFile(e.target.value)}
                    placeholder="/etc/topoforge/ca.pem"
                    className="mt-1 w-full px-3 py-1.5 bg-neutral-900 border border-neutral-700 rounded-lg text-xs font-mono text-white placeholder-neutral-600 focus:outline-none focus:border-cyan-500"
                    data-testid="ca-file"
                  />
                  <div className="text-[11px] text-neutral-500 mt-1">
                    For a NetBox or Zabbix certificate signed by your own CA. Also used by Zabbix when "Ignore TLS errors" is off. Save, then Test Connection.
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={handleTestConnection}
                  disabled={loading}
                  className="px-4 py-2 bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 text-neutral-200 text-xs font-medium rounded-xl"
                >
                  Test Connection
                </button>
                <button
                  type="submit"
                  disabled={loading}
                  className="px-4 py-2 bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold rounded-xl"
                >
                  Save Settings
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
