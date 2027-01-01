import { exportSiteAsJson, exportSiteAsPng, exportSiteAsSvg } from '../../../utils/exportDiagram';

export function useExport({ activeAnnotations, activeLinks, activeNodes, activeSite, activeZones, localAnnotationRects, localNodePositions, localZoneRects, showToast }) {
  // --- Share & Export Handlers ---
  const handleCopyDeepLink = async () => {
    if (!activeSite) return;
    const queryParam = activeSite.netboxSiteSlug
      ? `site_slug=${encodeURIComponent(activeSite.netboxSiteSlug)}`
      : `site=${encodeURIComponent(activeSite.id)}`;
    const shareUrl = `${window.location.origin}${window.location.pathname}?${queryParam}`;

    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(shareUrl);
      } else {
        const textArea = document.createElement('textarea');
        textArea.value = shareUrl;
        textArea.style.position = 'fixed';
        textArea.style.left = '-9999px';
        document.body.appendChild(textArea);
        textArea.select();
        document.execCommand('copy');
        document.body.removeChild(textArea);
      }
      showToast('Copied direct site link');
    } catch (_) {
      showToast('Could not copy link');
    }
  };

  const getExportParams = () => ({
    site: activeSite,
    nodes: activeNodes,
    links: activeLinks,
    zones: activeZones,
    annotations: activeAnnotations,
    localNodePositions,
    localZoneRects,
    localAnnotationRects
  });

  const handleExportJson = () => {
    exportSiteAsJson(getExportParams());
    showToast(`Exported "${activeSite?.name}" as JSON`);
  };

  const handleExportSvg = () => {
    exportSiteAsSvg(getExportParams());
    showToast(`Exported "${activeSite?.name}" as SVG`);
  };

  const handleExportPng = async () => {
    try {
      await exportSiteAsPng(getExportParams());
      showToast(`Exported "${activeSite?.name}" as PNG (2x)`);
    } catch (_) {
      showToast('Failed to export PNG image');
    }
  };
  return { handleCopyDeepLink, handleExportJson, handleExportSvg, handleExportPng };
}
