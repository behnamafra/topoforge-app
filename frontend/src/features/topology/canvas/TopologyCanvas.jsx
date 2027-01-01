import React, { useState, useCallback, useEffect } from 'react';
import { Trash2, Eye } from 'lucide-react';
import ZonesLayer from './ZonesLayer';
import LinksLayer from './LinksLayer';
import NodesLayer from './NodesLayer';
import AnnotationsLayer from './AnnotationsLayer';
import FloatingCanvasControls from './FloatingCanvasControls';
import TrafficLegend from './TrafficLegend';
import CanvasContextMenu from './CanvasContextMenu';
import PingBandwidthWidget from './PingBandwidthWidget';
import SiteSyncStatus from './SiteSyncStatus';
import DevicePanel from './DevicePanel';

export default function TopologyCanvas({
  canvasWrapperRef,
  zoomScale,
  panOffset,
  canvasCursor,
  isAdmin,
  mode,
  isDragging,
  zones,
  annotations = [],
  nodes,
  links,
  localZoneRects,
  localAnnotationRects = {},
  localNodePositions,
  selectedZoneIds,
  selectedAnnotationIds = [],
  selectedNodeIds,
  selectedLinkId,
  highlightedNodeId,
  connectingState,
  mousePos,
  selectionBox,
  alignmentGuides = [],
  snapToGrid = false,
  layerVisibility = {
    portLabels: true,
    linkBadges: true,
    zones: true,
    annotations: true,
    netboxBadges: true,
    pingStatus: true,
    zabbixAlerts: true
  },
  onDragOver,
  onDrop,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onZonePointerDown,
  onZoneResizePointerDown,
  onEditZone,
  onDeleteZone,
  onAnnotationPointerDown,
  onAnnotationResizePointerDown,
  onEditAnnotation,
  onDeleteAnnotation,
  onSelectLink,
  onEditLink,
  onDeleteLink,
  onNodePointerDown,
  onNodePointerUp,
  onNodeDoubleClick,
  onJumpToRemoteSite,
  onDeleteNode,
  onDuplicateNode,
  onOpenWebSsh,
  onQuickUpdateLink,
  showToast,
  onAlignSelected,
  onDeleteSelectedGroup,
  onZoomIn,
  onZoomOut,
  onFitToScreen,
  onResetZoom,
  onChangeMode,
  onToggleSnapToGrid,
  onAutoLayout,
  canUndo = false,
  canRedo = false,
  onUndo,
  onRedo,
  onToggleLayer,
  onResetLayers,
  pingStatuses = {},
  pingSummary = null,
  pingConfig = { enabled: true, intervalSec: 30, probeMode: 'auto' },
  pingRunning = false,
  onRunPingNow,
  onUpdatePingConfig,
  zabbixStatuses = {},
  onClearSelections,
  activeSite = null,
  netboxSyncing = false,
  onSyncSite,
  onReadDevice,
  onRefreshDevice,
  onShowConnections,
  onAddFromNetbox,
  linkTraffic = null,
  onSaveTrafficThresholds,
  onSelectNodeById
}) {
  const [contextMenu, setContextMenu] = useState(null);

  // 9.1.0: device panel — opens with a single selected device (unless turned off), or from the menu
  const [panelForced, setPanelForced] = useState(null);
  const [panelClosed, setPanelClosed] = useState(null);
  const [panelAuto, setPanelAuto] = useState(() => {
    try { return localStorage.getItem('topoforge_device_panel_auto') !== '0'; } catch (_) { return true; }
  });
  const selectedOne = selectedNodeIds.length === 1 ? nodes.find((n) => n.id === selectedNodeIds[0] && n.type !== 'remote_peer') : null;
  const selKey = selectedNodeIds.join(',');
  useEffect(() => {
    setPanelClosed(null);
    setPanelForced((f) => (f && selectedNodeIds.length === 1 && selectedNodeIds[0] === f ? f : null));
  }, [selKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const panelNode = panelForced
    ? nodes.find((n) => n.id === panelForced) || null
    : panelAuto && selectedOne && panelClosed !== selectedOne.id && !connectingState ? selectedOne : null;
  const closePanel = useCallback(() => {
    setPanelForced(null);
    if (panelNode) setPanelClosed(panelNode.id);
  }, [panelNode]);
  useEffect(() => {
    if (!panelNode) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape' && !e.target.closest?.('input, textarea, select, [contenteditable]')) closePanel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [panelNode, closePanel]);
  const togglePanelAuto = useCallback((on) => {
    // turning it off keeps the panel that is open now
    if (!on && panelNode) setPanelForced(panelNode.id);
    setPanelAuto(on);
    try { localStorage.setItem('topoforge_device_panel_auto', on ? '1' : '0'); } catch (_) { /* private mode */ }
  }, [panelNode]);
  const totalSelectedCount = selectedNodeIds.length + selectedZoneIds.length + selectedAnnotationIds.length;

  const handleNodeContextMenu = useCallback((e, node) => {
    setContextMenu({
      type: 'node',
      x: e.clientX,
      y: e.clientY,
      item: node
    });
  }, []);

  const handleLinkContextMenu = useCallback(
    (e, link) => {
      onSelectLink?.(link.id);
      setContextMenu({
        type: 'link',
        x: e.clientX,
        y: e.clientY,
        item: link
      });
    },
    [onSelectLink]
  );

  return (
    <>
      <main
        className="flex-1 relative bg-[#1e1e1e] overflow-hidden"
        ref={canvasWrapperRef}
        onDragOver={onDragOver}
        onDrop={onDrop}
        onPointerDown={(e) => {
          if (contextMenu) setContextMenu(null);
          onPointerDown(e);
        }}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onPointerLeave={onPointerUp}
        style={{
          backgroundImage: 'radial-gradient(circle at 1px 1px, #333 1px, transparent 0)',
          backgroundSize: `${24 * zoomScale}px ${24 * zoomScale}px`,
          backgroundPosition: `${panOffset.x}px ${panOffset.y}px`,
          cursor: canvasCursor
        }}
      >
        <div
          id="canvas-inner"
          className="absolute inset-0 origin-top-left"
          style={{
            transform: `translate(${panOffset.x}px, ${panOffset.y}px) scale(${zoomScale})`
          }}
        >
          {/* Layer 1: Zone Boxes */}
          {layerVisibility.zones && (
            <ZonesLayer
              zones={zones}
              localZoneRects={localZoneRects}
              selectedZoneIds={selectedZoneIds}
              isAdmin={isAdmin}
              onZonePointerDown={onZonePointerDown}
              onZoneResizePointerDown={onZoneResizePointerDown}
              onEditZone={onEditZone}
              onDeleteZone={onDeleteZone}
            />
          )}

          {/* Layer 1.5: Free-form Text Annotations */}
          {layerVisibility.annotations && (
            <AnnotationsLayer
              annotations={annotations}
              localAnnotationRects={localAnnotationRects}
              selectedAnnotationIds={selectedAnnotationIds}
              isAdmin={isAdmin}
              onAnnotationPointerDown={onAnnotationPointerDown}
              onAnnotationResizePointerDown={onAnnotationResizePointerDown}
              onEditAnnotation={onEditAnnotation}
              onDeleteAnnotation={onDeleteAnnotation}
            />
          )}

          {/* Layer 2: Links & Port-Channels */}
          <LinksLayer
            links={links}
            nodes={nodes}
            localNodePositions={localNodePositions}
            selectedLinkId={selectedLinkId}
            isAdmin={isAdmin}
            mode={mode}
            connectingState={connectingState}
            mousePos={mousePos}
            showPortLabels={layerVisibility.portLabels}
            showLinkBadges={layerVisibility.linkBadges}
            showZabbixAlerts={layerVisibility.zabbixAlerts !== false}
            zabbixStatuses={zabbixStatuses}
            traffic={layerVisibility.linkTraffic !== false && linkTraffic?.data?.configured ? linkTraffic.data.links : null}
            onSelectLink={onSelectLink}
            onLinkContextMenu={handleLinkContextMenu}
            onEditLink={onEditLink}
            onDeleteLink={onDeleteLink}
          />

          {/* Layer 3: Device Nodes */}
          <NodesLayer
            nodes={nodes}
            localNodePositions={localNodePositions}
            selectedNodeIds={selectedNodeIds}
            highlightedNodeId={highlightedNodeId}
            connectingState={connectingState}
            isAdmin={isAdmin}
            mode={mode}
            isDragging={isDragging}
            showNetboxBadges={layerVisibility.netboxBadges}
            showPingStatus={layerVisibility.pingStatus !== false}
            pingStatuses={pingStatuses}
            showZabbixAlerts={layerVisibility.zabbixAlerts !== false}
            zabbixStatuses={zabbixStatuses}
            onNodePointerDown={onNodePointerDown}
            onNodePointerUp={onNodePointerUp}
            onNodeDoubleClick={onNodeDoubleClick}
            onNodeContextMenu={handleNodeContextMenu}
            onJumpToRemoteSite={onJumpToRemoteSite}
            onDeleteNode={onDeleteNode}
          />

          {/* Layer 3.5: Smart Alignment Guide Lines */}
          {isAdmin &&
            alignmentGuides.map((g, idx) =>
              g.orientation === 'vertical' ? (
                <div
                  key={`vg-${idx}`}
                  style={{
                    left: `${g.pos}px`,
                    top: `${g.from}px`,
                    height: `${Math.max(20, g.to - g.from)}px`,
                    zIndex: 75
                  }}
                  className="absolute w-0 border-l border-dashed border-cyan-400 pointer-events-none shadow-[0_0_8px_rgba(34,211,238,0.8)]"
                />
              ) : (
                <div
                  key={`hg-${idx}`}
                  style={{
                    left: `${g.from}px`,
                    top: `${g.pos}px`,
                    width: `${Math.max(20, g.to - g.from)}px`,
                    zIndex: 75
                  }}
                  className="absolute h-0 border-t border-dashed border-cyan-400 pointer-events-none shadow-[0_0_8px_rgba(34,211,238,0.8)]"
                />
              )
            )}

          {/* Layer 4: Marquee Multi-Selection Rectangle */}
          {isAdmin &&
            selectionBox &&
            (() => {
              const left = Math.min(selectionBox.startX, selectionBox.currentX);
              const top = Math.min(selectionBox.startY, selectionBox.currentY);
              const width = Math.abs(selectionBox.currentX - selectionBox.startX);
              const height = Math.abs(selectionBox.currentY - selectionBox.startY);
              return (
                <div
                  style={{
                    left: `${left}px`,
                    top: `${top}px`,
                    width: `${width}px`,
                    height: `${height}px`,
                    zIndex: 80
                  }}
                  className="absolute border border-blue-400 bg-blue-500/15 pointer-events-none rounded-sm"
                />
              );
            })()}
        </div>
      </main>

      {/* Multi-Selection Alignment & Action Bar */}
      {isAdmin && totalSelectedCount > 1 && (
        <div className="fixed bottom-20 left-1/2 -translate-x-1/2 bg-neutral-900/95 backdrop-blur-md border border-blue-500/40 px-3.5 py-2 rounded-2xl shadow-2xl flex flex-wrap items-center justify-center gap-2 z-40">
          <span className="text-xs font-semibold text-blue-300 px-1.5">
            {totalSelectedCount} selected
          </span>

          <div className="h-4 w-px bg-neutral-700" />

          {/* Horizontal Alignment */}
          <div className="flex items-center gap-0.5 bg-neutral-800/80 rounded-lg p-0.5 border border-neutral-700/70">
            <button
              type="button"
              onClick={() => onAlignSelected('left')}
              title="Align Left Edges"
              className="p-1.5 text-neutral-300 hover:text-white hover:bg-neutral-700 rounded-md transition-colors"
            >
              <svg viewBox="0 0 16 16" className="w-3.5 h-3.5" fill="currentColor">
                <rect x="2" y="2" width="1.5" height="12" rx="0.5" />
                <rect x="5" y="4" width="8" height="3" rx="1" />
                <rect x="5" y="9" width="5" height="3" rx="1" />
              </svg>
            </button>
            <button
              type="button"
              onClick={() => onAlignSelected('center')}
              title="Align Horizontal Centers"
              className="p-1.5 text-neutral-300 hover:text-white hover:bg-neutral-700 rounded-md transition-colors"
            >
              <svg viewBox="0 0 16 16" className="w-3.5 h-3.5" fill="currentColor">
                <rect x="7.25" y="2" width="1.5" height="12" rx="0.5" />
                <rect x="3" y="4" width="10" height="3" rx="1" />
                <rect x="4.5" y="9" width="7" height="3" rx="1" />
              </svg>
            </button>
            <button
              type="button"
              onClick={() => onAlignSelected('right')}
              title="Align Right Edges"
              className="p-1.5 text-neutral-300 hover:text-white hover:bg-neutral-700 rounded-md transition-colors"
            >
              <svg viewBox="0 0 16 16" className="w-3.5 h-3.5" fill="currentColor">
                <rect x="12.5" y="2" width="1.5" height="12" rx="0.5" />
                <rect x="3" y="4" width="8" height="3" rx="1" />
                <rect x="6" y="9" width="5" height="3" rx="1" />
              </svg>
            </button>
          </div>

          {/* Vertical Alignment */}
          <div className="flex items-center gap-0.5 bg-neutral-800/80 rounded-lg p-0.5 border border-neutral-700/70">
            <button
              type="button"
              onClick={() => onAlignSelected('top')}
              title="Align Top Edges"
              className="p-1.5 text-neutral-300 hover:text-white hover:bg-neutral-700 rounded-md transition-colors"
            >
              <svg viewBox="0 0 16 16" className="w-3.5 h-3.5" fill="currentColor">
                <rect x="2" y="2" width="12" height="1.5" rx="0.5" />
                <rect x="4" y="5" width="3" height="8" rx="1" />
                <rect x="9" y="5" width="3" height="5" rx="1" />
              </svg>
            </button>
            <button
              type="button"
              onClick={() => onAlignSelected('middle')}
              title="Align Vertical Centers"
              className="p-1.5 text-neutral-300 hover:text-white hover:bg-neutral-700 rounded-md transition-colors"
            >
              <svg viewBox="0 0 16 16" className="w-3.5 h-3.5" fill="currentColor">
                <rect x="2" y="7.25" width="12" height="1.5" rx="0.5" />
                <rect x="4" y="3" width="3" height="10" rx="1" />
                <rect x="9" y="4.5" width="3" height="7" rx="1" />
              </svg>
            </button>
            <button
              type="button"
              onClick={() => onAlignSelected('bottom')}
              title="Align Bottom Edges"
              className="p-1.5 text-neutral-300 hover:text-white hover:bg-neutral-700 rounded-md transition-colors"
            >
              <svg viewBox="0 0 16 16" className="w-3.5 h-3.5" fill="currentColor">
                <rect x="2" y="12.5" width="12" height="1.5" rx="0.5" />
                <rect x="4" y="3" width="3" height="8" rx="1" />
                <rect x="9" y="6" width="3" height="5" rx="1" />
              </svg>
            </button>
          </div>

          {/* Even Spacing Distribution (3+ items) */}
          {totalSelectedCount >= 3 && (
            <div className="flex items-center gap-0.5 bg-neutral-800/80 rounded-lg p-0.5 border border-neutral-700/70">
              <button
                type="button"
                onClick={() => onAlignSelected('distribute-h')}
                title="Distribute Horizontally (Equal Spacing)"
                className="p-1.5 text-cyan-300 hover:text-white hover:bg-neutral-700 rounded-md transition-colors"
              >
                <svg viewBox="0 0 16 16" className="w-3.5 h-3.5" fill="currentColor">
                  <rect x="2" y="2.5" width="1.4" height="11" rx="0.5" />
                  <rect x="12.6" y="2.5" width="1.4" height="11" rx="0.5" />
                  <rect x="6.5" y="4.5" width="3" height="7" rx="1" />
                </svg>
              </button>
              <button
                type="button"
                onClick={() => onAlignSelected('distribute-v')}
                title="Distribute Vertically (Equal Spacing)"
                className="p-1.5 text-cyan-300 hover:text-white hover:bg-neutral-700 rounded-md transition-colors"
              >
                <svg viewBox="0 0 16 16" className="w-3.5 h-3.5" fill="currentColor">
                  <rect x="2.5" y="2" width="11" height="1.4" rx="0.5" />
                  <rect x="2.5" y="12.6" width="11" height="1.4" rx="0.5" />
                  <rect x="4.5" y="6.5" width="7" height="3" rx="1" />
                </svg>
              </button>
            </div>
          )}

          <div className="h-4 w-px bg-neutral-700" />

          <button
            onClick={onDeleteSelectedGroup}
            className="flex items-center gap-1.5 px-2.5 py-1 bg-red-500/15 hover:bg-red-500/25 text-red-400 text-xs font-medium rounded-lg transition-colors"
          >
            <Trash2 className="w-3.5 h-3.5" /> Delete
          </button>
          <button
            onClick={onClearSelections}
            className="text-xs text-neutral-400 hover:text-white px-1.5"
          >
            Clear
          </button>
        </div>
      )}

      {panelNode && (
        <DevicePanel
          node={panelNode}
          nodes={nodes}
          isAdmin={isAdmin}
          onSelectNode={onSelectNodeById}
          onJumpToRemoteSite={onJumpToRemoteSite}
          onClose={closePanel}
          autoOpen={panelAuto}
          onToggleAuto={togglePanelAuto}
          onOpenWebSsh={onOpenWebSsh}
          onReadDevice={onReadDevice}
        />
      )}

      <PingBandwidthWidget
        isAdmin={isAdmin}
        activeNodes={nodes}
        activeLinks={links}
        pingStatuses={pingStatuses}
        pingSummary={pingSummary}
        pingConfig={pingConfig}
        pingRunning={pingRunning}
        onRunPingNow={onRunPingNow}
        onUpdatePingConfig={onUpdatePingConfig}
      />

      <FloatingCanvasControls
        isAdmin={isAdmin}
        mode={mode}
        onChangeMode={onChangeMode}
        snapToGrid={snapToGrid}
        onToggleSnapToGrid={onToggleSnapToGrid}
        onAutoLayout={onAutoLayout}
        canUndo={canUndo}
        canRedo={canRedo}
        onUndo={onUndo}
        onRedo={onRedo}
        zoomScale={zoomScale}
        onZoomIn={onZoomIn}
        onZoomOut={onZoomOut}
        onFitToScreen={onFitToScreen}
        onResetZoom={onResetZoom}
        layerVisibility={layerVisibility}
        onToggleLayer={onToggleLayer}
        onResetLayers={onResetLayers}
        boundsRef={canvasWrapperRef}
        leading={activeSite && (activeSite.netboxSiteId || activeSite.netboxSiteSlug || activeSite.kind === 'custom') ? (
          <SiteSyncStatus site={activeSite} isAdmin={isAdmin} syncing={netboxSyncing} onSyncNow={onSyncSite} />
        ) : null}
      />

      <CanvasContextMenu
        menu={contextMenu}
        nodes={nodes}
        isAdmin={isAdmin}
        onClose={() => setContextMenu(null)}
        onEditNode={onNodeDoubleClick}
        onDuplicateNode={onDuplicateNode}
        onOpenWebSsh={onOpenWebSsh}
        onReadDevice={onReadDevice}
        onRefreshDevice={onRefreshDevice}
        onShowDetails={(n) => setPanelForced(n.id)}
        onShowConnections={activeSite?.kind === 'custom' ? onShowConnections : undefined}
        onDeleteNode={onDeleteNode}
        onEditLink={onEditLink}
        onQuickUpdateLink={onQuickUpdateLink}
        onDeleteLink={onDeleteLink}
        onToast={showToast}
      />

      {/* 9.5.0: link traffic legend */}
      {layerVisibility.linkTraffic !== false && linkTraffic && (
        <TrafficLegend data={linkTraffic.data} loading={linkTraffic.loading} error={linkTraffic.error} isAdmin={isAdmin} onSaveThresholds={onSaveTrafficThresholds} />
      )}

      {/* 9.4.0: empty custom site */}
      {activeSite?.kind === 'custom' && nodes.length === 0 && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-20">
          <div className="pointer-events-auto max-w-sm text-center bg-neutral-900/90 backdrop-blur border border-violet-500/30 rounded-2xl px-6 py-5 shadow-2xl" data-testid="custom-empty">
            <div className="text-sm font-semibold text-white">Custom site</div>
            <p className="text-xs text-neutral-400 mt-1.5 leading-relaxed">
              Add devices from any NetBox site, then right-click a device &gt; <span className="text-sky-300">Connections…</span> to choose which links to draw. Nothing is written to NetBox.
            </p>
            {isAdmin && onAddFromNetbox && (
              <button type="button" onClick={onAddFromNetbox} className="mt-4 px-4 py-2 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-xs font-medium">
                Add devices from NetBox
              </button>
            )}
          </div>
        </div>
      )}

      {/* Floating Mode Status Pill */}
      <div className="absolute bottom-5 right-6 pointer-events-none text-right z-30">
        {!isAdmin ? (
          <div className="bg-amber-950/85 backdrop-blur text-amber-200 text-xs px-4 py-2 rounded-full border border-amber-600/40 shadow-lg flex items-center gap-2">
            <Eye className="w-3.5 h-3.5" />
            <span>Read-Only Mode • Drag to pan • Double-click device/link to inspect</span>
          </div>
        ) : mode === 'link' || mode === 'port-channel' ? (
          <div className="bg-blue-900/85 backdrop-blur text-blue-100 text-xs px-4 py-2 rounded-full border border-blue-700/50 shadow-lg animate-pulse">
            {connectingState
              ? `Click target device to complete ${
                  connectingState.linkType === 'port-channel' ? 'Port-Channel' : 'Link'
                }`
              : `Click source device to start ${
                  mode === 'port-channel' ? 'Port-Channel' : 'Link'
                }`}
          </div>
        ) : (
          <div className="bg-neutral-900/85 backdrop-blur text-neutral-400 text-xs px-4 py-2 rounded-full border border-neutral-800 shadow-lg">
            {snapToGrid ? 'Snap-to-Grid ON (Hold Alt to free-move) • ' : ''}Drag on canvas to multi-select • Double-click to edit
          </div>
        )}
      </div>
    </>
  );
}
