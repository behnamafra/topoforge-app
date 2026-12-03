import React from 'react';
import { Trash2, Eye } from 'lucide-react';
import ZonesLayer from './ZonesLayer';
import LinksLayer from './LinksLayer';
import NodesLayer from './NodesLayer';
import AnnotationsLayer from './AnnotationsLayer';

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
  onDeleteSelectedGroup,
  onClearSelections
}) {
  const totalSelectedCount = selectedNodeIds.length + selectedZoneIds.length + selectedAnnotationIds.length;

  return (
    <>
      <main
        className="flex-1 relative bg-[#1e1e1e] overflow-hidden"
        ref={canvasWrapperRef}
        onDragOver={onDragOver}
        onDrop={onDrop}
        onPointerDown={onPointerDown}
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

          {/* Layer 1.5: Free-form Text Annotations */}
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
            onSelectLink={onSelectLink}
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
            onNodePointerDown={onNodePointerDown}
            onNodePointerUp={onNodePointerUp}
            onNodeDoubleClick={onNodeDoubleClick}
            onJumpToRemoteSite={onJumpToRemoteSite}
            onDeleteNode={onDeleteNode}
          />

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

      {/* Multi-Selection Action Bar */}
      {isAdmin && totalSelectedCount > 1 && (
        <div className="fixed bottom-16 left-1/2 -translate-x-1/2 bg-neutral-900/95 backdrop-blur border border-blue-500/40 px-4 py-2 rounded-full shadow-2xl flex items-center gap-4 z-40">
          <span className="text-xs font-medium text-blue-300">
            {totalSelectedCount} items selected (Drag any to move together)
          </span>
          <button
            onClick={onDeleteSelectedGroup}
            className="flex items-center gap-1.5 px-3 py-1 bg-red-500/15 hover:bg-red-500/25 text-red-400 text-xs font-medium rounded-full transition-colors"
          >
            <Trash2 className="w-3.5 h-3.5" /> Delete All
          </button>
          <button onClick={onClearSelections} className="text-xs text-neutral-400 hover:text-white">
            Clear
          </button>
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
            Drag on canvas to multi-select • Double-click node/link/zone to edit • Ctrl+K to search
          </div>
        )}
      </div>
    </>
  );
}
