import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../../api/client';
import { pokeActivity } from '../../components/layout/ActivityBar';

export function useDiscoveryUi({ showToast }) {
  const [discoveryModalOpen, setDiscoveryModalOpen] = useState(false);
  const [discoveryTab, setDiscoveryTab] = useState({ tab: null, key: 0 });
  // 9.7.0: the device panel, the right-click menu and alerts open Device Discovery › Configs, or start a backup
  useEffect(() => {
    const open = (e) => {
      setDiscoveryTab((t) => ({ tab: 'configs', key: t.key + 1, focus: e.detail?.targetId || null }));
      setDiscoveryModalOpen(true);
    };
    const backup = async (e) => {
      const { nodeId, name } = e.detail || {};
      try {
        const resp = await apiFetch('/configs/backup', { method: 'POST', body: JSON.stringify({ nodeId }) });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
        showToast(`Backing up the configuration of ${name || 'the device'}… (Device Discovery › Configs)`);
        window.dispatchEvent(new CustomEvent('topoforge:config-backup-queued', { detail: { nodeId, job: data.jobs?.[0] } }));
      } catch (err) {
        showToast(`Config backup: ${err.message}`);
      }
    };
    window.addEventListener('topoforge:open-configs', open);
    window.addEventListener('topoforge:backup-config', backup);
    return () => {
      window.removeEventListener('topoforge:open-configs', open);
      window.removeEventListener('topoforge:backup-config', backup);
    };
  }, [showToast]);

  // 8.4.0: right-click > "Read device now": collector read -> automatic NetBox changes -> topology update
  const handleReadDevice = useCallback(async (node) => {
    try {
      const r = await apiFetch('/discovery/device-reads', { method: 'POST', body: JSON.stringify({ nodeId: node.id }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      showToast(d.already ? `"${node.name}" is already being read (see Activity)` : `Reading "${node.name}"… progress in Activity, bottom right`);
      pokeActivity();
    } catch (err) {
      showToast(`Read device: ${err.message}`);
    }
  }, [showToast]);
  return { discoveryModalOpen, setDiscoveryModalOpen, discoveryTab, setDiscoveryTab, handleReadDevice };
}
