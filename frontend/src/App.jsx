import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Network, Plus, LogOut } from 'lucide-react';
import {
  NODE_SIZE,
  NODE_CENTER_OFFSET,
  MIN_ZONE_WIDTH,
  MIN_ZONE_HEIGHT,
  MIN_ANNOTATION_WIDTH,
  MIN_ANNOTATION_HEIGHT,
  ZOOM_MIN,
  ZOOM_MAX,
  ZOOM_STEP
} from './constants/topology';
import { useAuth } from './hooks/useAuth';
import { apiFetch } from './api/client';
import { useTopology } from './hooks/useTopology';
import { useUndoRedo } from './hooks/useUndoRedo';
import { computeAutoLayout } from './utils/autoLayout';
import WebSshModal from './components/modals/WebSshModal';
import AuditLogModal from './components/modals/AuditLogModal';
import ZabbixModal from './components/modals/ZabbixModal';
import DiscoveryModal from './components/modals/DiscoveryModal';
import ActivityBar, { pokeActivity } from './components/layout/ActivityBar';
import WebSshSettingsModal from './components/modals/WebSshSettingsModal';
import { exportSiteAsJson, exportSiteAsSvg, exportSiteAsPng } from './utils/exportDiagram';
import { GRID_SIZE, snapValueToGrid, computeSmartSnap, computeAlignedUpdates } from './utils/alignment';

import LoginScreen from './components/auth/LoginScreen';
import IdleWarning from './components/auth/IdleWarning';
import { useIdleSignOut } from './hooks/useIdleSignOut';
import Navbar from './components/layout/Navbar';
import Sidebar from './components/layout/Sidebar';
import TopologyCanvas from './components/canvas/TopologyCanvas';
import NodeModal from './components/modals/NodeModal';
import LinkModal from './components/modals/LinkModal';
import ZoneModal from './components/modals/ZoneModal';
import AnnotationModal from './components/modals/AnnotationModal';
import RemotePeerModal from './components/modals/RemotePeerModal';
import NetboxModal from './components/modals/NetboxModal';
import UsersModal from './components/modals/UsersModal';
import QuickSearchModal from './components/modals/QuickSearchModal';
import SiteModals from './components/modals/SiteModals';
import { AddFromNetboxModal, ConnectionsModal } from './components/modals/CustomSiteModals';
import MultiSiteOverviewModal from './components/modals/MultiSiteOverviewModal';
import GlobalMapModal from './components/modals/GlobalMapModal';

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

export default function App() {
  const [statusMessage, setStatusMessage] = useState(null);
  const toastTimerRef = useRef(null);
  const showToast = useCallback((msg) => {
    setStatusMessage(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setStatusMessage(null), 3200);
  }, []);

  // Auth & Topology Hooks
  const {
    currentUser,
    setCurrentUser,
    isAdmin,
    authChecking,
    loginError,
    loginSubmitting,
    login,
    logout,
    idleMinutes,
    applySessionInfo,
    signOutNotice
  } = useAuth();

  const topology = useTopology({ currentUser, isAdmin, showToast });
  const {
    sites,
    nodes,
    links,
    zones,
    annotations,
    activeSiteId,
    setActiveSiteId,
    activeSite,
    activeNodes,
    activeLinks,
    activeZones,
    activeAnnotations,
    loading,
    setNodes,
    setLinks,
    setZones,
    setAnnotations,
    localNodePositions,
    setLocalNodePositions,
    localZoneRects,
    setLocalZoneRects,
    localAnnotationRects,
    setLocalAnnotationRects,
    netboxConfig,
    setNetboxConfig,
    netboxSyncing
  } = topology;

  // UI & Canvas States
  const [mode, setMode] = useState('select');
  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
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
  const [isPanning, setIsPanning] = useState(false);
  const [isSpacePressed, setIsSpacePressed] = useState(false);

  // Selection & Interaction States
  const [selectedNodeIds, setSelectedNodeIds] = useState([]);
  const [selectedZoneIds, setSelectedZoneIds] = useState([]);
  const [selectedAnnotationIds, setSelectedAnnotationIds] = useState([]);
  const [selectedLinkId, setSelectedLinkId] = useState(null);
  const [highlightedNodeId, setHighlightedNodeId] = useState(null);
  const [selectionBox, setSelectionBox] = useState(null);
  const [dragState, setDragState] = useState(null);
  const [snapToGrid, setSnapToGrid] = useState(() => {
    try {
      return localStorage.getItem('topoforge_snap_grid') === '1';
    } catch (_) {
      return false;
    }
  });
  const [alignmentGuides, setAlignmentGuides] = useState([]);
  const [layerVisibility, setLayerVisibility] = useState(() => loadSavedLayerVisibility());
  const [resizingZoneState, setResizingZoneState] = useState(null);
  const [resizingAnnotationState, setResizingAnnotationState] = useState(null);
  const [connectingState, setConnectingState] = useState(null);
  const [mousePos, setMousePos] = useState({ x: 0, y: 0 });

  // Modals State
  const [showSiteModal, setShowSiteModal] = useState(false);
  const [newSiteName, setNewSiteName] = useState('');
  const [newSiteKind, setNewSiteKind] = useState('');
  // 9.4.0: custom sites
  const [customAddOpen, setCustomAddOpen] = useState(false);
  const [connectionsNode, setConnectionsNode] = useState(null);
  const [editingSite, setEditingSite] = useState(null);
  const [siteToDelete, setSiteToDelete] = useState(null);
  const [editingNode, setEditingNode] = useState(null);
  const [editingLink, setEditingLink] = useState(null);
  const [editingZone, setEditingZone] = useState(null);
  const [editingAnnotation, setEditingAnnotation] = useState(null);
  const [remotePeerModal, setRemotePeerModal] = useState(null);
  const [showNetboxModal, setShowNetboxModal] = useState(false);
  const [netboxInitialTab, setNetboxInitialTab] = useState('import');
  const [showUsersModal, setShowUsersModal] = useState(false);
  const [showQuickSearch, setShowQuickSearch] = useState(false);
  const [showMultiSiteOverview, setShowMultiSiteOverview] = useState(false);
  const [showGlobalMap, setShowGlobalMap] = useState(false);

  const canvasWrapperRef = useRef(null);
  const panStartRef = useRef({ x: 0, y: 0 });
  const initialPanOffsetRef = useRef({ x: 0, y: 0 });
  const pendingDragSnapshotRef = useRef(null);
  const pendingResizeSnapshotRef = useRef(null);

  const clearAllSelections = useCallback(() => {
    setSelectedNodeIds([]);
    setSelectedZoneIds([]);
    setSelectedAnnotationIds([]);
    setSelectedLinkId(null);
  }, []);

  const undoRedo = useUndoRedo({
    isAdmin,
    activeSiteId,
    activeNodes,
    activeLinks,
    activeZones,
    activeAnnotations,
    localNodePositions,
    localZoneRects,
    localAnnotationRects,
    setNodes,
    setLinks,
    setZones,
    setAnnotations,
    setLocalNodePositions,
    setLocalZoneRects,
    setLocalAnnotationRects,
    clearAllSelections,
    showToast
  });

  const runWithUndo = useCallback(
    async (label, actionFn) => {
      const before = undoRedo.captureSnapshot();
      const result = await actionFn();
      await new Promise((resolve) => requestAnimationFrame(() => resolve()));
      undoRedo.commitAfterMutation(before, label);
      return result;
    },
    [undoRedo]
  );

  const handleLogout = useCallback((reason = 'manual') => {
    logout(typeof reason === 'string' ? reason : 'manual');
    setShowUsersModal(false);
    setShowNetboxModal(false);
    setShowQuickSearch(false);
    setShowMultiSiteOverview(false);
    setShowGlobalMap(false);
    setZabbixModalOpen(false);
    setAuditLogOpen(false);
    setWebSshSettingsOpen(false);
    setRemotePeerModal(null);
    setSshSessions([]);
    setActiveSshSessionId(null);
    setIsSshMinimized(false);
    try { localStorage.removeItem('topoforge_web_ssh_tabs_v1'); } catch (_) {}
    setEditingNode(null);
    setEditingLink(null);
    setEditingZone(null);
    setEditingAnnotation(null);
    setMode('select');
  }, [logout]);

  // Sign-out after inactivity (limit set by an admin in User Management)
  const idle = useIdleSignOut({
    enabled: !!currentUser,
    idleMinutes,
    onIdle: () => handleLogout('idle'),
    onSessionInfo: applySessionInfo
  });

  // --- Coordinate Helper ---
  const getScaledCoordinates = useCallback(
    (clientX, clientY) => {
      if (!canvasWrapperRef.current) return { x: 0, y: 0 };
      const rect = canvasWrapperRef.current.getBoundingClientRect();
      return {
        x: (clientX - rect.left - panOffset.x) / zoomScale,
        y: (clientY - rect.top - panOffset.y) / zoomScale
      };
    },
    [panOffset, zoomScale]
  );

  // --- Zoom & Fit to Screen ---
  const zoomIn = () => setZoomScale((p) => Math.min(p + ZOOM_STEP, ZOOM_MAX));
  const zoomOut = () => setZoomScale((p) => Math.max(p - ZOOM_STEP, ZOOM_MIN));
  const resetZoom = () => {
    setZoomScale(1);
    setPanOffset({ x: 0, y: 0 });
  };

  const handleFitToScreen = useCallback(() => {
    if (!canvasWrapperRef.current) return;
    const rect = canvasWrapperRef.current.getBoundingClientRect();
    if (activeNodes.length === 0 && activeZones.length === 0 && activeAnnotations.length === 0) {
      resetZoom();
      return;
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    activeNodes.forEach((n) => {
      const pos = localNodePositions[n.id] || { x: n.x, y: n.y };
      minX = Math.min(minX, pos.x - 30);
      minY = Math.min(minY, pos.y - 20);
      maxX = Math.max(maxX, pos.x + NODE_SIZE + 30);
      maxY = Math.max(maxY, pos.y + NODE_SIZE + 45);
    });

    activeZones.forEach((z) => {
      const r = localZoneRects[z.id] || z;
      minX = Math.min(minX, r.x);
      minY = Math.min(minY, r.y);
      maxX = Math.max(maxX, r.x + r.width);
      maxY = Math.max(maxY, r.y + r.height);
    });

    activeAnnotations.forEach((a) => {
      const r = localAnnotationRects[a.id] || a;
      minX = Math.min(minX, r.x);
      minY = Math.min(minY, r.y);
      maxX = Math.max(maxX, r.x + (r.width || 220));
      maxY = Math.max(maxY, r.y + (r.height || 90));
    });

    const contentW = Math.max(100, maxX - minX);
    const contentH = Math.max(100, maxY - minY);
    const pad = 64;

    const scaleX = (rect.width - pad * 2) / contentW;
    const scaleY = (rect.height - pad * 2) / contentH;
    const nextScale = Math.min(Math.max(Math.min(scaleX, scaleY), ZOOM_MIN), 1.5);

    const centerX = (minX + maxX) / 2;
    const centerY = (minY + maxY) / 2;

    setZoomScale(nextScale);
    setPanOffset({
      x: rect.width / 2 - centerX * nextScale,
      y: rect.height / 2 - centerY * nextScale
    });
  }, [activeNodes, activeZones, activeAnnotations, localNodePositions, localZoneRects, localAnnotationRects]);

  // --- Persist Per-Site Pan/Zoom Viewports to localStorage ---
  useEffect(() => {
    const timer = setTimeout(() => {
      saveAllViewports(siteViewports);
    }, 150);
    return () => clearTimeout(timer);
  }, [siteViewports]);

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

  // --- Remote Peer Modal Opener ---
  const openCreateRemotePeerModal = (rawX = 240, rawY = 120) => {
    if (!isAdmin) return;
    const otherSites = sites.filter((s) => s.id !== activeSiteId);
    const defaultTargetSite = otherSites[0] || null;
    const defaultSiteDevices = defaultTargetSite
      ? nodes.filter((n) => n.siteId === defaultTargetSite.id && n.type !== 'remote_peer')
      : [];
    const defaultDevice = defaultSiteDevices[0] || null;

    setRemotePeerModal({
      isNew: true,
      x: rawX,
      y: rawY,
      remoteSiteId: defaultTargetSite?.id || '',
      remoteSiteName: defaultTargetSite?.name || '',
      remoteSiteSlug: defaultTargetSite?.netboxSiteSlug || '',
      remoteNodeId: defaultDevice?.id || '',
      name: defaultDevice?.name || 'Remote-RTR-01',
      remoteDeviceType: defaultDevice?.type || 'router',
      description: defaultTargetSite ? `Inter-site link to ${defaultTargetSite.name}` : '',
      url: defaultDevice?.url || '',
      createReciprocal: Boolean(defaultTargetSite && defaultDevice),
      localAnchorNodeId: activeNodes.find((n) => n.type !== 'remote_peer')?.id || ''
    });
  };

  // --- Drag & Drop (Sidebar -> Canvas) ---
  const handleDragStart = (e, itemType) => {
    if (!isAdmin) return e.preventDefault();
    e.dataTransfer.setData('itemType', itemType);
    e.dataTransfer.effectAllowed = 'copy';
  };

  const handleDragOver = (e) => {
    if (!isAdmin) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };

  const handleDrop = (e) => {
    if (!isAdmin) return;
    e.preventDefault();
    const itemType = e.dataTransfer.getData('itemType');
    if (!itemType) return;

    const rawDrop = getScaledCoordinates(e.clientX, e.clientY);
    const x = snapToGrid && !e.altKey ? snapValueToGrid(rawDrop.x, GRID_SIZE) : rawDrop.x;
    const y = snapToGrid && !e.altKey ? snapValueToGrid(rawDrop.y, GRID_SIZE) : rawDrop.y;
    if (itemType === 'zone_box') {
      runWithUndo('Add Zone', () => topology.addZone(x - 140, y - 95)).then((z) => {
        if (z) {
          setSelectedZoneIds([z.id]);
          setSelectedNodeIds([]);
          setSelectedLinkId(null);
        }
      });
    } else if (itemType === 'text_note') {
      runWithUndo('Add Text Note', () => topology.addAnnotation(x - 110, y - 45)).then((ann) => {
        if (ann) {
          setSelectedAnnotationIds([ann.id]);
          setSelectedNodeIds([]);
          setSelectedZoneIds([]);
          setSelectedLinkId(null);
          setEditingAnnotation({ ...ann });
        }
      });
    } else if (itemType === 'remote_peer') {
      openCreateRemotePeerModal(x - NODE_CENTER_OFFSET, y - NODE_CENTER_OFFSET);
    } else {
      const typeCount = activeNodes.filter((n) => n.type === itemType).length + 1;
      const labelPrefix =
        itemType === 'fex' ? 'FEX' : itemType.charAt(0).toUpperCase() + itemType.slice(1);
      setEditingNode({
        isNew: true,
        type: itemType,
        name: `${labelPrefix}-${typeCount}`,
        description: '',
        url: '',
        x: x - NODE_CENTER_OFFSET,
        y: y - NODE_CENTER_OFFSET
      });
    }
  };

  // --- Pointer / Drag / Resize / Marquee Handlers ---
  const beginGroupDrag = (clientX, clientY, targetNodeIds, targetZoneIds, targetAnnotationIds = []) => {
    pendingDragSnapshotRef.current = undoRedo.captureSnapshot();
    const startCanvasPos = getScaledCoordinates(clientX, clientY);
    const initialNodes = {};
    targetNodeIds.forEach((id) => {
      const node = activeNodes.find((n) => n.id === id);
      if (node) {
        const pos = localNodePositions[id] || { x: node.x, y: node.y };
        initialNodes[id] = { x: pos.x, y: pos.y };
      }
    });

    const initialZones = {};
    targetZoneIds.forEach((id) => {
      const zone = activeZones.find((z) => z.id === id);
      if (zone) {
        const rect = localZoneRects[id] || {
          x: zone.x,
          y: zone.y,
          width: zone.width,
          height: zone.height
        };
        initialZones[id] = { ...rect };
      }
    });

    const initialAnnotations = {};
    targetAnnotationIds.forEach((id) => {
      const ann = activeAnnotations.find((a) => a.id === id);
      if (ann) {
        const rect = localAnnotationRects[id] || {
          x: ann.x,
          y: ann.y,
          width: ann.width || 220,
          height: ann.height || 90
        };
        initialAnnotations[id] = { ...rect };
      }
    });

    setDragState({ startCanvasPos, initialNodes, initialZones, initialAnnotations });
  };

  const handleCanvasPointerDown = (e) => {
    if (!isAdmin || e.button === 1 || isSpacePressed || mode === 'pan') {
      setIsPanning(true);
      panStartRef.current = { x: e.clientX, y: e.clientY };
      initialPanOffsetRef.current = { ...panOffset };
      if (!isAdmin) clearAllSelections();
      try {
        canvasWrapperRef.current?.setPointerCapture(e.pointerId);
      } catch (_) {}
      return;
    }

    if (e.button === 0 && mode === 'select') {
      const scaledPos = getScaledCoordinates(e.clientX, e.clientY);
      setSelectionBox({
        startX: scaledPos.x,
        startY: scaledPos.y,
        currentX: scaledPos.x,
        currentY: scaledPos.y,
        additive: e.shiftKey
      });
      if (!e.shiftKey) clearAllSelections();
      try {
        canvasWrapperRef.current?.setPointerCapture(e.pointerId);
      } catch (_) {}
    } else if (mode === 'link' || mode === 'port-channel') {
      setConnectingState(null);
      clearAllSelections();
    }
  };

  const handleCanvasPointerMove = (e) => {
    if (isPanning) {
      setPanOffset({
        x: initialPanOffsetRef.current.x + (e.clientX - panStartRef.current.x),
        y: initialPanOffsetRef.current.y + (e.clientY - panStartRef.current.y)
      });
      return;
    }
    if (!isAdmin) return;

    const scaledPos = getScaledCoordinates(e.clientX, e.clientY);
    setMousePos(scaledPos);

    if (resizingZoneState) {
      const rawW = resizingZoneState.initialRect.width + (scaledPos.x - resizingZoneState.startCanvasPos.x);
      const rawH = resizingZoneState.initialRect.height + (scaledPos.y - resizingZoneState.startCanvasPos.y);
      const nextW = snapToGrid && !e.altKey ? snapValueToGrid(rawW, GRID_SIZE) : rawW;
      const nextH = snapToGrid && !e.altKey ? snapValueToGrid(rawH, GRID_SIZE) : rawH;
      setLocalZoneRects((prev) => ({
        ...prev,
        [resizingZoneState.id]: {
          ...resizingZoneState.initialRect,
          width: Math.max(MIN_ZONE_WIDTH, nextW),
          height: Math.max(MIN_ZONE_HEIGHT, nextH)
        }
      }));
      return;
    }

    if (resizingAnnotationState) {
      const rawW =
        resizingAnnotationState.initialRect.width +
        (scaledPos.x - resizingAnnotationState.startCanvasPos.x);
      const rawH =
        resizingAnnotationState.initialRect.height +
        (scaledPos.y - resizingAnnotationState.startCanvasPos.y);
      const nextW = snapToGrid && !e.altKey ? snapValueToGrid(rawW, GRID_SIZE) : rawW;
      const nextH = snapToGrid && !e.altKey ? snapValueToGrid(rawH, GRID_SIZE) : rawH;
      setLocalAnnotationRects((prev) => ({
        ...prev,
        [resizingAnnotationState.id]: {
          ...resizingAnnotationState.initialRect,
          width: Math.max(MIN_ANNOTATION_WIDTH, nextW),
          height: Math.max(MIN_ANNOTATION_HEIGHT, nextH)
        }
      }));
      return;
    }

    if (dragState) {
      let dx = scaledPos.x - dragState.startCanvasPos.x;
      let dy = scaledPos.y - dragState.startCanvasPos.y;

      // Compute combined bounding box of all currently dragged items
      let mMinX = Infinity;
      let mMinY = Infinity;
      let mMaxX = -Infinity;
      let mMaxY = -Infinity;

      Object.values(dragState.initialNodes).forEach((pos) => {
        mMinX = Math.min(mMinX, pos.x + dx);
        mMinY = Math.min(mMinY, pos.y + dy);
        mMaxX = Math.max(mMaxX, pos.x + dx + NODE_SIZE);
        mMaxY = Math.max(mMaxY, pos.y + dy + NODE_SIZE);
      });

      Object.values(dragState.initialZones).forEach((r) => {
        mMinX = Math.min(mMinX, r.x + dx);
        mMinY = Math.min(mMinY, r.y + dy);
        mMaxX = Math.max(mMaxX, r.x + dx + r.width);
        mMaxY = Math.max(mMaxY, r.y + dy + r.height);
      });

      Object.values(dragState.initialAnnotations || {}).forEach((r) => {
        mMinX = Math.min(mMinX, r.x + dx);
        mMinY = Math.min(mMinY, r.y + dy);
        mMaxX = Math.max(mMaxX, r.x + dx + (r.width || 220));
        mMaxY = Math.max(mMaxY, r.y + dy + (r.height || 90));
      });

      if (Number.isFinite(mMinX)) {
        const referenceBoxes = [];
        activeNodes.forEach((n) => {
          if (!dragState.initialNodes[n.id]) {
            const p = localNodePositions[n.id] || { x: n.x, y: n.y };
            referenceBoxes.push({ x: p.x, y: p.y, width: NODE_SIZE, height: NODE_SIZE });
          }
        });
        activeZones.forEach((z) => {
          if (!dragState.initialZones[z.id]) {
            const r = localZoneRects[z.id] || z;
            referenceBoxes.push({ x: r.x, y: r.y, width: r.width, height: r.height });
          }
        });
        activeAnnotations.forEach((a) => {
          if (!dragState.initialAnnotations?.[a.id]) {
            const r = localAnnotationRects[a.id] || a;
            referenceBoxes.push({
              x: r.x,
              y: r.y,
              width: r.width || 220,
              height: r.height || 90
            });
          }
        });

        const snapResult = computeSmartSnap(
          { x: mMinX, y: mMinY, width: mMaxX - mMinX, height: mMaxY - mMinY },
          referenceBoxes,
          { snapToGrid, gridSize: GRID_SIZE, bypassSnap: e.altKey }
        );
        dx += snapResult.dxAdjustment;
        dy += snapResult.dyAdjustment;
        setAlignmentGuides(snapResult.guides);
      }

      if (Object.keys(dragState.initialNodes).length > 0) {
        setLocalNodePositions((prev) => {
          const updated = { ...prev };
          Object.entries(dragState.initialNodes).forEach(([id, initPos]) => {
            updated[id] = { x: initPos.x + dx, y: initPos.y + dy };
          });
          return updated;
        });
      }

      if (Object.keys(dragState.initialZones).length > 0) {
        setLocalZoneRects((prev) => {
          const updated = { ...prev };
          Object.entries(dragState.initialZones).forEach(([id, initRect]) => {
            updated[id] = { ...initRect, x: initRect.x + dx, y: initRect.y + dy };
          });
          return updated;
        });
      }

      if (dragState.initialAnnotations && Object.keys(dragState.initialAnnotations).length > 0) {
        setLocalAnnotationRects((prev) => {
          const updated = { ...prev };
          Object.entries(dragState.initialAnnotations).forEach(([id, initRect]) => {
            updated[id] = { ...initRect, x: initRect.x + dx, y: initRect.y + dy };
          });
          return updated;
        });
      }
      return;
    }

    if (selectionBox) {
      setSelectionBox((prev) => ({ ...prev, currentX: scaledPos.x, currentY: scaledPos.y }));
    }
  };

  const handleCanvasPointerUp = async (e) => {
    if (isPanning) setIsPanning(false);

    if (isAdmin && resizingZoneState) {
      const finalRect = localZoneRects[resizingZoneState.id];
      const initRect = resizingZoneState.initialRect;
      const beforeSnap = pendingResizeSnapshotRef.current;
      pendingResizeSnapshotRef.current = null;
      if (finalRect) {
        await topology.persistZoneRect(resizingZoneState.id, finalRect);
        if (beforeSnap && (finalRect.width !== initRect.width || finalRect.height !== initRect.height)) {
          await new Promise((resolve) => requestAnimationFrame(() => resolve()));
          undoRedo.commitAfterMutation(beforeSnap, 'Resize Zone');
        }
      }
      setResizingZoneState(null);
    }

    if (isAdmin && resizingAnnotationState) {
      const finalRect = localAnnotationRects[resizingAnnotationState.id];
      const initRect = resizingAnnotationState.initialRect;
      const beforeSnap = pendingResizeSnapshotRef.current;
      pendingResizeSnapshotRef.current = null;
      if (finalRect) {
        await topology.persistAnnotationRect(resizingAnnotationState.id, finalRect);
        if (beforeSnap && (finalRect.width !== initRect.width || finalRect.height !== initRect.height)) {
          await new Promise((resolve) => requestAnimationFrame(() => resolve()));
          undoRedo.commitAfterMutation(beforeSnap, 'Resize Note');
        }
      }
      setResizingAnnotationState(null);
    }

    if (isAdmin && dragState) {
      const beforeSnap = pendingDragSnapshotRef.current;
      pendingDragSnapshotRef.current = null;
      let anyMoved = false;

      const movedNodes = {};
      Object.entries(dragState.initialNodes).forEach(([id, initPos]) => {
        const finalPos = localNodePositions[id];
        if (finalPos && (finalPos.x !== initPos.x || finalPos.y !== initPos.y)) {
          movedNodes[id] = finalPos;
          anyMoved = true;
        }
      });
      if (Object.keys(movedNodes).length > 0) {
        await topology.persistNodePositions(movedNodes);
      }

      for (const [id, initRect] of Object.entries(dragState.initialZones)) {
        const finalRect = localZoneRects[id];
        if (finalRect && (finalRect.x !== initRect.x || finalRect.y !== initRect.y)) {
          anyMoved = true;
          await topology.persistZoneRect(id, finalRect);
        }
      }
      for (const [id, initRect] of Object.entries(dragState.initialAnnotations || {})) {
        const finalRect = localAnnotationRects[id];
        if (finalRect && (finalRect.x !== initRect.x || finalRect.y !== initRect.y)) {
          anyMoved = true;
          await topology.persistAnnotationRect(id, finalRect);
        }
      }

      if (anyMoved && beforeSnap) {
        await new Promise((resolve) => requestAnimationFrame(() => resolve()));
        undoRedo.commitAfterMutation(beforeSnap, 'Move Items');
      }

      setDragState(null);
      setAlignmentGuides([]);
    }

    if (isAdmin && selectionBox) {
      const minX = Math.min(selectionBox.startX, selectionBox.currentX);
      const maxX = Math.max(selectionBox.startX, selectionBox.currentX);
      const minY = Math.min(selectionBox.startY, selectionBox.currentY);
      const maxY = Math.max(selectionBox.startY, selectionBox.currentY);

      if (maxX - minX >= 5 || maxY - minY >= 5) {
        const newNodes = activeNodes
          .filter((n) => {
            const pos = localNodePositions[n.id] || { x: n.x, y: n.y };
            const cx = pos.x + NODE_CENTER_OFFSET;
            const cy = pos.y + NODE_CENTER_OFFSET;
            return cx >= minX && cx <= maxX && cy >= minY && cy <= maxY;
          })
          .map((n) => n.id);

        const newZones = (layerVisibility.zones ? activeZones : [])
          .filter((z) => {
            const r = localZoneRects[z.id] || z;
            const zcx = r.x + r.width / 2;
            const zcy = r.y + r.height / 2;
            return (
              (zcx >= minX && zcx <= maxX && zcy >= minY && zcy <= maxY) ||
              (r.x >= minX && r.x + r.width <= maxX && r.y >= minY && r.y + r.height <= maxY)
            );
          })
          .map((z) => z.id);

        const newAnnotations = (layerVisibility.annotations ? activeAnnotations : [])
          .filter((a) => {
            const r = localAnnotationRects[a.id] || a;
            const acx = r.x + (r.width || 220) / 2;
            const acy = r.y + (r.height || 90) / 2;
            return acx >= minX && acx <= maxX && acy >= minY && acy <= maxY;
          })
          .map((a) => a.id);

        if (selectionBox.additive) {
          setSelectedNodeIds((prev) => Array.from(new Set([...prev, ...newNodes])));
          setSelectedZoneIds((prev) => Array.from(new Set([...prev, ...newZones])));
          setSelectedAnnotationIds((prev) => Array.from(new Set([...prev, ...newAnnotations])));
        } else {
          setSelectedNodeIds(newNodes);
          setSelectedZoneIds(newZones);
          setSelectedAnnotationIds(newAnnotations);
        }
      }
      setSelectionBox(null);
    }

    if (canvasWrapperRef.current && e?.pointerId) {
      try {
        canvasWrapperRef.current.releasePointerCapture(e.pointerId);
      } catch (_) {}
    }
  };

  const handleNodePointerDown = (e, node) => {
    if (!isAdmin) {
      e.stopPropagation();
      setSelectedNodeIds([node.id]);
      setSelectedZoneIds([]);
      setSelectedAnnotationIds([]);
      setSelectedLinkId(null);
      return;
    }
    if (e.button === 1 || isSpacePressed || mode === 'pan') return;
    e.stopPropagation();
    setSelectedLinkId(null);
    // 8.4.0: the right button opens the device menu; it must not start a drag (the pointer capture
    // sent the contextmenu event to the canvas, so the menu did not always open)
    if (e.button === 2) return;

    if (mode === 'link' || mode === 'port-channel') {
      const linkType = mode === 'port-channel' ? 'port-channel' : 'standard';
      if (!connectingState) {
        setConnectingState({ nodeId: node.id, linkType });
      } else if (connectingState.nodeId !== node.id) {
        runWithUndo(
          linkType === 'port-channel' ? 'Add Port-Channel' : 'Add Link',
          () => topology.addLink(connectingState.nodeId, node.id, linkType)
        ).then((l) => {
          if (l) {
            setSelectedLinkId(l.id);
            setSelectedNodeIds([]);
            setSelectedZoneIds([]);
            setSelectedAnnotationIds([]);
          }
        });
        setConnectingState(null);
      }
      return;
    }

    let nextNodes = selectedNodeIds;
    let nextZones = selectedZoneIds;
    let nextAnns = selectedAnnotationIds;
    if (e.shiftKey) {
      nextNodes = selectedNodeIds.includes(node.id)
        ? selectedNodeIds.filter((id) => id !== node.id)
        : [...selectedNodeIds, node.id];
      setSelectedNodeIds(nextNodes);
    } else if (!selectedNodeIds.includes(node.id)) {
      nextNodes = [node.id];
      nextZones = [];
      nextAnns = [];
      setSelectedNodeIds(nextNodes);
      setSelectedZoneIds(nextZones);
      setSelectedAnnotationIds(nextAnns);
    }

    if (nextNodes.includes(node.id)) {
      beginGroupDrag(e.clientX, e.clientY, nextNodes, nextZones, nextAnns);
      try {
        canvasWrapperRef.current?.setPointerCapture(e.pointerId);
      } catch (_) {}
    }
  };

  const handleNodePointerUp = (e, node) => {
    if (!isAdmin || isPanning) return;
    e.stopPropagation();
    if (
      (mode === 'link' || mode === 'port-channel') &&
      connectingState &&
      connectingState.nodeId !== node.id
    ) {
      runWithUndo(
        connectingState.linkType === 'port-channel' ? 'Add Port-Channel' : 'Add Link',
        () => topology.addLink(connectingState.nodeId, node.id, connectingState.linkType)
      ).then((l) => {
        if (l) {
          setSelectedLinkId(l.id);
          setSelectedNodeIds([]);
          setSelectedZoneIds([]);
        }
      });
      setConnectingState(null);
    } else if (dragState) {
      handleCanvasPointerUp(e);
    }
  };

  const handleZonePointerDown = (e, zone) => {
    if (
      !isAdmin ||
      e.button === 1 ||
      isSpacePressed ||
      mode === 'pan' ||
      mode === 'link' ||
      mode === 'port-channel'
    ) {
      return;
    }
    e.stopPropagation();
    setSelectedLinkId(null);

    let nextNodes = selectedNodeIds;
    let nextZones = selectedZoneIds;
    let nextAnns = selectedAnnotationIds;
    if (e.shiftKey) {
      nextZones = selectedZoneIds.includes(zone.id)
        ? selectedZoneIds.filter((id) => id !== zone.id)
        : [...selectedZoneIds, zone.id];
      setSelectedZoneIds(nextZones);
    } else if (!selectedZoneIds.includes(zone.id)) {
      nextNodes = [];
      nextZones = [zone.id];
      nextAnns = [];
      setSelectedNodeIds(nextNodes);
      setSelectedZoneIds(nextZones);
      setSelectedAnnotationIds(nextAnns);
    }

    if (nextZones.includes(zone.id)) {
      beginGroupDrag(e.clientX, e.clientY, nextNodes, nextZones, nextAnns);
      try {
        canvasWrapperRef.current?.setPointerCapture(e.pointerId);
      } catch (_) {}
    }
  };

  const handleZoneResizePointerDown = (e, zone) => {
    if (!isAdmin) return;
    pendingResizeSnapshotRef.current = undoRedo.captureSnapshot();
    e.stopPropagation();
    const currentRect = localZoneRects[zone.id] || {
      x: zone.x,
      y: zone.y,
      width: zone.width,
      height: zone.height
    };
    setResizingZoneState({
      id: zone.id,
      startCanvasPos: getScaledCoordinates(e.clientX, e.clientY),
      initialRect: { ...currentRect }
    });
    try {
      canvasWrapperRef.current?.setPointerCapture(e.pointerId);
    } catch (_) {}
  };

  // --- Wheel Zoom & Pan ---
  useEffect(() => {
    const wrapper = canvasWrapperRef.current;
    if (!wrapper) return;
    const onWheel = (e) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const delta = e.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP;
        setZoomScale((prev) => Math.min(Math.max(prev + delta, ZOOM_MIN), ZOOM_MAX));
      } else {
        setPanOffset((prev) => ({ x: prev.x - e.deltaX, y: prev.y - e.deltaY }));
      }
    };
    wrapper.addEventListener('wheel', onWheel, { passive: false });
    return () => wrapper.removeEventListener('wheel', onWheel);
  }, [currentUser, loading, sites.length]);

  const handleAnnotationPointerDown = (e, ann) => {
    if (
      !isAdmin ||
      e.button === 1 ||
      isSpacePressed ||
      mode === 'pan' ||
      mode === 'link' ||
      mode === 'port-channel'
    ) {
      return;
    }
    e.stopPropagation();
    setSelectedLinkId(null);

    let nextNodes = selectedNodeIds;
    let nextZones = selectedZoneIds;
    let nextAnns = selectedAnnotationIds;

    if (e.shiftKey) {
      nextAnns = selectedAnnotationIds.includes(ann.id)
        ? selectedAnnotationIds.filter((id) => id !== ann.id)
        : [...selectedAnnotationIds, ann.id];
      setSelectedAnnotationIds(nextAnns);
    } else if (!selectedAnnotationIds.includes(ann.id)) {
      nextNodes = [];
      nextZones = [];
      nextAnns = [ann.id];
      setSelectedNodeIds(nextNodes);
      setSelectedZoneIds(nextZones);
      setSelectedAnnotationIds(nextAnns);
    }

    if (nextAnns.includes(ann.id)) {
      beginGroupDrag(e.clientX, e.clientY, nextNodes, nextZones, nextAnns);
      try {
        canvasWrapperRef.current?.setPointerCapture(e.pointerId);
      } catch (_) {}
    }
  };

  const handleAnnotationResizePointerDown = (e, ann) => {
    if (!isAdmin) return;
    pendingResizeSnapshotRef.current = undoRedo.captureSnapshot();
    e.stopPropagation();
    const currentRect = localAnnotationRects[ann.id] || {
      x: ann.x,
      y: ann.y,
      width: ann.width || 220,
      height: ann.height || 90
    };
    setResizingAnnotationState({
      id: ann.id,
      startCanvasPos: getScaledCoordinates(e.clientX, e.clientY),
      initialRect: { ...currentRect }
    });
    try {
      canvasWrapperRef.current?.setPointerCapture(e.pointerId);
    } catch (_) {}
  };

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

  const handleAutoLayout = useCallback(
    async (algorithm = 'hierarchical') => {
      if (!isAdmin || activeNodes.length === 0) return;

      const useSelection = selectedNodeIds.length >= 2;
      const targetNodes = useSelection
        ? activeNodes.filter((n) => selectedNodeIds.includes(n.id))
        : activeNodes;

      if (targetNodes.length === 0) return;

      const layoutLabels = {
        hierarchical: 'Hierarchical (Spine-Leaf)',
        ring: 'Ring / WAN',
        force: 'Force-Directed (Mesh)'
      };
      const label = layoutLabels[algorithm] || layoutLabels.hierarchical;

      const nextPositions = computeAutoLayout(
        algorithm,
        targetNodes,
        activeLinks,
        localNodePositions,
        { anchorToSelection: useSelection }
      );

      const movedCount = Object.keys(nextPositions).length;
      if (movedCount === 0) {
        showToast(`Topology is already aligned to ${label} layout`);
        return;
      }

      await runWithUndo(`Auto-Layout (${label})`, async () => {
        setLocalNodePositions((prev) => ({ ...prev, ...nextPositions }));
        await topology.persistNodePositions(nextPositions);
      });

      showToast(
        `Applied ${label} layout to ${movedCount} ${
          movedCount === 1 ? 'device' : 'devices'
        }`
      );
    },
    [
      isAdmin,
      activeNodes,
      selectedNodeIds,
      activeLinks,
      localNodePositions,
      setLocalNodePositions,
      runWithUndo,
      topology,
      showToast
    ]
  );

  const [sshSessions, setSshSessions] = useState(() => {
    try {
      const raw = localStorage.getItem('topoforge_web_ssh_tabs_v1');
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed?.sessions) ? parsed.sessions : [];
    } catch (_) {
      return [];
    }
  });
  const [auditLogOpen, setAuditLogOpen] = useState(false);
  const [zabbixModalOpen, setZabbixModalOpen] = useState(false);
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
  const [webSshSettingsOpen, setWebSshSettingsOpen] = useState(false);
  const [webSshAllowed, setWebSshAllowed] = useState(false);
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
  const [activeSshSessionId, setActiveSshSessionId] = useState(() => {
    try {
      const raw = localStorage.getItem('topoforge_web_ssh_tabs_v1');
      const parsed = raw ? JSON.parse(raw) : null;
      return parsed?.activeSessionId || null;
    } catch (_) {
      return null;
    }
  });
  const [isSshMinimized, setIsSshMinimized] = useState(() => {
    try {
      const raw = localStorage.getItem('topoforge_web_ssh_tabs_v1');
      const parsed = raw ? JSON.parse(raw) : null;
      return Boolean(parsed?.isMinimized);
    } catch (_) {
      return false;
    }
  });

  useEffect(() => {
    try {
      if (sshSessions.length === 0) {
        localStorage.removeItem('topoforge_web_ssh_tabs_v1');
      } else {
        const compactSessions = sshSessions.map((s) => ({
          id: s.id,
          node: s.node
            ? {
                id: s.node.id,
                name: s.node.name,
                type: s.node.type,
                siteId: s.node.siteId,
                netboxIp: s.node.netboxIp || '',
                url: s.node.url || '',
                description: s.node.description || ''
              }
            : null
        }));
        localStorage.setItem(
          'topoforge_web_ssh_tabs_v1',
          JSON.stringify({
            sessions: compactSessions,
            activeSessionId: activeSshSessionId,
            isMinimized: isSshMinimized
          })
        );
      }
    } catch (_) {}
  }, [sshSessions, activeSshSessionId, isSshMinimized]);

  // Whether this user may use Web-SSH (admins always; viewers only when an admin enabled it)
  const refreshWebSshAccess = useCallback(async () => {
    if (!currentUser) {
      setWebSshAllowed(false);
      return;
    }
    try {
      const resp = await apiFetch('/webssh/status');
      const data = await resp.json().catch(() => ({}));
      const allowed = resp.ok && data.allowed === true;
      setWebSshAllowed(allowed);
      if (!allowed) {
        setSshSessions([]);
        setActiveSshSessionId(null);
      }
    } catch (_) {
      setWebSshAllowed(false);
    }
  }, [currentUser]);

  useEffect(() => {
    refreshWebSshAccess();
  }, [refreshWebSshAccess]);

  const handleOpenWebSsh = useCallback((node = null) => {
    const id = `ssh-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setSshSessions((prev) => [...prev, { id, node }]);
    setActiveSshSessionId(id);
    setIsSshMinimized(false);
  }, []);

  const handleCloseSshSession = useCallback((sessionId) => {
    setSshSessions((prev) => {
      const next = prev.filter((s) => s.id !== sessionId);
      setActiveSshSessionId((currActive) => {
        if (currActive !== sessionId) return currActive;
        return next.length > 0 ? next[next.length - 1].id : null;
      });
      if (next.length === 0) setIsSshMinimized(false);
      return next;
    });
  }, []);

  const handleCloseAllSshSessions = useCallback(() => {
    setSshSessions([]);
    setActiveSshSessionId(null);
    setIsSshMinimized(false);
  }, []);

  const handleDuplicateNode = useCallback(
    async (sourceNode) => {
      if (!isAdmin || !sourceNode || sourceNode.type === 'remote_peer') return;
      const pos = localNodePositions[sourceNode.id] || { x: sourceNode.x, y: sourceNode.y };
      const nextX = pos.x + 48;
      const nextY = pos.y + 48;
      const copyName = `${sourceNode.name} (Copy)`;

      await runWithUndo(`Duplicate ${sourceNode.name}`, async () => {
        const created = await topology.addNode(sourceNode.type, nextX, nextY, {
          name: copyName,
          description: sourceNode.description || '',
          url: sourceNode.url || ''
        });
        if (created) {
          setSelectedNodeIds([created.id]);
        }
      });

      showToast(`Duplicated "${sourceNode.name}"`);
    },
    [isAdmin, localNodePositions, runWithUndo, topology, setSelectedNodeIds, showToast]
  );

  const handleQuickUpdateLink = useCallback(
    async (link, patch) => {
      if (!isAdmin || !link) return;
      await runWithUndo('Update Link Style', async () => {
        await topology.updateLinkDetails(link.id, {
          ...link,
          ...patch
        });
      });
    },
    [isAdmin, runWithUndo, topology]
  );

  const handleToggleSnapToGrid = useCallback(() => {
    setSnapToGrid((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('topoforge_snap_grid', next ? '1' : '0');
      } catch (_) {}
      showToast(next ? 'Snap-to-Grid enabled (24px)' : 'Snap-to-Grid disabled');
      return next;
    });
  }, [showToast]);

  const handleAlignSelected = useCallback(
    async (action) => {
      if (!isAdmin) return;
      const { nodeUpdates, zoneUpdates, annotationUpdates } = computeAlignedUpdates(action, {
        selectedNodeIds,
        selectedZoneIds,
        selectedAnnotationIds,
        activeNodes,
        activeZones,
        activeAnnotations,
        localNodePositions,
        localZoneRects,
        localAnnotationRects
      });

      const tasks = [];
      if (Object.keys(nodeUpdates).length > 0) {
        setLocalNodePositions((prev) => ({ ...prev, ...nodeUpdates }));
        tasks.push(topology.persistNodePositions(nodeUpdates));
      }
      if (Object.keys(zoneUpdates).length > 0) {
        setLocalZoneRects((prev) => ({ ...prev, ...zoneUpdates }));
        Object.entries(zoneUpdates).forEach(([id, rect]) => {
          tasks.push(topology.persistZoneRect(id, rect));
        });
      }
      if (Object.keys(annotationUpdates).length > 0) {
        setLocalAnnotationRects((prev) => ({ ...prev, ...annotationUpdates }));
        Object.entries(annotationUpdates).forEach(([id, rect]) => {
          tasks.push(topology.persistAnnotationRect(id, rect));
        });
      }

      if (tasks.length > 0) {
        const beforeAlign = undoRedo.captureSnapshot();
        await Promise.all(tasks);
        await new Promise((resolve) => requestAnimationFrame(() => resolve()));
        undoRedo.commitAfterMutation(beforeAlign, 'Align Items');
      }
    },
    [
      isAdmin,
      selectedNodeIds,
      selectedZoneIds,
      selectedAnnotationIds,
      activeNodes,
      activeZones,
      activeAnnotations,
      localNodePositions,
      localZoneRects,
      localAnnotationRects,
      topology
    ]
  );

    // Pause Background Auto-Sync polling while user is editing modals or drawing a link
  useEffect(() => {
    window.__topoforgeIsEditing = Boolean(
      editingNode ||
      editingLink ||
      editingZone ||
      editingAnnotation ||
      remotePeerModal ||
      connectingState
    );
    return () => {
      window.__topoforgeIsEditing = false;
    };
  }, [editingNode, editingLink, editingZone, editingAnnotation, remotePeerModal, connectingState]);

  // --- Global Keyboard Shortcuts (Ctrl+K, Space, Escape, Delete) ---
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (!currentUser) return;

      if ((e.ctrlKey || e.metaKey) && (e.code === 'KeyK' || e.key.toLowerCase() === 'k')) {
        e.preventDefault();
        setShowQuickSearch((prev) => !prev);
        return;
      }

      const isSshModalOpen = sshSessions.length > 0 && !isSshMinimized;
      const activeTag = (e.target?.tagName || '').toUpperCase();
      if (
        activeTag === 'INPUT' ||
        activeTag === 'TEXTAREA' ||
        activeTag === 'SELECT' ||
        e.target?.isContentEditable ||
        editingNode ||
        editingSite ||
        editingLink ||
        editingZone ||
        editingAnnotation ||
        showSiteModal ||
        customAddOpen ||
        connectionsNode ||
        showNetboxModal ||
        showUsersModal ||
        showQuickSearch ||
        showMultiSiteOverview ||
        showGlobalMap ||
        zabbixModalOpen ||
        auditLogOpen ||
        isSshModalOpen ||
        siteToDelete ||
        remotePeerModal
      ) {
        return;
      }

      if (isAdmin && (e.ctrlKey || e.metaKey) && !e.altKey) {
        const code = e.code; const lowerKey = e.key.toLowerCase();
        if (lowerKey === 'z' && !e.shiftKey) {
          e.preventDefault();
          undoRedo.undo();
          return;
        }
        if ((lowerKey === 'y' && !e.shiftKey) || (lowerKey === 'z' && e.shiftKey)) {
          e.preventDefault();
          undoRedo.redo();
          return;
        }
      }

      if (e.code === 'Space' && !e.repeat) {
        e.preventDefault();
        setIsSpacePressed(true);
      }
      if (e.key === 'Escape') {
        clearAllSelections();
        setConnectingState(null);
      }
      if (isAdmin && (e.key === 'Backspace' || e.key === 'Delete')) {
        const hasAnySelection =
          selectedNodeIds.length > 0 ||
          selectedZoneIds.length > 0 ||
          selectedAnnotationIds.length > 0 ||
          Boolean(selectedLinkId);

        if (hasAnySelection) {
          runWithUndo('Delete Selection', async () => {
            if (selectedNodeIds.length > 0) {
              await topology.deleteNodes(selectedNodeIds);
              setSelectedNodeIds([]);
            }
            if (selectedZoneIds.length > 0) {
              await topology.deleteZones(selectedZoneIds);
              setSelectedZoneIds([]);
            }
            if (selectedAnnotationIds.length > 0) {
              await topology.deleteAnnotations(selectedAnnotationIds);
              setSelectedAnnotationIds([]);
            }
            if (selectedLinkId) {
              await topology.deleteLink(selectedLinkId);
              setSelectedLinkId(null);
            }
          });
        }
      }
    };

    const handleKeyUp = (e) => {
      if (e.code === 'Space') {
        setIsSpacePressed(false);
        setIsPanning(false);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, [
    currentUser,
    isAdmin,
    selectedNodeIds,
    selectedZoneIds,
    selectedAnnotationIds,
    selectedLinkId,
    editingNode,
    editingSite,
    editingLink,
    editingZone,
    editingAnnotation,
    showSiteModal,
    customAddOpen,
    connectionsNode,
    showNetboxModal,
    showUsersModal,
    showQuickSearch,
    showMultiSiteOverview,
    showGlobalMap,
    zabbixModalOpen,
    auditLogOpen,
    sshSessions.length,
    isSshMinimized,
    siteToDelete,
    remotePeerModal,
    clearAllSelections,
    topology,
    undoRedo,
    runWithUndo
  ]);

  // --- Auth & Loading Screens ---
  if (authChecking) {
    return (
      <div className="min-h-screen bg-neutral-950 flex items-center justify-center text-neutral-400">
        <div className="flex flex-col items-center gap-4">
          <Network className="w-12 h-12 animate-pulse text-blue-500" />
          <p className="font-medium tracking-wide uppercase text-sm">Verifying Session...</p>
        </div>
      </div>
    );
  }

  if (!currentUser) {
    return <LoginScreen onLogin={login} error={loginError} submitting={loginSubmitting} notice={signOutNotice} />;
  }

  if (loading) {
    return (
      <div className="min-h-screen bg-neutral-950 flex items-center justify-center text-neutral-400">
        <div className="flex flex-col items-center gap-4">
          <Network className="w-12 h-12 animate-pulse text-blue-500" />
          <p className="font-medium tracking-wide uppercase text-sm">Loading Network Topologies...</p>
        </div>
      </div>
    );
  }

  if (sites.length === 0) {
    return (
      <div className="min-h-screen bg-neutral-950 flex flex-col items-center justify-center text-neutral-300 p-4">
        <div className="p-8 bg-neutral-900 rounded-2xl shadow-2xl border border-neutral-800 text-center max-w-md w-full">
          <Network className="w-16 h-16 text-blue-500 mx-auto mb-6" />
          <h2 className="text-2xl font-semibold mb-2">Welcome to TopoForge</h2>
          {isAdmin ? (
            <>
              <p className="text-neutral-500 mb-6">
                Create your first site to start designing network topologies.
              </p>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  topology.createSite(newSiteName);
                  setNewSiteName('');
                }}
                className="flex flex-col gap-3"
              >
                <input
                  type="text"
                  autoFocus
                  placeholder="Enter site name (e.g., HQ Data Center)"
                  value={newSiteName}
                  onChange={(e) => setNewSiteName(e.target.value)}
                  className="w-full px-4 py-3 bg-neutral-800 border border-neutral-700 rounded-xl text-white placeholder-neutral-500 focus:outline-none focus:border-blue-500"
                />
                <button
                  type="submit"
                  className="w-full py-3 px-4 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-medium flex items-center justify-center gap-2"
                >
                  <Plus className="w-5 h-5" /> Create Site
                </button>
              </form>
            </>
          ) : (
            <p className="text-neutral-400 text-sm mb-6">
              No sites are available yet. Please ask an Administrator to create or import a topology.
            </p>
          )}
          <button
            onClick={handleLogout}
            className="mt-5 inline-flex items-center gap-1.5 text-xs text-neutral-500 hover:text-neutral-300"
          >
            <LogOut className="w-3.5 h-3.5" /> Sign Out ({currentUser.username})
          </button>
        </div>
      </div>
    );
  }

  const canvasCursor = !isAdmin
    ? isPanning
      ? 'grabbing'
      : 'grab'
    : isPanning || isSpacePressed || mode === 'pan'
    ? isPanning
      ? 'grabbing'
      : 'grab'
    : mode === 'link' || mode === 'port-channel'
    ? 'crosshair'
    : 'default';

  return (
    <div className="flex flex-col h-screen w-full bg-[#1e1e1e] text-neutral-300 font-sans overflow-hidden selection:bg-blue-500/30">
      <IdleWarning seconds={idle.warningSeconds} onStay={idle.stayActive} onSignOut={() => handleLogout('idle')} />
      <Navbar
        currentUser={currentUser}
        isAdmin={isAdmin}
        isSidebarOpen={isSidebarOpen}
        onToggleSidebar={() => setIsSidebarOpen((p) => !p)}
        sites={sites}
        activeSiteId={activeSiteId}
        activeSite={activeSite}
        onSelectSite={(id) => {
          setActiveSiteId(id);
          clearAllSelections();
        }}
        onOpenCreateSite={() => setShowSiteModal(true)}
        onEditSite={(site) => setEditingSite({ ...site })}
        onRequestDeleteSite={(site) => setSiteToDelete(site)}
        netboxConfig={netboxConfig}
        netboxSyncing={netboxSyncing}
        onOpenNetbox={(tab) => {
          setNetboxInitialTab(tab);
          setShowNetboxModal(true);
        }}
        onSyncNetbox={async () => {
          await topology.syncActiveSiteWithNetbox();
          undoRedo.clearSiteHistory(activeSiteId);
        }}
        onAddFromNetbox={isAdmin ? () => setCustomAddOpen(true) : undefined}
        onOpenAlerts={() => {
          setDiscoveryTab((t) => ({ tab: 'alerts', key: t.key + 1 }));
          setDiscoveryModalOpen(true);
        }}
        onCopyDeepLink={handleCopyDeepLink}
        onOpenQuickSearch={() => setShowQuickSearch(true)}
        onOpenMultiSiteOverview={() => setShowMultiSiteOverview(true)}
        onOpenGlobalMap={() => setShowGlobalMap(true)}
        onExportPng={handleExportPng}
        onExportSvg={handleExportSvg}
        onExportJson={handleExportJson}
        onImportJsonFile={(file) => {
          topology.importSiteFromJson(file).then((created) => {
            if (created) {
              clearAllSelections();
            }
          });
        }}
        zoomScale={zoomScale}
        onZoomIn={zoomIn}
        onZoomOut={zoomOut}
        onFitToScreen={handleFitToScreen}
        onResetZoom={resetZoom}
        mode={mode}
        onChangeMode={(nextMode) => {
          setMode(nextMode);
          setConnectingState(null);
        }}
        snapToGrid={snapToGrid}
        onToggleSnapToGrid={handleToggleSnapToGrid}
        canUndo={undoRedo.canUndo}
        canRedo={undoRedo.canRedo}
        onUndo={undoRedo.undo}
        onRedo={undoRedo.redo}
        layerVisibility={layerVisibility}
        onToggleLayer={handleToggleLayer}
        onResetLayers={handleResetLayers}
        onOpenUsers={() => setShowUsersModal(true)}
        zabbixData={zabbixData}
        onOpenZabbix={() => setZabbixModalOpen(true)}
        onOpenAuditLog={() => setAuditLogOpen(true)}
        onOpenDiscovery={() => setDiscoveryModalOpen(true)}
        onOpenWebSshSettings={() => setWebSshSettingsOpen(true)}
        onLogout={handleLogout}
        onLogoutOthers={async () => {
          if (!window.confirm('Sign out your other browsers and devices? This one stays signed in.')) return;
          try {
            const r = await apiFetch('/auth/logout-others', { method: 'POST' });
            const d = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
            showToast(d.ended ? `${d.ended} other session(s) signed out` : 'No other sessions were open');
          } catch (err) {
            showToast(err.message);
          }
        }}
      />

      <div className="flex flex-1 overflow-hidden relative">
        {isAdmin && (
          <Sidebar
            isOpen={isSidebarOpen}
            onToggle={() => setIsSidebarOpen((p) => !p)}
            onDragStart={handleDragStart}
            onAddRemotePeer={() =>
              openCreateRemotePeerModal(240 - panOffset.x / zoomScale, 120 - panOffset.y / zoomScale)
            }
            onAddZone={() =>
              runWithUndo('Add Zone', () =>
                topology.addZone(180 - panOffset.x / zoomScale, 140 - panOffset.y / zoomScale)
              )
            }
            onAddAnnotation={() =>
              runWithUndo('Add Text Note', () =>
                topology.addAnnotation(220 - panOffset.x / zoomScale, 160 - panOffset.y / zoomScale)
              ).then((ann) => {
                  if (ann) {
                    setSelectedAnnotationIds([ann.id]);
                    setEditingAnnotation({ ...ann });
                  }
                })
            }
          />
        )}

        <TopologyCanvas
          canvasWrapperRef={canvasWrapperRef}
          zoomScale={zoomScale}
          panOffset={panOffset}
          canvasCursor={canvasCursor}
          isAdmin={isAdmin}
          mode={mode}
          isDragging={Boolean(dragState)}
          zones={activeZones}
          annotations={activeAnnotations}
          nodes={activeNodes}
          links={activeLinks}
          localZoneRects={localZoneRects}
          localAnnotationRects={localAnnotationRects}
          localNodePositions={localNodePositions}
          selectedZoneIds={selectedZoneIds}
          selectedAnnotationIds={selectedAnnotationIds}
          selectedNodeIds={selectedNodeIds}
          selectedLinkId={selectedLinkId}
          highlightedNodeId={highlightedNodeId}
          connectingState={connectingState}
          mousePos={mousePos}
          selectionBox={selectionBox}
          alignmentGuides={alignmentGuides}
          snapToGrid={snapToGrid}
          layerVisibility={layerVisibility}
          onDragOver={handleDragOver}
          onDrop={handleDrop}
          onPointerDown={handleCanvasPointerDown}
          onPointerMove={handleCanvasPointerMove}
          onPointerUp={handleCanvasPointerUp}
          onZonePointerDown={handleZonePointerDown}
          onZoneResizePointerDown={handleZoneResizePointerDown}
          onEditZone={(zone) => {
            setDragState(null);
            setEditingZone({ ...zone });
          }}
          onDeleteZone={(id) => {
            runWithUndo('Delete Zone', () => topology.deleteZones([id]));
            setSelectedZoneIds((prev) => prev.filter((zId) => zId !== id));
          }}
          onAnnotationPointerDown={handleAnnotationPointerDown}
          onAnnotationResizePointerDown={handleAnnotationResizePointerDown}
          onEditAnnotation={(ann) => {
            setDragState(null);
            setEditingAnnotation({ ...ann });
          }}
          onDeleteAnnotation={(id) => {
            runWithUndo('Delete Note', () => topology.deleteAnnotations([id]));
            setSelectedAnnotationIds((prev) => prev.filter((aId) => aId !== id));
          }}
          onSelectLink={(id) => {
            setSelectedLinkId(id);
            setSelectedNodeIds([]);
            setSelectedZoneIds([]);
          }}
          onEditLink={(link) => setEditingLink({ ...link })}
          onDeleteLink={(id) => {
            runWithUndo('Delete Link', () => topology.deleteLink(id));
            if (selectedLinkId === id) setSelectedLinkId(null);
          }}
          onNodePointerDown={handleNodePointerDown}
          onNodePointerUp={handleNodePointerUp}
          onNodeDoubleClick={(node) => {
            setDragState(null);
            if (node.type === 'remote_peer' && isAdmin) {
              setRemotePeerModal({
                isNew: false,
                id: node.id,
                remoteSiteId: node.remoteSiteId || '',
                remoteSiteName: node.remoteSiteName || '',
                remoteSiteSlug: node.remoteSiteSlug || '',
                remoteNodeId: node.remoteNodeId || '',
                name: node.name || '',
                remoteDeviceType: node.remoteDeviceType || 'router',
                description: node.description || '',
                url: node.url || ''
              });
            } else {
              setEditingNode({ ...node });
            }
          }}
          onJumpToRemoteSite={handleJumpToRemoteSite}
          onDeleteNode={(id) => {
            topology.deleteNodes([id]);
            setSelectedNodeIds((prev) => prev.filter((nId) => nId !== id));
          }}
          onAlignSelected={handleAlignSelected}
          onDeleteSelectedGroup={() => {
            topology.deleteNodes(selectedNodeIds);
            topology.deleteZones(selectedZoneIds);
            topology.deleteAnnotations(selectedAnnotationIds);
            clearAllSelections();
          }}
          onZoomIn={zoomIn}
          onZoomOut={zoomOut}
          onFitToScreen={handleFitToScreen}
          onResetZoom={resetZoom}
          onChangeMode={(nextMode) => {
            setMode(nextMode);
            setConnectingState(null);
          }}
          onToggleSnapToGrid={handleToggleSnapToGrid}
          onAutoLayout={handleAutoLayout}
          canUndo={undoRedo.canUndo}
          canRedo={undoRedo.canRedo}
          onUndo={undoRedo.undo}
          onRedo={undoRedo.redo}
          onToggleLayer={handleToggleLayer}
          onResetLayers={handleResetLayers}
          onDuplicateNode={handleDuplicateNode}
          onOpenWebSsh={webSshAllowed ? handleOpenWebSsh : undefined}
          onQuickUpdateLink={handleQuickUpdateLink}
          showToast={showToast}
          activeSite={activeSite}
          netboxSyncing={netboxSyncing}
          onSyncSite={isAdmin ? async () => {
            await topology.syncActiveSiteWithNetbox();
            undoRedo.clearSiteHistory(activeSiteId);
          } : undefined}
          onReadDevice={isAdmin ? handleReadDevice : undefined}
          onSelectNodeById={(n) => handleQuickSearchSelect({ kind: 'node', item: n, siteId: n.siteId })}
          onShowConnections={isAdmin ? (node) => setConnectionsNode(node) : undefined}
          onAddFromNetbox={isAdmin ? () => setCustomAddOpen(true) : undefined}
          onRefreshDevice={isAdmin ? async (node) => {
            await topology.refreshNodeFromNetbox(node);
            undoRedo.clearSiteHistory(node.siteId);
          } : undefined}
          pingStatuses={pingStatuses}
          pingSummary={pingSummary}
          pingConfig={pingConfig}
          pingRunning={pingRunning}
          onRunPingNow={handleRunPingNow}
          onUpdatePingConfig={handleUpdatePingConfig}
          zabbixStatuses={zabbixData?.statuses || {}}
          linkTraffic={linkTraffic && linkTraffic.siteId === activeSiteId ? linkTraffic : null}
          onSaveTrafficThresholds={isAdmin ? saveTrafficThresholds : undefined}
          onClearSelections={clearAllSelections}
        />
      </div>

      {statusMessage && (
        <div className="fixed top-16 right-6 bg-blue-600 text-white text-xs font-medium px-4 py-2 rounded-lg shadow-xl z-[130]">
          {statusMessage}
        </div>
      )}

      {/* Modals */}
      <GlobalMapModal
        isOpen={showGlobalMap}
        sites={sites}
        nodes={nodes}
        links={links}
        zones={zones}
        pingStatuses={pingStatuses}
        zabbixStatuses={zabbixData?.statuses || {}}
        isAdmin={isAdmin}
        showToast={showToast}
        onJumpToDevice={(siteId, nodeId) => {
          setActiveSiteId(siteId);
          clearAllSelections();
          const targetNode = nodes.find((n) => n.id === nodeId);
          if (targetNode) {
            const pos = localNodePositions[targetNode.id] || { x: targetNode.x, y: targetNode.y };
            focusOnPoint(pos.x + NODE_CENTER_OFFSET, pos.y + NODE_CENTER_OFFSET, 1.1, siteId);
            setSelectedNodeIds([targetNode.id]);
            setHighlightedNodeId(targetNode.id);
            setTimeout(() => setHighlightedNodeId(null), 2600);
          }
        }}
        onClose={() => setShowGlobalMap(false)}
      />
      <MultiSiteOverviewModal
        isOpen={showMultiSiteOverview}
        sites={sites}
        nodes={nodes}
        links={links}
        zones={zones}
        activeSiteId={activeSiteId}
        onSelectSite={(siteId) => {
          setActiveSiteId(siteId);
          clearAllSelections();
        }}
        onJumpToDevice={(siteId, nodeId) => {
          setActiveSiteId(siteId);
          clearAllSelections();
          const targetNode = nodes.find((n) => n.id === nodeId);
          if (targetNode) {
            const pos = localNodePositions[targetNode.id] || { x: targetNode.x, y: targetNode.y };
            focusOnPoint(pos.x + NODE_CENTER_OFFSET, pos.y + NODE_CENTER_OFFSET, 1.1, siteId);
            setSelectedNodeIds([targetNode.id]);
            setHighlightedNodeId(targetNode.id);
            setTimeout(() => setHighlightedNodeId(null), 2600);
          }
        }}
        onClose={() => setShowMultiSiteOverview(false)}
      />
      <AddFromNetboxModal
        open={customAddOpen && isAdmin && activeSite?.kind === 'custom'}
        site={activeSite}
        showToast={showToast}
        onClose={() => setCustomAddOpen(false)}
        onAdd={async (deviceIds, { openConnections } = {}) => {
          let at = { x: 300, y: 220 };
          const rect = canvasWrapperRef.current?.getBoundingClientRect();
          if (rect) at = getScaledCoordinates(rect.left + rect.width / 2 - NODE_SIZE / 2, rect.top + rect.height / 2 - NODE_SIZE / 2);
          const data = await topology.customAddDevices(activeSite.id, deviceIds, { x: Math.max(20, Math.round(at.x)), y: Math.max(20, Math.round(at.y)) });
          undoRedo.clearSiteHistory(activeSite.id);
          if (data?.added?.length === 1) {
            setSelectedNodeIds([data.added[0].id]);
            if (openConnections) setTimeout(() => setConnectionsNode(data.added[0]), 50);
          }
          return data;
        }}
      />
      <ConnectionsModal
        open={Boolean(connectionsNode) && isAdmin && activeSite?.kind === 'custom'}
        site={activeSite}
        node={connectionsNode}
        showToast={showToast}
        onClose={() => setConnectionsNode(null)}
        onAdd={async (keys) => {
          const data = await topology.customAddConnections(activeSite.id, connectionsNode.id, keys);
          undoRedo.clearSiteHistory(activeSite.id);
          return data;
        }}
      />
      <SiteModals
        showCreate={showSiteModal && isAdmin}
        newSiteName={newSiteName}
        setNewSiteName={setNewSiteName}
        newSiteKind={newSiteKind}
        setNewSiteKind={setNewSiteKind}
        onCreateSite={(e) => {
          e.preventDefault();
          topology.createSite(newSiteName, newSiteKind).then((site) => {
            if (site?.kind === 'custom') setCustomAddOpen(true);
          });
          setShowSiteModal(false);
          setNewSiteName('');
          setNewSiteKind('');
          clearAllSelections();
        }}
        onCloseCreate={() => {
          setShowSiteModal(false);
          setNewSiteName('');
          setNewSiteKind('');
        }}
        editingSite={isAdmin ? editingSite : null}
        setEditingSite={setEditingSite}
        onRenameSite={async (e) => {
          e.preventDefault();
          if (editingSite && (await topology.renameSite(editingSite.id, editingSite.name))) {
            setEditingSite(null);
          }
        }}
        siteToDelete={isAdmin ? siteToDelete : null}
        onConfirmDeleteSite={async () => {
          if (siteToDelete) {
            await topology.deleteSite(siteToDelete.id);
            setSiteToDelete(null);
            clearAllSelections();
          }
        }}
        onCancelDeleteSite={() => setSiteToDelete(null)}
      />

      <NodeModal
        node={editingNode}
        nodes={nodes}
        activeSite={activeSite}
        netboxConfig={netboxConfig}
        isAdmin={isAdmin}
        onChange={setEditingNode}
        onSave={async (e, netboxPayload = null) => {
          e.preventDefault();
          if (!editingNode) return;
          if (editingNode.isNew) {
            const created = await runWithUndo(`Add ${editingNode.name || 'Device'}`, () =>
              topology.addNode(
                editingNode.type,
                editingNode.x,
                editingNode.y,
                {
                  name: editingNode.name || '',
                  description: editingNode.description || '',
                  url: editingNode.url || '',
                  createInNetbox: netboxPayload
                }
              )
            );
            if (created) {
              setSelectedNodeIds([created.id]);
              setSelectedZoneIds([]);
              setSelectedLinkId(null);
            }
          } else {
            await runWithUndo(`Edit ${editingNode.name || 'Device'}`, () =>
              topology.updateNodeDetails(editingNode.id, {
                name: editingNode.name || '',
                description: editingNode.description || '',
                url: editingNode.url || '',
                type: editingNode.type || 'switch_l2'
              })
            );
          }
          setEditingNode(null);
        }}
        onDelete={(id) => {
          runWithUndo('Delete Device', () => topology.deleteNodes([id]));
          setSelectedNodeIds((prev) => prev.filter((nId) => nId !== id));
        }}
        onJumpToRemoteSite={handleJumpToRemoteSite}
        onOpenWebSsh={webSshAllowed ? handleOpenWebSsh : undefined}
        onClose={() => setEditingNode(null)}
      />

      <LinkModal
        link={editingLink}
        nodes={nodes}
        isAdmin={isAdmin}
        onChange={setEditingLink}
        onSave={async (e) => {
          e.preventDefault();
          if (!editingLink) return;
          await runWithUndo('Edit Link', () =>
            topology.updateLinkDetails(editingLink.id, editingLink)
          );
          setEditingLink(null);
        }}
        onDelete={(id) => {
          runWithUndo('Delete Link', () => topology.deleteLink(id));
          if (selectedLinkId === id) setSelectedLinkId(null);
        }}
        onClose={() => setEditingLink(null)}
      />

      {isAdmin && (
        <ZoneModal
          zone={editingZone}
          onChange={setEditingZone}
          onSave={async (e) => {
            e.preventDefault();
            if (!editingZone) return;
            await runWithUndo('Edit Zone', () =>
              topology.updateZoneDetails(editingZone.id, editingZone)
            );
            setEditingZone(null);
          }}
          onDelete={(id) => {
            runWithUndo('Delete Zone', () => topology.deleteZones([id]));
            setSelectedZoneIds((prev) => prev.filter((zId) => zId !== id));
          }}
          onClose={() => setEditingZone(null)}
        />
      )}

      {isAdmin && (
        <AnnotationModal
          annotation={editingAnnotation}
          onChange={setEditingAnnotation}
          onSave={async (e) => {
            e.preventDefault();
            if (!editingAnnotation) return;
            await runWithUndo('Edit Note', () =>
              topology.updateAnnotationDetails(editingAnnotation.id, editingAnnotation)
            );
            setEditingAnnotation(null);
          }}
          onDelete={(id) => {
            runWithUndo('Delete Note', () => topology.deleteAnnotations([id]));
            setSelectedAnnotationIds((prev) => prev.filter((aId) => aId !== id));
          }}
          onClose={() => setEditingAnnotation(null)}
        />
      )}

      {isAdmin && (
        <RemotePeerModal
          modalData={remotePeerModal}
          sites={sites}
          nodes={nodes}
          activeSiteId={activeSiteId}
          activeNodes={activeNodes}
          onChange={setRemotePeerModal}
          onSave={async (e) => {
            e.preventDefault();
            if (!remotePeerModal) return;
            const peerId = await topology.saveRemotePeer(remotePeerModal);
            if (peerId) setSelectedNodeIds([peerId]);
            setRemotePeerModal(null);
          }}
          onDelete={(id) => {
            topology.deleteNodes([id]);
            setSelectedNodeIds((prev) => prev.filter((nId) => nId !== id));
          }}
          onClose={() => setRemotePeerModal(null)}
        />
      )}

      {isAdmin && (
        <NetboxModal
          isOpen={showNetboxModal}
          initialTab={netboxInitialTab}
          netboxConfig={netboxConfig}
          setNetboxConfig={setNetboxConfig}
          sites={sites}
          onImportedSite={(data) => {
            topology.applyNetboxImportedSite(data);
            clearAllSelections();
          }}
          onClose={() => setShowNetboxModal(false)}
        />
      )}

      {isAdmin && (
        <UsersModal
          onSessionSettingsChange={applySessionInfo}
          isOpen={showUsersModal}
          currentUser={currentUser}
          setCurrentUser={setCurrentUser}
          showToast={showToast}
          onClose={() => setShowUsersModal(false)}
        />
      )}

      <QuickSearchModal
        isOpen={showQuickSearch}
        sites={sites}
        nodes={nodes}
        links={links}
        zones={zones}
        onSelectResult={handleQuickSearchSelect}
        onClose={() => setShowQuickSearch(false)}
      />
          <WebSshModal
        sessions={sshSessions}
        activeSessionId={activeSshSessionId}
        isMinimized={isSshMinimized}
        onSelectSession={setActiveSshSessionId}
        onNewTab={() => handleOpenWebSsh(null)}
        onCloseSession={handleCloseSshSession}
        onCloseAll={handleCloseAllSshSessions}
        onToggleMinimize={setIsSshMinimized}
        onToast={showToast}
      />

          <ZabbixModal
        isOpen={zabbixModalOpen}
        isAdmin={isAdmin}
        zabbixData={zabbixData}
        zabbixSyncing={zabbixSyncing}
        onSyncNow={handleSyncZabbix}
        onUpdatedSnapshot={(snap) => setZabbixData(snap)}
        onJumpToDevice={(siteId, nodeId) => {
          setActiveSiteId(siteId);
          clearAllSelections();
          const targetNode = nodes.find((n) => n.id === nodeId);
          if (targetNode) {
            const pos = localNodePositions[targetNode.id] || { x: targetNode.x, y: targetNode.y };
            focusOnPoint(pos.x + NODE_CENTER_OFFSET, pos.y + NODE_CENTER_OFFSET, 1.1, siteId);
            setSelectedNodeIds([targetNode.id]);
            setHighlightedNodeId(targetNode.id);
            setTimeout(() => setHighlightedNodeId(null), 2600);
          }
        }}
        onToast={showToast}
        onClose={() => setZabbixModalOpen(false)}
      />

      {isAdmin && (
        <WebSshSettingsModal
          isOpen={webSshSettingsOpen}
          onToast={showToast}
          onSaved={refreshWebSshAccess}
          onClose={() => setWebSshSettingsOpen(false)}
        />
      )}

      {isAdmin && (
        <DiscoveryModal
          isOpen={discoveryModalOpen}
          activeSite={activeSite}
          onToast={showToast}
          initialTab={discoveryTab.tab}
          initialTabKey={discoveryTab.key}
          initialFocus={discoveryTab.focus}
          onClose={() => setDiscoveryModalOpen(false)}
        />
      )}
      {isAdmin && (
        <ActivityBar
          onOpen={(tab) => {
            setDiscoveryTab((t) => ({ tab, key: t.key + 1 }));
            setDiscoveryModalOpen(true);
          }}
        />
      )}

      <AuditLogModal
        isOpen={auditLogOpen}
        onClose={() => setAuditLogOpen(false)}
        onToast={showToast}
      />

    </div>
  );
}
