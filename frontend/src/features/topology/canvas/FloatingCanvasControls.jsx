import React, { useState, useRef, useEffect } from 'react';
import {
  ZoomIn,
  ZoomOut,
  Scan,
  MousePointer2,
  Hand,
  Link as LinkIcon,
  Undo2,
  Redo2,
  Layers,
  Check,
  ChevronUp,
  ChevronDown,
  GitFork,
  Workflow,
  CircleDot,
  Share2
} from 'lucide-react';
import { PortChannelToolIcon } from '../../../components/icons/DeviceIcons';

// 9.0.1: room left of the tool dock for the site's last update; below the dock when there is not enough
function useLeadingSpace(dockRef, boundsRef, active) {
  const [lead, setLead] = useState({ inline: true, compact: false, max: 0 });
  useEffect(() => {
    if (!active) return undefined;
    const measure = () => {
      const dock = dockRef.current?.getBoundingClientRect();
      const box = boundsRef?.current?.getBoundingClientRect();
      if (!dock || !box) return;
      const space = Math.floor(dock.left - box.left - 24);
      const next = space >= 330 ? { inline: true, compact: false, max: space }
        : space >= 210 ? { inline: true, compact: true, max: space }
        : { inline: false, compact: false, max: Math.max(220, Math.floor(box.right - dock.left - 16)) };
      setLead((cur) => (cur.inline === next.inline && cur.compact === next.compact && cur.max === next.max ? cur : next));
    };
    measure();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    if (ro && boundsRef?.current) ro.observe(boundsRef.current);
    if (ro && dockRef.current) ro.observe(dockRef.current);
    window.addEventListener('resize', measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [dockRef, boundsRef, active]);
  return lead;
}

export default function FloatingCanvasControls({
  isAdmin,
  mode,
  onChangeMode,
  snapToGrid,
  onToggleSnapToGrid,
  onAutoLayout,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  zoomScale,
  onZoomIn,
  onZoomOut,
  onFitToScreen,
  onResetZoom,
  layerVisibility = {
    portLabels: true,
    linkBadges: true,
    zones: true,
    annotations: true,
    netboxBadges: true,
    pingStatus: true,
    zabbixAlerts: true
  },
  onToggleLayer,
  onResetLayers,
  leading = null,
  boundsRef = null
}) {
  const [layersMenuOpen, setLayersMenuOpen] = useState(false);
  const dockRef = useRef(null);
  const lead = useLeadingSpace(dockRef, boundsRef, Boolean(leading && isAdmin));
  const [layoutMenuOpen, setLayoutMenuOpen] = useState(false);
  const layersMenuRef = useRef(null);
  const layoutMenuRef = useRef(null);

  useEffect(() => {
    const handleOutsideClick = (e) => {
      if (layersMenuRef.current && !layersMenuRef.current.contains(e.target)) {
        setLayersMenuOpen(false);
      }
      if (layoutMenuRef.current && !layoutMenuRef.current.contains(e.target)) {
        setLayoutMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, []);

  const layerItems = [
    { key: 'portLabels', label: 'Port Labels' },
    { key: 'linkBadges', label: 'Link Labels & Capacity' },
    { key: 'zones', label: 'Zone Boxes' },
    { key: 'annotations', label: 'Text Annotations' },
    { key: 'netboxBadges', label: 'NetBox Status & Links' },
    { key: 'pingStatus', label: 'Live Ping & Latency' },
    { key: 'zabbixAlerts', label: 'Zabbix Alerts' },
    { key: 'linkTraffic', label: 'Link Traffic (Zabbix)' }
  ];
  const activeCount = layerItems.filter((item) => layerVisibility[item.key]).length;
  const hasHiddenLayers = activeCount < layerItems.length;

  return (
    <>
      {/* Top-Center Floating Design Tool Dock (Admin Only); 9.0.1: the site's last update sits in the same row */}
      {(isAdmin || leading) && (
      <div
        onPointerDown={(e) => e.stopPropagation()}
        className="absolute top-4 left-1/2 -translate-x-1/2 z-30"
      >
      <div ref={dockRef} className="relative">
      {leading && (
        <div
          className={!isAdmin ? '' : lead.inline ? 'absolute right-full top-0 mr-2' : 'absolute top-full left-0 mt-2'}
          style={isAdmin && lead.max ? { maxWidth: `${lead.max}px`, width: 'max-content' } : undefined}
        >
          {isAdmin && React.isValidElement(leading) ? React.cloneElement(leading, { compact: lead.compact, showHow: !lead.inline || lead.max >= 440 }) : leading}
        </div>
      )}
      {isAdmin && (
        <div
          className="flex items-center bg-[#252526]/95 backdrop-blur-md border border-neutral-700/80 rounded-2xl p-1 shadow-2xl gap-1"
        >
          <button
            type="button"
            onClick={() => onChangeMode('select')}
            className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-medium transition-colors ${
              mode === 'select'
                ? 'bg-blue-600/25 text-blue-300 border border-blue-500/40'
                : 'text-neutral-400 hover:text-white hover:bg-neutral-800'
            }`}
            title="Select & Multi-Select Box"
          >
            <MousePointer2 className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Select</span>
          </button>

          <button
            type="button"
            onClick={() => onChangeMode('pan')}
            className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-medium transition-colors ${
              mode === 'pan'
                ? 'bg-blue-600/25 text-blue-300 border border-blue-500/40'
                : 'text-neutral-400 hover:text-white hover:bg-neutral-800'
            }`}
            title="Pan Canvas (Or hold Space + Drag)"
          >
            <Hand className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Pan</span>
          </button>

          <div className="h-5 w-px bg-neutral-700/80 mx-0.5" />

          <button
            type="button"
            onClick={() => onChangeMode('link')}
            className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-medium transition-colors ${
              mode === 'link'
                ? 'bg-blue-600/25 text-blue-300 border border-blue-500/40'
                : 'text-neutral-400 hover:text-white hover:bg-neutral-800'
            }`}
            title="Draw Standard Link"
          >
            <LinkIcon className="w-3.5 h-3.5" />
            <span className="hidden md:inline">Link</span>
          </button>

          <button
            type="button"
            onClick={() => onChangeMode('port-channel')}
            className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-medium transition-colors ${
              mode === 'port-channel'
                ? 'bg-teal-600/25 text-teal-300 border border-teal-500/40'
                : 'text-neutral-400 hover:text-white hover:bg-neutral-800'
            }`}
            title="Draw Port-Channel (LAG)"
          >
            <PortChannelToolIcon />
            <span className="hidden md:inline">LAG</span>
          </button>

          <div className="h-5 w-px bg-neutral-700/80 mx-0.5" />

          <button
            type="button"
            onClick={onToggleSnapToGrid}
            className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-medium transition-colors ${
              snapToGrid
                ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
                : 'text-neutral-400 hover:text-white hover:bg-neutral-800'
            }`}
            title="Snap to Grid (24px) — Hold Alt while dragging to bypass"
          >
            <svg
              viewBox="0 0 16 16"
              className="w-3.5 h-3.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
            >
              <path d="M2 5.5h12M2 10.5h12M5.5 2v12M10.5 2v12" />
            </svg>
            <span className="hidden sm:inline">Grid</span>
          </button>

          {/* Auto-Layout Dropdown */}
          <div className="relative" ref={layoutMenuRef}>
            <button
              type="button"
              onClick={() => setLayoutMenuOpen((prev) => !prev)}
              className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-medium transition-colors ${
                layoutMenuOpen
                  ? 'bg-purple-500/20 text-purple-300 border border-purple-500/40'
                  : 'text-neutral-300 hover:text-white hover:bg-neutral-800'
              }`}
              title="Auto-arrange topology layout"
            >
              <Workflow className="w-3.5 h-3.5 text-purple-400" />
              <span className="hidden lg:inline">Layout</span>
              <ChevronDown className="w-3 h-3 text-neutral-500" />
            </button>

            {layoutMenuOpen && (
              <div className="absolute top-full left-0 mt-2 w-64 bg-[#252526] border border-neutral-700 rounded-xl shadow-2xl py-1.5 z-[120]">
                <div className="px-3.5 py-1 border-b border-neutral-800">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-neutral-400">
                    Auto-Layout Algorithms
                  </span>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setLayoutMenuOpen(false);
                    onAutoLayout?.('hierarchical');
                  }}
                  className="w-full px-3.5 py-2.5 text-left hover:bg-neutral-800 flex items-start gap-2.5 transition-colors"
                >
                  <GitFork className="w-4 h-4 text-purple-400 mt-0.5 shrink-0" />
                  <div>
                    <div className="text-xs font-medium text-neutral-100">
                      Hierarchical (Spine-Leaf)
                    </div>
                    <div className="text-[11px] text-neutral-400 leading-snug mt-0.5">
                      Top-down tiers: WAN → Router/FW → L3 → L2 → FEX → Servers
                    </div>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setLayoutMenuOpen(false);
                    onAutoLayout?.('ring');
                  }}
                  className="w-full px-3.5 py-2.5 text-left hover:bg-neutral-800 flex items-start gap-2.5 transition-colors border-t border-neutral-800/70"
                >
                  <CircleDot className="w-4 h-4 text-cyan-400 mt-0.5 shrink-0" />
                  <div>
                    <div className="text-xs font-medium text-neutral-100">
                      Ring / WAN Topology
                    </div>
                    <div className="text-[11px] text-neutral-400 leading-snug mt-0.5">
                      Elliptical ring placing connected WAN peers adjacent
                    </div>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setLayoutMenuOpen(false);
                    onAutoLayout?.('force');
                  }}
                  className="w-full px-3.5 py-2.5 text-left hover:bg-neutral-800 flex items-start gap-2.5 transition-colors border-t border-neutral-800/70"
                >
                  <Share2 className="w-4 h-4 text-emerald-400 mt-0.5 shrink-0" />
                  <div>
                    <div className="text-xs font-medium text-neutral-100">
                      Force-Directed (Mesh)
                    </div>
                    <div className="text-[11px] text-neutral-400 leading-snug mt-0.5">
                      Spring physics layout for complex mesh & NetBox imports
                    </div>
                  </div>
                </button>
              </div>
            )}
          </div>

          <div className="h-5 w-px bg-neutral-700/80 mx-0.5" />

          <button
            type="button"
            onClick={onUndo}
            disabled={!canUndo}
            className="p-1.5 rounded-xl text-neutral-300 hover:text-white hover:bg-neutral-800 disabled:opacity-30 disabled:pointer-events-none transition-colors"
            title="Undo (Ctrl+Z)"
          >
            <Undo2 className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={onRedo}
            disabled={!canRedo}
            className="p-1.5 rounded-xl text-neutral-300 hover:text-white hover:bg-neutral-800 disabled:opacity-30 disabled:pointer-events-none transition-colors"
            title="Redo (Ctrl+Y / Ctrl+Shift+Z)"
          >
            <Redo2 className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
      </div>
      </div>
      )}

      {/* Bottom-Center Floating Viewport (Zoom) & Layer Visibility Dock */}
      <div
        onPointerDown={(e) => e.stopPropagation()}
        className="absolute bottom-5 left-1/2 -translate-x-1/2 z-30 flex items-center bg-neutral-900/90 backdrop-blur-md border border-neutral-800 rounded-full p-1 shadow-xl gap-1"
      >
        <button
          type="button"
          onClick={onZoomOut}
          className="p-1.5 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-full transition-colors"
          title="Zoom Out"
        >
          <ZoomOut className="w-3.5 h-3.5" />
        </button>

        <button
          type="button"
          onClick={onResetZoom}
          className="text-[11px] font-medium px-1.5 py-0.5 text-neutral-300 hover:text-white rounded transition-colors min-w-[42px] text-center"
          title="Reset Zoom to 100%"
        >
          {Math.round(zoomScale * 100)}%
        </button>

        <button
          type="button"
          onClick={onZoomIn}
          className="p-1.5 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-full transition-colors"
          title="Zoom In"
        >
          <ZoomIn className="w-3.5 h-3.5" />
        </button>

        <button
          type="button"
          onClick={onFitToScreen}
          className="p-1.5 text-blue-400 hover:text-blue-300 hover:bg-blue-500/15 rounded-full transition-colors"
          title="Fit Topology to Screen"
        >
          <Scan className="w-3.5 h-3.5" />
        </button>

        <div className="h-4 w-px bg-neutral-800 mx-0.5" />

        {/* Layers Pop-Up Menu */}
        <div className="relative" ref={layersMenuRef}>
          <button
            type="button"
            onClick={() => setLayersMenuOpen((prev) => !prev)}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium transition-colors ${
              hasHiddenLayers
                ? 'bg-amber-500/20 text-amber-200 border border-amber-500/40'
                : 'text-neutral-300 hover:text-white hover:bg-neutral-800'
            }`}
            title="Toggle visibility of canvas layers & labels"
          >
            <Layers className={`w-3.5 h-3.5 ${hasHiddenLayers ? 'text-amber-400' : 'text-blue-400'}`} />
            <span>Layers</span>
            {hasHiddenLayers && (
              <span className="px-1.5 rounded-full bg-amber-500/25 text-amber-200 text-[10px] font-semibold">
                {activeCount}/{layerItems.length}
              </span>
            )}
            <ChevronUp className="w-3 h-3 text-neutral-500" />
          </button>

          {layersMenuOpen && (
            <div className="absolute bottom-full right-0 mb-2 w-56 bg-[#252526] border border-neutral-700 rounded-xl shadow-2xl py-2 z-[120]">
              <div className="px-3.5 pb-1.5 mb-1 border-b border-neutral-800 flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-neutral-400">
                  Canvas Layers
                </span>
                {hasHiddenLayers && (
                  <button
                    type="button"
                    onClick={onResetLayers}
                    className="text-[11px] text-blue-400 hover:text-blue-300 font-medium"
                  >
                    Show All
                  </button>
                )}
              </div>

              {layerItems.map((item) => {
                const enabled = Boolean(layerVisibility[item.key]);
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => onToggleLayer(item.key)}
                    className="w-full px-3.5 py-2 text-left text-xs text-neutral-200 hover:bg-neutral-800 flex items-center justify-between gap-2 transition-colors"
                  >
                    <span className={enabled ? 'text-neutral-100' : 'text-neutral-500'}>
                      {item.label}
                    </span>
                    <span
                      className={`w-4 h-4 rounded flex items-center justify-center border transition-colors ${
                        enabled
                          ? 'bg-blue-600 border-blue-500 text-white'
                          : 'bg-neutral-900 border-neutral-700 text-transparent'
                      }`}
                    >
                      <Check className="w-3 h-3" />
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
