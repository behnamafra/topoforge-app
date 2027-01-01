import { useCallback, useState } from 'react';

// Canvas layers (ports, badges, zones, ping, Zabbix, traffic...): shown or hidden, remembered in this browser
const LAYER_VISIBILITY_STORAGE_KEY = 'topoforge_layer_visibility';
const DEFAULT_LAYER_VISIBILITY = {
  portLabels: true,
  linkBadges: true,
  zones: true,
  annotations: true,
  netboxBadges: true,
  pingStatus: true,
  zabbixAlerts: true,
  linkTraffic: true
};

function loadSavedLayerVisibility() {
  try {
    const raw = localStorage.getItem(LAYER_VISIBILITY_STORAGE_KEY);
    return raw ? { ...DEFAULT_LAYER_VISIBILITY, ...JSON.parse(raw) } : { ...DEFAULT_LAYER_VISIBILITY };
  } catch (_) {
    return { ...DEFAULT_LAYER_VISIBILITY };
  }
}

export function useLayerVisibility() {
  const [layerVisibility, setLayerVisibility] = useState(() => loadSavedLayerVisibility());
  const handleToggleLayer = useCallback((layerKey) => {
    setLayerVisibility((prev) => {
      const next = { ...prev, [layerKey]: !prev[layerKey] };
      try {
        localStorage.setItem(LAYER_VISIBILITY_STORAGE_KEY, JSON.stringify(next));
      } catch (_) {}
      return next;
    });
  }, []);

  const handleResetLayers = useCallback(() => {
    const next = { ...DEFAULT_LAYER_VISIBILITY };
    setLayerVisibility(next);
    try {
      localStorage.setItem(LAYER_VISIBILITY_STORAGE_KEY, JSON.stringify(next));
    } catch (_) {}
  }, []);
  return { layerVisibility, setLayerVisibility, handleToggleLayer, handleResetLayers };
}
