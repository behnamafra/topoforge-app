import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Network, Plus, LogOut } from 'lucide-react';
import { NODE_SIZE, ZOOM_MIN, ZOOM_MAX, ZOOM_STEP } from './constants/topology';
import { useAuth } from './hooks/useAuth';
import { apiFetch } from './api/client';
import { useTopology } from './hooks/useTopology';
import { useUndoRedo } from './hooks/useUndoRedo';

import LoginScreen from './components/auth/LoginScreen';
import IdleWarning from './components/auth/IdleWarning';
import { useIdleSignOut } from './hooks/useIdleSignOut';
import Navbar from './components/layout/Navbar';
import Sidebar from './components/layout/Sidebar';
import TopologyCanvas from './features/topology/canvas/TopologyCanvas';
import { usePing } from './features/ping/usePing';
import { useZabbix } from './features/zabbix/useZabbix';
import { useWebSsh } from './features/webssh/useWebSsh';
import { useDiscoveryUi } from './features/discovery/useDiscoveryUi';
import { useKeyboardShortcuts } from './features/topology/hooks/useKeyboardShortcuts';
import { useCanvasInteractions } from './features/topology/hooks/useCanvasInteractions';
import AppModals from './AppModals';
import { useNodeActions } from './features/topology/hooks/useNodeActions';
import { useLayerVisibility } from './features/topology/hooks/useLayerVisibility';
import { useExport } from './features/topology/hooks/useExport';
import { useNavigation } from './features/topology/hooks/useNavigation';
import { useSiteViewports } from './features/topology/hooks/useSiteViewports';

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
  const { activeSiteIdRef, zoomScale, panOffset, updateSiteViewport, setZoomScale, setPanOffset } = useSiteViewports(activeSiteId);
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
  const { layerVisibility, handleToggleLayer, handleResetLayers } = useLayerVisibility();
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


  const { focusOnPoint, handleJumpToRemoteSite, handleQuickSearchSelect } = useNavigation({ activeSiteId, activeSiteIdRef, canvasWrapperRef, clearAllSelections, localNodePositions, localZoneRects, nodes, setActiveSiteId, setHighlightedNodeId, setPanOffset, setSelectedLinkId, setSelectedNodeIds, setSelectedZoneIds, showToast, sites, updateSiteViewport, zoomScale });

  const { handleCopyDeepLink, handleExportJson, handleExportSvg, handleExportPng } = useExport({ activeAnnotations, activeLinks, activeNodes, activeSite, activeZones, localAnnotationRects, localNodePositions, localZoneRects, showToast });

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

  const { handleDragStart, handleDragOver, handleDrop, handleCanvasPointerDown, handleCanvasPointerMove, handleCanvasPointerUp, handleNodePointerDown, handleNodePointerUp, handleZonePointerDown, handleZoneResizePointerDown, handleAnnotationPointerDown, handleAnnotationResizePointerDown } = useCanvasInteractions({ activeAnnotations, activeNodes, activeZones, canvasWrapperRef, clearAllSelections, connectingState, currentUser, dragState, getScaledCoordinates, initialPanOffsetRef, isAdmin, isPanning, isSpacePressed, layerVisibility, loading, localAnnotationRects, localNodePositions, localZoneRects, mode, openCreateRemotePeerModal, panOffset, panStartRef, pendingDragSnapshotRef, pendingResizeSnapshotRef, resizingAnnotationState, resizingZoneState, runWithUndo, selectedAnnotationIds, selectedNodeIds, selectedZoneIds, selectionBox, setAlignmentGuides, setConnectingState, setDragState, setEditingAnnotation, setEditingNode, setIsPanning, setLocalAnnotationRects, setLocalNodePositions, setLocalZoneRects, setMousePos, setPanOffset, setResizingAnnotationState, setResizingZoneState, setSelectedAnnotationIds, setSelectedLinkId, setSelectedNodeIds, setSelectedZoneIds, setSelectionBox, setZoomScale, sites, snapToGrid, topology, undoRedo });


  const { handleAutoLayout, handleDuplicateNode, handleQuickUpdateLink, handleToggleSnapToGrid, handleAlignSelected } = useNodeActions({ activeAnnotations, activeLinks, activeNodes, activeZones, isAdmin, localAnnotationRects, localNodePositions, localZoneRects, runWithUndo, selectedAnnotationIds, selectedNodeIds, selectedZoneIds, setLocalAnnotationRects, setLocalNodePositions, setLocalZoneRects, setSelectedNodeIds, setSnapToGrid, showToast, topology, undoRedo });
  const { sshSessions, setSshSessions, webSshSettingsOpen, setWebSshSettingsOpen, webSshAllowed, activeSshSessionId, setActiveSshSessionId, isSshMinimized, setIsSshMinimized, refreshWebSshAccess, handleOpenWebSsh, handleCloseSshSession, handleCloseAllSshSessions } = useWebSsh({ currentUser });
  const [auditLogOpen, setAuditLogOpen] = useState(false);
  const [zabbixModalOpen, setZabbixModalOpen] = useState(false);
  const { discoveryModalOpen, setDiscoveryModalOpen, discoveryTab, setDiscoveryTab, handleReadDevice } = useDiscoveryUi({ showToast });
  const { zabbixData, setZabbixData, zabbixSyncing, linkTraffic, saveTrafficThresholds, handleSyncZabbix } = useZabbix({ activeSiteId, currentUser, isAdmin, layerVisibility, showToast });
  const { pingStatuses, pingSummary, pingConfig, pingRunning, handleRunPingNow, handleUpdatePingConfig } = usePing({ currentUser, isAdmin, showToast });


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

  useKeyboardShortcuts({ auditLogOpen, clearAllSelections, connectionsNode, currentUser, customAddOpen, editingAnnotation, editingLink, editingNode, editingSite, editingZone, isAdmin, isSshMinimized, remotePeerModal, runWithUndo, selectedAnnotationIds, selectedLinkId, selectedNodeIds, selectedZoneIds, setConnectingState, setIsPanning, setIsSpacePressed, setSelectedAnnotationIds, setSelectedLinkId, setSelectedNodeIds, setSelectedZoneIds, setShowQuickSearch, showGlobalMap, showMultiSiteOverview, showNetboxModal, showQuickSearch, showSiteModal, showUsersModal, siteToDelete, sshSessions, topology, undoRedo, zabbixModalOpen });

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

      <AppModals {...{ activeNodes, activeSite, activeSiteId, activeSshSessionId, applySessionInfo, auditLogOpen, canvasWrapperRef, clearAllSelections, connectionsNode, currentUser, customAddOpen, discoveryModalOpen, discoveryTab, editingAnnotation, editingLink, editingNode, editingSite, editingZone, focusOnPoint, getScaledCoordinates, handleCloseAllSshSessions, handleCloseSshSession, handleJumpToRemoteSite, handleOpenWebSsh, handleQuickSearchSelect, handleSyncZabbix, isAdmin, isSshMinimized, links, localNodePositions, netboxConfig, netboxInitialTab, newSiteKind, newSiteName, nodes, pingStatuses, refreshWebSshAccess, remotePeerModal, runWithUndo, selectedLinkId, setActiveSiteId, setActiveSshSessionId, setAuditLogOpen, setConnectionsNode, setCurrentUser, setCustomAddOpen, setDiscoveryModalOpen, setDiscoveryTab, setEditingAnnotation, setEditingLink, setEditingNode, setEditingSite, setEditingZone, setHighlightedNodeId, setIsSshMinimized, setNetboxConfig, setNewSiteKind, setNewSiteName, setRemotePeerModal, setSelectedAnnotationIds, setSelectedLinkId, setSelectedNodeIds, setSelectedZoneIds, setShowGlobalMap, setShowMultiSiteOverview, setShowNetboxModal, setShowQuickSearch, setShowSiteModal, setShowUsersModal, setSiteToDelete, setWebSshSettingsOpen, setZabbixData, setZabbixModalOpen, showGlobalMap, showMultiSiteOverview, showNetboxModal, showQuickSearch, showSiteModal, showToast, showUsersModal, siteToDelete, sites, sshSessions, topology, undoRedo, webSshAllowed, webSshSettingsOpen, zabbixData, zabbixModalOpen, zabbixSyncing, zones }} />
    </div>
  );
}
