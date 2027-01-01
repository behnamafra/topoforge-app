import { useCallback, useEffect, useRef, useState } from 'react';

// Pan and zoom of each site, remembered in this browser
const VIEWPORTS_STORAGE_KEY = 'topoforge_site_viewports';

function loadSavedViewports() {
  try {
    const raw = localStorage.getItem(VIEWPORTS_STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch (_) {
    return {};
  }
}

function saveAllViewports(viewports) {
  try {
    localStorage.setItem(VIEWPORTS_STORAGE_KEY, JSON.stringify(viewports));
  } catch (_) {}
}

export function useSiteViewports(activeSiteId) {
  const [siteViewports, setSiteViewports] = useState(() => loadSavedViewports());
  const activeSiteIdRef = useRef(activeSiteId);
  activeSiteIdRef.current = activeSiteId;

  const currentViewport = (activeSiteId && siteViewports[activeSiteId]) || {
    zoomScale: 1,
    panOffset: { x: 0, y: 0 }
  };
  const zoomScale = currentViewport.zoomScale;
  const panOffset = currentViewport.panOffset;

  const updateSiteViewport = useCallback((targetSiteId, updater) => {
    if (!targetSiteId) return;
    setSiteViewports((prev) => {
      const curr = prev[targetSiteId] || { zoomScale: 1, panOffset: { x: 0, y: 0 } };
      return {
        ...prev,
        [targetSiteId]: updater(curr)
      };
    });
  }, []);

  const setZoomScale = useCallback(
    (valueOrFn, targetSiteId = activeSiteIdRef.current) => {
      updateSiteViewport(targetSiteId, (curr) => ({
        ...curr,
        zoomScale: typeof valueOrFn === 'function' ? valueOrFn(curr.zoomScale) : valueOrFn
      }));
    },
    [updateSiteViewport]
  );

  const setPanOffset = useCallback(
    (valueOrFn, targetSiteId = activeSiteIdRef.current) => {
      updateSiteViewport(targetSiteId, (curr) => ({
        ...curr,
        panOffset: typeof valueOrFn === 'function' ? valueOrFn(curr.panOffset) : valueOrFn
      }));
    },
    [updateSiteViewport]
  );

  // --- Persist Per-Site Pan/Zoom Viewports to localStorage ---
  useEffect(() => {
    const timer = setTimeout(() => {
      saveAllViewports(siteViewports);
    }, 150);
    return () => clearTimeout(timer);
  }, [siteViewports]);

  return { activeSiteIdRef, zoomScale, panOffset, updateSiteViewport, setZoomScale, setPanOffset };
}
