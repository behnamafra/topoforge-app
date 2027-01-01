import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../../api/client';

export function usePing({ currentUser, isAdmin, showToast }) {
  const [pingStatuses, setPingStatuses] = useState({});
  const [pingSummary, setPingSummary] = useState(null);
  const [pingConfig, setPingConfig] = useState({ enabled: true, intervalSec: 30, probeMode: 'auto' });
  const [pingRunning, setPingRunning] = useState(false);

  const fetchPingSnapshot = useCallback(async () => {
    if (!currentUser) return;
    try {
      const resp = await apiFetch('/ping/status');
      if (!resp.ok) return;
      const data = await resp.json();
      if (data.statuses) setPingStatuses(data.statuses);
      if (data.summary) setPingSummary(data.summary);
      if (data.config) setPingConfig(data.config);
      setPingRunning(Boolean(data.isRunning));
    } catch (_) {}
  }, [currentUser]);

  useEffect(() => {
    if (!currentUser) {
      setPingStatuses({});
      setPingSummary(null);
      return;
    }
    fetchPingSnapshot();
    const timer = setInterval(fetchPingSnapshot, 10000);
    return () => clearInterval(timer);
  }, [currentUser, fetchPingSnapshot]);

  const handleRunPingNow = useCallback(async () => {
    if (!isAdmin) return;
    setPingRunning(true);
    try {
      const resp = await apiFetch('/ping/run', { method: 'POST' });
      if (resp.ok) {
        const data = await resp.json();
        if (data.statuses) setPingStatuses(data.statuses);
        if (data.summary) setPingSummary(data.summary);
        if (data.config) setPingConfig(data.config);
        showToast('Live ping check completed');
      }
    } catch (_) {
      showToast('Failed to run ping check');
    } finally {
      setPingRunning(false);
    }
  }, [isAdmin, showToast]);

  const handleUpdatePingConfig = useCallback(
    async (patch) => {
      if (!isAdmin) return;
      try {
        const resp = await apiFetch('/ping/config', {
          method: 'PUT',
          body: JSON.stringify(patch)
        });
        if (resp.ok) {
          const data = await resp.json();
          if (data.statuses) setPingStatuses(data.statuses);
          if (data.summary) setPingSummary(data.summary);
          if (data.config) setPingConfig(data.config);
          showToast('Ping monitor settings updated');
        }
      } catch (_) {
        showToast('Failed to update ping monitor settings');
      }
    },
    [isAdmin, showToast]
  );
  return { pingStatuses, pingSummary, pingConfig, pingRunning, handleRunPingNow, handleUpdatePingConfig };
}
