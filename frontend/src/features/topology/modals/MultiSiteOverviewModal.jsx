import React, { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import {
  X,
  Globe2,
  Network,
  ArrowUpRight,
  Search,
  ZoomIn,
  ZoomOut,
  RotateCcw,
  ArrowLeftRight,
  ArrowRight,
  Server,
  Layers
} from 'lucide-react';
import { resolveLinkStrokeColor, resolveLinkDashArray } from '../../../constants/topology';
import { apiFetch } from '../../../api/client';
const OVERVIEW_LAYOUT_STORAGE_KEY = 'topoforge_multisite_overview_layout';

const CARD_WIDTH = 244;
const CARD_HEIGHT = 136;

function computeInitialPositions(siteItems) {
  const positions = {};
  const count = siteItems.length;
  if (count === 0) return positions;

  if (count === 1) {
    positions[siteItems[0].id] = { x: 360, y: 210 };
    return positions;
  }

  if (count === 2) {
    positions[siteItems[0].id] = { x: 170, y: 210 };
    positions[siteItems[1].id] = { x: 560, y: 210 };
    return positions;
  }

  const centerX = 480;
  const centerY = 275;
  const radiusX = Math.min(360, Math.max(230, count * 46));
  const radiusY = Math.min(215, Math.max(155, count * 30));

  siteItems.forEach((site, idx) => {
    const angle = -Math.PI / 2 + (2 * Math.PI * idx) / count;
    positions[site.id] = {
      x: Math.round(centerX + radiusX * Math.cos(angle) - CARD_WIDTH / 2),
      y: Math.round(centerY + radiusY * Math.sin(angle) - CARD_HEIGHT / 2)
    };
  });

  return positions;
}

export default function MultiSiteOverviewModal({
  isOpen,
  sites,
  nodes,
  links,
  zones,
  activeSiteId,
  onSelectSite,
  onJumpToDevice,
  onClose
}) {
  const [searchQuery, setSearchQuery] = useState('');
  const [zoom, setZoom] = useState(1);
  const [cardPositions, setCardPositions] = useState({});
  const [draggingCard, setDraggingCard] = useState(null);
  const [selectedEdgeKey, setSelectedEdgeKey] = useState(null);
  const [selectedSiteCardId, setSelectedSiteCardId] = useState(null);
  const [layoutSavedBadge, setLayoutSavedBadge] = useState(false);
  const saveTimerRef = useRef(null);
  const persistOverviewLayout = useCallback((nextPositions, nextZoom) => {
    try { localStorage.setItem(OVERVIEW_LAYOUT_STORAGE_KEY, JSON.stringify({ positions: nextPositions, zoom: nextZoom })); } catch (_) {}
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      apiFetch('/overview-layout', { method: 'PUT', body: JSON.stringify({ positions: nextPositions, zoom: nextZoom }) })
        .then((r) => { if (r && r.ok) { setLayoutSavedBadge(true); setTimeout(() => setLayoutSavedBadge(false), 1800); } })
        .catch(() => {});
    }, 250);
  }, []);

  // Build unified site list (including virtual external sites referenced by remote peers if any)
  const overviewGraph = useMemo(() => {
    const siteMap = new Map();
    sites.forEach((s) => {
      siteMap.set(s.id, {
        ...s,
        isVirtual: false
      });
    });

    const findTargetSite = (peer) => {
      if (peer.remoteSiteId && siteMap.has(peer.remoteSiteId)) {
        return siteMap.get(peer.remoteSiteId);
      }
      if (peer.remoteSiteSlug) {
        const bySlug = Array.from(siteMap.values()).find(
          (s) => s.netboxSiteSlug && s.netboxSiteSlug === peer.remoteSiteSlug
        );
        if (bySlug) return bySlug;
      }
      if (peer.remoteSiteName) {
        const targetLower = peer.remoteSiteName.trim().toLowerCase();
        const byName = Array.from(siteMap.values()).find(
          (s) => s.name.trim().toLowerCase() === targetLower
        );
        if (byName) return byName;
      }
      return null;
    };

    const virtualSites = new Map();
    const rawConnections = [];

    const remotePeers = nodes.filter((n) => n.type === 'remote_peer');
    remotePeers.forEach((peer) => {
      const sourceSite = siteMap.get(peer.siteId);
      if (!sourceSite) return;

      let targetSite = findTargetSite(peer);
      if (!targetSite) {
        const extName = (peer.remoteSiteName || 'External Site').trim();
        const virtId = `virtual::${extName.toLowerCase()}`;
        if (!virtualSites.has(virtId)) {
          virtualSites.set(virtId, {
            id: virtId,
            name: extName,
            isVirtual: true
          });
        }
        targetSite = virtualSites.get(virtId);
      }

      if (targetSite.id === sourceSite.id) return;

      // Find local link(s) attached to this remote_peer node for port/capacity/color metadata
      const attachedLinks = links.filter(
        (l) => l.siteId === sourceSite.id && (l.sourceId === peer.id || l.targetId === peer.id)
      );
      const primaryLink = attachedLinks[0] || null;
      const anchorNodeId = primaryLink
        ? primaryLink.sourceId === peer.id
          ? primaryLink.targetId
          : primaryLink.sourceId
        : null;
      const anchorNode = anchorNodeId ? nodes.find((n) => n.id === anchorNodeId) : null;

      rawConnections.push({
        id: peer.id,
        fromSiteId: sourceSite.id,
        fromSiteName: sourceSite.name,
        toSiteId: targetSite.id,
        toSiteName: targetSite.name,
        peerNodeId: peer.id,
        peerName: peer.name,
        remoteNodeId: peer.remoteNodeId || '',
        localDeviceName: anchorNode?.name || '',
        localDeviceId: anchorNode?.id || '',
        sourcePort: primaryLink?.sourcePort || '',
        targetPort: primaryLink?.targetPort || '',
        capacity: primaryLink?.capacity || '',
        label: primaryLink?.label || '',
        color: primaryLink?.color || '',
        dashStyle: primaryLink?.dashStyle || 'solid',
        type: primaryLink?.type || 'standard'
      });
    });

    const allSites = [...Array.from(siteMap.values()), ...Array.from(virtualSites.values())];

    // Group connections between each pair of sites, merging reciprocal links
    const edgeGroups = new Map();
    rawConnections.forEach((conn) => {
      const pairKey = [conn.fromSiteId, conn.toSiteId].sort().join('::');
      if (!edgeGroups.has(pairKey)) {
        edgeGroups.set(pairKey, {
          key: pairKey,
          siteAId: conn.fromSiteId,
          siteBId: conn.toSiteId,
          circuits: []
        });
      }
      const group = edgeGroups.get(pairKey);

      // Check if an existing circuit in the opposite direction matches this reciprocal peer
      const reciprocalMatch = group.circuits.find(
        (c) =>
          !c.isBidirectional &&
          c.fromSiteId === conn.toSiteId &&
          c.toSiteId === conn.fromSiteId &&
          ((c.remoteNodeId && c.remoteNodeId === conn.localDeviceId) ||
            (conn.remoteNodeId && conn.remoteNodeId === c.localDeviceId) ||
            (c.capacity === conn.capacity && c.label === conn.label))
      );

      if (reciprocalMatch) {
        reciprocalMatch.isBidirectional = true;
        reciprocalMatch.reversePeerName = conn.peerName;
        reciprocalMatch.reverseDeviceName = conn.localDeviceName;
        reciprocalMatch.reversePort = conn.sourcePort || conn.targetPort;
      } else {
        group.circuits.push({
          ...conn,
          isBidirectional: false
        });
      }
    });

    // Per-site metrics
    const statsBySite = {};
    allSites.forEach((s) => {
      if (s.isVirtual) {
        statsBySite[s.id] = {
          devices: 0,
          remotePeers: 0,
          links: 0,
          zones: 0,
          activeNb: 0,
          offlineNb: 0
        };
        return;
      }
      const siteNodes = nodes.filter((n) => n.siteId === s.id);
      const localDevices = siteNodes.filter((n) => n.type !== 'remote_peer');
      const peerCount = siteNodes.filter((n) => n.type === 'remote_peer').length;
      const siteLinks = links.filter((l) => l.siteId === s.id);
      const siteZones = zones.filter((z) => z.siteId === s.id);

      let activeNb = 0;
      let offlineNb = 0;
      localDevices.forEach((d) => {
        const st = (d.netboxStatus || '').toLowerCase();
        if (st === 'active') activeNb += 1;
        else if (st === 'offline' || st === 'failed') offlineNb += 1;
      });

      statsBySite[s.id] = {
        devices: localDevices.length,
        remotePeers: peerCount,
        links: siteLinks.length,
        zones: siteZones.length,
        activeNb,
        offlineNb
      };
    });

    return {
      allSites,
      edges: Array.from(edgeGroups.values()),
      statsBySite,
      totalCircuits: Array.from(edgeGroups.values()).reduce(
        (sum, g) => sum + g.circuits.length,
        0
      )
    };
  }, [sites, nodes, links, zones]);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    const applySaved = (savedPos = {}, savedZoom = null) => {
      if (cancelled) return;
      if (typeof savedZoom === 'number' && savedZoom >= 0.5 && savedZoom <= 1.6) setZoom(savedZoom);
      setCardPositions((prev) => {
        const defaults = computeInitialPositions(overviewGraph.allSites);
        const merged = {};
        overviewGraph.allSites.forEach((s) => { merged[s.id] = savedPos[s.id] || prev[s.id] || defaults[s.id] || { x: 120, y: 120 }; });
        return merged;
      });
    };
    try {
      const raw = localStorage.getItem(OVERVIEW_LAYOUT_STORAGE_KEY);
      if (raw) { const p = JSON.parse(raw); applySaved(p.positions || {}, p.zoom); } else applySaved({}, null);
    } catch { applySaved({}, null); }
    apiFetch('/overview-layout').then((r) => (r && r.ok ? r.json() : null)).then((d) => {
      if (d && d.positions) {
        applySaved(d.positions, d.zoom);
        try { localStorage.setItem(OVERVIEW_LAYOUT_STORAGE_KEY, JSON.stringify({ positions: d.positions, zoom: d.zoom || 1 })); } catch (_) {}
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [isOpen, overviewGraph.allSites]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const q = searchQuery.trim().toLowerCase();
  const matchingSiteIds = new Set(
    overviewGraph.allSites
      .filter((s) => {
        if (!q) return true;
        if (s.name.toLowerCase().includes(q)) return true;
        if ((s.netboxSiteSlug || '').toLowerCase().includes(q)) return true;
        const siteNodes = nodes.filter((n) => n.siteId === s.id);
        return siteNodes.some((n) => n.name.toLowerCase().includes(q));
      })
      .map((s) => s.id)
  );

  const selectedEdge = selectedEdgeKey
    ? overviewGraph.edges.find((e) => e.key === selectedEdgeKey) || null
    : null;

  const selectedSiteObj = selectedSiteCardId
    ? overviewGraph.allSites.find((s) => s.id === selectedSiteCardId) || null
    : null;

  const handlePointerMove = (e) => {
    if (!draggingCard) return;
    const dx = (e.clientX - draggingCard.startX) / zoom;
    const dy = (e.clientY - draggingCard.startY) / zoom;
    setCardPositions((prev) => ({
      ...prev,
      [draggingCard.id]: {
        x: Math.max(20, Math.round(draggingCard.initX + dx)),
        y: Math.max(20, Math.round(draggingCard.initY + dy))
      }
    }));
  };

  const handlePointerUp = () => {
    if (draggingCard) { setDraggingCard(null); persistOverviewLayout(cardPositions, zoom); }
  };

  return (
    <div
      className="fixed inset-0 bg-black/75 backdrop-blur-sm flex items-center justify-center z-[115] p-3 md:p-6"
      onClick={onClose}
    >
      <div
        className="bg-[#1b1b1d] border border-neutral-800 rounded-2xl shadow-2xl w-full max-w-6xl h-[88vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Header */}
        <div className="px-5 py-3.5 border-b border-neutral-800 bg-[#252526] flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-cyan-500/15 border border-cyan-500/35 flex items-center justify-center text-cyan-400">
              <Globe2 className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-white flex items-center gap-2">
                <span>Multi-Site Topology Overview</span>
                <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-neutral-800 text-neutral-300 border border-neutral-700">
                  {sites.length} {sites.length === 1 ? 'Site' : 'Sites'} •{' '}
                  {overviewGraph.totalCircuits} Inter-Site{' '}
                  {overviewGraph.totalCircuits === 1 ? 'Link' : 'Links'}
                </span>
              </h2>
              <p className="text-xs text-neutral-400">
                Global view of inter-site peer connections • Click a site or link to inspect, or
                double-click a site to open
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {layoutSavedBadge && <span className="px-2 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/35 text-[11px] text-emerald-300 font-medium">Layout Saved</span>}
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-neutral-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter sites or devices..."
                className="pl-8 pr-3 py-1.5 bg-[#1e1e1e] border border-neutral-700 rounded-lg text-xs text-white placeholder-neutral-500 focus:outline-none focus:border-cyan-500 w-44 sm:w-56"
              />
            </div>

            <div className="flex items-center bg-[#1e1e1e] border border-neutral-800 rounded-lg p-1">
              <button
                type="button"
                onClick={() => { const nz = Math.max(0.5, Number((zoom - 0.1).toFixed(2))); setZoom(nz); persistOverviewLayout(cardPositions, nz); }}
                className="p-1 text-neutral-400 hover:text-white rounded"
                title="Zoom Out"
              >
                <ZoomOut className="w-3.5 h-3.5" />
              </button>
              <span className="text-[11px] text-neutral-400 w-10 text-center">
                {Math.round(zoom * 100)}%
              </span>
              <button
                type="button"
                onClick={() => { const nz = Math.min(1.6, Number((zoom + 0.1).toFixed(2))); setZoom(nz); persistOverviewLayout(cardPositions, nz); }}
                className="p-1 text-neutral-400 hover:text-white rounded"
                title="Zoom In"
              >
                <ZoomIn className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => { const rp = computeInitialPositions(overviewGraph.allSites); setZoom(1); setCardPositions(rp); persistOverviewLayout(rp, 1); }}
                className="p-1 text-cyan-400 hover:text-cyan-300 border-l border-neutral-800 ml-1 pl-1.5"
                title="Reset Auto-Layout"
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </button>
            </div>

            <button
              onClick={onClose}
              className="p-1.5 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-lg transition-colors"
              title="Close Overview (Esc)"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Interactive Graph Canvas */}
        <div
          className="flex-1 relative overflow-auto bg-[#171719] select-none"
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerLeave={handlePointerUp}
          onClick={() => {
            setSelectedEdgeKey(null);
            setSelectedSiteCardId(null);
          }}
          style={{
            backgroundImage: 'radial-gradient(circle at 1px 1px, #2e2e32 1px, transparent 0)',
            backgroundSize: `${24 * zoom}px ${24 * zoom}px`
          }}
        >
          <div
            className="relative min-w-[1040px] min-h-[620px] origin-top-left"
            style={{ transform: `scale(${zoom})` }}
          >
            {/* Inter-Site Links SVG Layer */}
            <svg className="absolute inset-0 w-full h-full overflow-visible pointer-events-none">
              {overviewGraph.edges.map((edge) => {
                const posA = cardPositions[edge.siteAId];
                const posB = cardPositions[edge.siteBId];
                if (!posA || !posB) return null;

                const x1 = posA.x + CARD_WIDTH / 2;
                const y1 = posA.y + CARD_HEIGHT / 2;
                const x2 = posB.x + CARD_WIDTH / 2;
                const y2 = posB.y + CARD_HEIGHT / 2;

                const dx = x2 - x1;
                const dy = y2 - y1;
                const len = Math.hypot(dx, dy) || 1;
                const nx = -dy / len;
                const ny = dx / len;

                const isSelected = selectedEdgeKey === edge.key;
                const isDimmed =
                  q &&
                  !matchingSiteIds.has(edge.siteAId) &&
                  !matchingSiteIds.has(edge.siteBId);

                const total = edge.circuits.length;

                return (
                  <g
                    key={edge.key}
                    className={`pointer-events-auto cursor-pointer transition-opacity ${
                      isDimmed ? 'opacity-20' : 'opacity-100'
                    }`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedEdgeKey(edge.key);
                      setSelectedSiteCardId(null);
                    }}
                  >
                    {edge.circuits.map((circuit, idx) => {
                      const offsetIndex = idx - (total - 1) / 2;
                      const curveOffset = offsetIndex * 34;
                      const midX = (x1 + x2) / 2 + nx * curveOffset;
                      const midY = (y1 + y2) / 2 + ny * curveOffset;
                      const pathD =
                        Math.abs(curveOffset) < 1
                          ? `M ${x1} ${y1} L ${x2} ${y2}`
                          : `M ${x1} ${y1} Q ${midX} ${midY} ${x2} ${y2}`;

                      const stroke = isSelected
                        ? '#38bdf8'
                        : circuit.color
                        ? resolveLinkStrokeColor(circuit)
                        : '#06b6d4';
                      const dashArr = resolveLinkDashArray(circuit.dashStyle);

                      const badgeParts = [];
                      if (circuit.label) badgeParts.push(circuit.label);
                      if (circuit.capacity) badgeParts.push(circuit.capacity);
                      if (badgeParts.length === 0) {
                        badgeParts.push(
                          circuit.isBidirectional ? 'Inter-Site ↔' : 'Inter-Site →'
                        );
                      }
                      const badgeText = badgeParts.join(' • ');
                      const badgeW = badgeText.length * 6.5 + 16;

                      return (
                        <g key={circuit.id}>
                          <path
                            d={pathD}
                            fill="none"
                            stroke="transparent"
                            strokeWidth="16"
                          />
                          {isSelected && (
                            <path
                              d={pathD}
                              fill="none"
                              stroke="#38bdf8"
                              strokeOpacity="0.28"
                              strokeWidth="9"
                            />
                          )}
                          <path
                            d={pathD}
                            fill="none"
                            stroke={stroke}
                            strokeWidth={isSelected ? '3' : '2.2'}
                            strokeDasharray={dashArr === 'none' ? undefined : dashArr}
                          />

                          <g transform={`translate(${midX}, ${midY})`}>
                            <rect
                              x={-badgeW / 2}
                              y="-10"
                              width={badgeW}
                              height="20"
                              rx="10"
                              fill="#09090b"
                              stroke={isSelected ? '#38bdf8' : stroke}
                              strokeWidth="1.2"
                            />
                            <text
                              textAnchor="middle"
                              dominantBaseline="central"
                              fill="#e0f2fe"
                              fontSize="10"
                              fontWeight="600"
                              fontFamily="sans-serif"
                            >
                              {badgeText}
                            </text>
                          </g>
                        </g>
                      );
                    })}
                  </g>
                );
              })}
            </svg>

            {/* Site Cards Layer */}
            {overviewGraph.allSites.map((site) => {
              const pos = cardPositions[site.id] || { x: 100, y: 100 };
              const stats = overviewGraph.statsBySite[site.id] || {
                devices: 0,
                remotePeers: 0,
                links: 0,
                zones: 0,
                activeNb: 0,
                offlineNb: 0
              };
              const isCurrent = site.id === activeSiteId;
              const isCardSelected = selectedSiteCardId === site.id;
              const isDimmed = q && !matchingSiteIds.has(site.id);

              return (
                <div
                  key={site.id}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    setSelectedSiteCardId(site.id);
                    setSelectedEdgeKey(null);
                    setDraggingCard({
                      id: site.id,
                      startX: e.clientX,
                      startY: e.clientY,
                      initX: pos.x,
                      initY: pos.y
                    });
                  }}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    if (!site.isVirtual) {
                      onSelectSite(site.id);
                      onClose();
                    }
                  }}
                  style={{
                    left: `${pos.x}px`,
                    top: `${pos.y}px`,
                    width: `${CARD_WIDTH}px`,
                    height: `${CARD_HEIGHT}px`,
                    zIndex: isCardSelected || draggingCard?.id === site.id ? 30 : 15
                  }}
                  className={`absolute rounded-2xl p-3.5 transition-opacity cursor-grab active:cursor-grabbing flex flex-col justify-between shadow-xl ${
                    isDimmed ? 'opacity-25' : 'opacity-100'
                  } ${
                    site.isVirtual
                      ? 'bg-cyan-950/35 border-2 border-dashed border-cyan-500/50'
                      : isCurrent
                      ? 'bg-[#232732] border-2 border-blue-500 shadow-[0_0_24px_rgba(59,130,246,0.22)]'
                      : isCardSelected
                      ? 'bg-[#252528] border-2 border-cyan-400'
                      : 'bg-[#222225] border border-neutral-700/80 hover:border-neutral-500'
                  }`}
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <Network
                          className={`w-4 h-4 shrink-0 ${
                            site.isVirtual
                              ? 'text-cyan-400'
                              : isCurrent
                              ? 'text-blue-400'
                              : 'text-neutral-400'
                          }`}
                        />
                        <h3 className="text-sm font-semibold text-white truncate" title={site.name}>
                          {site.name}
                        </h3>
                      </div>

                      {isCurrent && (
                        <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded bg-blue-500/20 text-blue-300 border border-blue-500/40 shrink-0">
                          Current
                        </span>
                      )}
                      {site.isVirtual && (
                        <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded bg-cyan-500/20 text-cyan-300 border border-cyan-500/40 shrink-0">
                          External
                        </span>
                      )}
                    </div>

                    {site.netboxSiteSlug && (
                      <div className="mt-1 flex items-center gap-1.5 text-[10px] text-cyan-300/90">
                        <Server className="w-3 h-3" />
                        <span className="truncate font-mono">NetBox: {site.netboxSiteSlug}</span>
                      </div>
                    )}
                  </div>

                  {!site.isVirtual ? (
                    <div className="space-y-2">
                      <div className="grid grid-cols-3 gap-1.5 text-center bg-neutral-900/80 rounded-lg py-1.5 px-2 border border-neutral-800">
                        <div>
                          <div className="text-xs font-bold text-white">{stats.devices}</div>
                          <div className="text-[10px] text-neutral-500">Devices</div>
                        </div>
                        <div className="border-x border-neutral-800">
                          <div className="text-xs font-bold text-neutral-200">{stats.links}</div>
                          <div className="text-[10px] text-neutral-500">Links</div>
                        </div>
                        <div>
                          <div className="text-xs font-bold text-cyan-300">{stats.remotePeers}</div>
                          <div className="text-[10px] text-neutral-500">Peers</div>
                        </div>
                      </div>

                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2 text-[10px]">
                          {stats.activeNb > 0 && (
                            <span className="inline-flex items-center gap-1 text-emerald-400">
                              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                              {stats.activeNb} up
                            </span>
                          )}
                          {stats.offlineNb > 0 && (
                            <span className="inline-flex items-center gap-1 text-red-400">
                              <span className="w-1.5 h-1.5 rounded-full bg-red-400" />
                              {stats.offlineNb} down
                            </span>
                          )}
                          {stats.activeNb === 0 && stats.offlineNb === 0 && (
                            <span className="text-neutral-500 flex items-center gap-1">
                              <Layers className="w-3 h-3" /> {stats.zones} zones
                            </span>
                          )}
                        </div>

                        <button
                          type="button"
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectSite(site.id);
                            onClose();
                          }}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-blue-600/20 hover:bg-blue-600 text-blue-300 hover:text-white text-[11px] font-medium transition-colors"
                        >
                          <span>Open Site</span>
                          <ArrowUpRight className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="text-[11px] text-cyan-200/75 bg-cyan-950/40 rounded-lg p-2 border border-cyan-500/25">
                      Referenced via Remote Site Peer (not yet imported as a standalone site)
                    </div>
                  )}
                </div>
              );
            })}

            {overviewGraph.edges.length === 0 && (
              <div className="absolute bottom-5 left-1/2 -translate-x-1/2 bg-neutral-900/90 border border-neutral-800 px-4 py-2 rounded-full text-xs text-neutral-400">
                Tip: Add <span className="text-cyan-300 font-medium">Remote Site Peer</span> nodes
                inside your sites to visualize inter-site links here.
              </div>
            )}
          </div>
        </div>

        {/* Bottom Inspector Drawer for Selected Inter-Site Link or Site */}
        {(selectedEdge || selectedSiteObj) && (
          <div className="px-5 py-3 border-t border-neutral-800 bg-[#232326] shrink-0">
            {selectedEdge ? (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-cyan-300">
                    Inter-Site Circuits ({selectedEdge.circuits.length})
                  </span>
                  <button
                    onClick={() => setSelectedEdgeKey(null)}
                    className="text-xs text-neutral-400 hover:text-white"
                  >
                    Dismiss
                  </button>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2 max-h-28 overflow-y-auto">
                  {selectedEdge.circuits.map((c) => (
                    <div
                      key={c.id}
                      className="flex items-center justify-between gap-2 bg-neutral-900/90 border border-neutral-800 rounded-xl px-3 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 font-medium text-white truncate">
                          <span className="text-blue-300">{c.fromSiteName}</span>
                          {c.localDeviceName && (
                            <span className="text-neutral-400">({c.localDeviceName})</span>
                          )}
                          {c.isBidirectional ? (
                            <ArrowLeftRight className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                          ) : (
                            <ArrowRight className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                          )}
                          <span className="text-cyan-300">{c.toSiteName}</span>
                          <span className="text-neutral-400">({c.peerName})</span>
                        </div>
                        <div className="text-[11px] text-neutral-400 mt-0.5 flex flex-wrap gap-2">
                          {c.label && <span className="text-neutral-200">{c.label}</span>}
                          {c.capacity && <span className="text-amber-300">{c.capacity}</span>}
                          {(c.sourcePort || c.targetPort) && (
                            <span className="font-mono text-neutral-400">
                              {c.sourcePort || '?'} ↔ {c.targetPort || '?'}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          onClick={() => {
                            if (onJumpToDevice && c.peerNodeId) {
                              onJumpToDevice(c.fromSiteId, c.peerNodeId);
                            } else {
                              onSelectSite(c.fromSiteId);
                            }
                            onClose();
                          }}
                          className="px-2 py-1 rounded-lg bg-neutral-800 hover:bg-blue-600 text-neutral-200 hover:text-white text-[11px] transition-colors"
                        >
                          {c.fromSiteName}
                        </button>
                        {!c.toSiteId.startsWith('virtual::') && (
                          <button
                            onClick={() => {
                              if (onJumpToDevice && c.remoteNodeId) {
                                onJumpToDevice(c.toSiteId, c.remoteNodeId);
                              } else {
                                onSelectSite(c.toSiteId);
                              }
                              onClose();
                            }}
                            className="px-2 py-1 rounded-lg bg-neutral-800 hover:bg-cyan-600 text-neutral-200 hover:text-white text-[11px] transition-colors"
                          >
                            {c.toSiteName}
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              selectedSiteObj && (
                <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
                  <div className="flex items-center gap-3">
                    <span className="font-semibold text-white">{selectedSiteObj.name}</span>
                    {!selectedSiteObj.isVirtual && (
                      <span className="text-neutral-400">
                        {overviewGraph.statsBySite[selectedSiteObj.id]?.devices || 0} devices •{' '}
                        {overviewGraph.statsBySite[selectedSiteObj.id]?.links || 0} internal links •{' '}
                        {overviewGraph.statsBySite[selectedSiteObj.id]?.remotePeers || 0} inter-site
                        peers
                      </span>
                    )}
                  </div>
                  {!selectedSiteObj.isVirtual && (
                    <button
                      onClick={() => {
                        onSelectSite(selectedSiteObj.id);
                        onClose();
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-medium"
                    >
                      <span>Switch to {selectedSiteObj.name}</span>
                      <ArrowUpRight className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              )
            )}
          </div>
        )}
      </div>
    </div>
  );
}
