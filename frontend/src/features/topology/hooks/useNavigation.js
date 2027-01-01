import { useCallback } from 'react';
import { NODE_CENTER_OFFSET } from '../../../constants/topology';

export function useNavigation({ activeSiteId, activeSiteIdRef, canvasWrapperRef, clearAllSelections, localNodePositions, localZoneRects, nodes, setActiveSiteId, setHighlightedNodeId, setPanOffset, setSelectedLinkId, setSelectedNodeIds, setSelectedZoneIds, showToast, sites, updateSiteViewport, zoomScale }) {
  // --- Focus / Jump Helpers ---
  const focusOnPoint = useCallback(
    (x, y, targetZoom = Math.max(zoomScale, 1), targetSiteId = activeSiteIdRef.current) => {
      if (!canvasWrapperRef.current) return;
      const rect = canvasWrapperRef.current.getBoundingClientRect();
      updateSiteViewport(targetSiteId, () => ({
        zoomScale: targetZoom,
        panOffset: {
          x: rect.width / 2 - x * targetZoom,
          y: rect.height / 2 - y * targetZoom
        }
      }));
    },
    [zoomScale, updateSiteViewport]
  );

  const handleJumpToRemoteSite = useCallback(
    (peerNode) => {
      const targetSite = sites.find(
        (s) =>
          (peerNode.remoteSiteId && s.id === peerNode.remoteSiteId) ||
          (peerNode.remoteSiteSlug && s.netboxSiteSlug === peerNode.remoteSiteSlug) ||
          (peerNode.remoteSiteName &&
            s.name.toLowerCase() === peerNode.remoteSiteName.toLowerCase())
      );

      if (!targetSite) {
        showToast(
          peerNode.remoteSiteName
            ? `Site "${peerNode.remoteSiteName}" is not in TopoForge yet.`
            : 'No target site linked to this Remote Peer yet.'
        );
        return;
      }

      setActiveSiteId(targetSite.id);
      clearAllSelections();

      const targetDevice = nodes.find(
        (n) =>
          n.siteId === targetSite.id &&
          ((peerNode.remoteNodeId && n.id === peerNode.remoteNodeId) ||
            (peerNode.netboxDeviceId &&
              Number(n.netboxDeviceId) === Number(peerNode.netboxDeviceId)) ||
            (n.type !== 'remote_peer' &&
              n.name.toLowerCase() === peerNode.name.toLowerCase()))
      );

      if (targetDevice) {
        const pos = localNodePositions[targetDevice.id] || {
          x: targetDevice.x,
          y: targetDevice.y
        };
        focusOnPoint(pos.x + NODE_CENTER_OFFSET, pos.y + NODE_CENTER_OFFSET, Math.max(zoomScale, 1), targetSite.id);
        setSelectedNodeIds([targetDevice.id]);
        setHighlightedNodeId(targetDevice.id);
        setTimeout(() => setHighlightedNodeId(null), 2600);
        showToast(`Jumped to ${targetSite.name} → ${targetDevice.name}`);
      } else {
        setPanOffset({ x: 0, y: 0 }, targetSite.id);
        showToast(`Switched to site "${targetSite.name}"`);
      }
    },
    [sites, nodes, localNodePositions, setActiveSiteId, clearAllSelections, focusOnPoint, showToast]
  );

  const handleQuickSearchSelect = useCallback(
    (res) => {
      const destinationSiteId = res.siteId || activeSiteId;
      if (destinationSiteId && destinationSiteId !== activeSiteId) {
        setActiveSiteId(destinationSiteId);
      }
      clearAllSelections();

      if (res.kind === 'node') {
        const pos = localNodePositions[res.item.id] || { x: res.item.x, y: res.item.y };
        focusOnPoint(pos.x + NODE_CENTER_OFFSET, pos.y + NODE_CENTER_OFFSET, 1.1, destinationSiteId);
        setSelectedNodeIds([res.item.id]);
        setHighlightedNodeId(res.item.id);
        setTimeout(() => setHighlightedNodeId(null), 2600);
      } else if (res.kind === 'zone') {
        const r = localZoneRects[res.item.id] || res.item;
        focusOnPoint(r.x + r.width / 2, r.y + r.height / 2, 1, destinationSiteId);
        setSelectedZoneIds([res.item.id]);
      } else if (res.kind === 'link') {
        const src = nodes.find((n) => n.id === res.item.sourceId);
        const dst = nodes.find((n) => n.id === res.item.targetId);
        if (src && dst) {
          const sPos = localNodePositions[src.id] || { x: src.x, y: src.y };
          const tPos = localNodePositions[dst.id] || { x: dst.x, y: dst.y };
          focusOnPoint(
            (sPos.x + tPos.x) / 2 + NODE_CENTER_OFFSET,
            (sPos.y + tPos.y) / 2 + NODE_CENTER_OFFSET,
            1.1,
            destinationSiteId
          );
        }
        setSelectedLinkId(res.item.id);
      }
    },
    [activeSiteId, setActiveSiteId, clearAllSelections, localNodePositions, localZoneRects, nodes, focusOnPoint]
  );
  return { focusOnPoint, handleJumpToRemoteSite, handleQuickSearchSelect };
}
