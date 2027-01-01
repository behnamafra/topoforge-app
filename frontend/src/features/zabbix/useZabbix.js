import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../../api/client';

export function useZabbix({ activeSiteId, currentUser, isAdmin, layerVisibility, showToast }) {
  const [zabbixData, setZabbixData] = useState(null);
  const [zabbixSyncing, setZabbixSyncing] = useState(false);
  // 9.5.0: traffic on the links of the active site (layer "Link Traffic"), every 30 s
  const [linkTraffic, setLinkTraffic] = useState(null);

  const fetchZabbixSnapshot = useCallback(async () => {
    if (!currentUser) return;
    try {
      const resp = await apiFetch('/zabbix/status');
      if (!resp.ok) return;
      const data = await resp.json();
      setZabbixData(data);
      setZabbixSyncing(Boolean(data.isSyncing));
    } catch (_) {}
  }, [currentUser]);

  useEffect(() => {
    if (!currentUser) {
      setZabbixData(null);
      return;
    }
    fetchZabbixSnapshot();
    const timer = setInterval(fetchZabbixSnapshot, 15000);
    return () => clearInterval(timer);
  }, [currentUser, fetchZabbixSnapshot]);

  const trafficOn = layerVisibility.linkTraffic !== false && Boolean(zabbixData?.configured);
  useEffect(() => {
    if (!currentUser || !activeSiteId || !trafficOn) {
      setLinkTraffic(null);
      return undefined;
    }
    let stop = false;
    const siteId = activeSiteId;
    const load = async () => {
      setLinkTraffic((prev) => (prev && prev.siteId === siteId ? { ...prev, loading: true } : { siteId, loading: true, data: null, error: '' }));
      try {
        const r = await apiFetch(`/zabbix/site/${encodeURIComponent(siteId)}/link-traffic`);
        const d = await r.json().catch(() => ({}));
        if (stop) return;
        if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        setLinkTraffic({ siteId, loading: false, data: d, error: '' });
      } catch (err) {
        if (!stop) setLinkTraffic((prev) => ({ siteId, loading: false, data: prev?.siteId === siteId ? prev.data : null, error: err.message }));
      }
    };
    load();
    const timer = setInterval(load, 30000);
    window.addEventListener('topoforge:site-synced', load);
    return () => {
      stop = true;
      clearInterval(timer);
      window.removeEventListener('topoforge:site-synced', load);
    };
  }, [currentUser, activeSiteId, trafficOn]);

  const saveTrafficThresholds = useCallback(async (th) => {
    const r = await apiFetch('/zabbix/link-traffic/thresholds', { method: 'PUT', body: JSON.stringify(th) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    const r2 = await apiFetch(`/zabbix/site/${encodeURIComponent(activeSiteId)}/link-traffic`);
    const d2 = await r2.json().catch(() => null);
    if (r2.ok && d2) setLinkTraffic({ siteId: activeSiteId, loading: false, data: d2, error: '' });
    showToast(`Traffic thresholds: ${d.warn}% / ${d.crit}%`);
  }, [activeSiteId, showToast]);

  const handleSyncZabbix = useCallback(async () => {
    if (!isAdmin) return;
    setZabbixSyncing(true);
    try {
      const resp = await apiFetch('/zabbix/sync', { method: 'POST' });
      const data = await resp.json();
      if (!resp.ok) {
        throw new Error(data.error || 'Zabbix sync failed');
      }
      setZabbixData(data);
      showToast(`Zabbix synced (${data.summary?.matchedHosts || 0} matched hosts)`);
    } catch (err) {
      showToast(err.message || 'Zabbix sync failed');
    } finally {
      setZabbixSyncing(false);
    }
  }, [isAdmin, showToast]);
  return { zabbixData, setZabbixData, zabbixSyncing, linkTraffic, saveTrafficThresholds, handleSyncZabbix };
}
