import React, { useState, useRef, useEffect } from 'react';
import {
  Network,
  PanelLeft,
  Plus,
  Pencil,
  Trash2,
  Server as NetboxIcon,
  RefreshCw,
  Share2,
  Download,
  Upload,
  ZoomIn,
  ZoomOut,
  Maximize,
  Scan,
  Search,
  MousePointer2,
  Hand,
  Link as LinkIcon,
  Users,
  Shield,
  Eye,
  LogOut,
  ChevronDown,
  Image as ImageIcon,
  FileCode2,
  FileJson,
  Undo2,
  Redo2,
  Layers,
  Check,
  Globe2
} from 'lucide-react';
import { PortChannelToolIcon } from '../icons/DeviceIcons';

export default function Navbar({
  currentUser,
  isAdmin,
  isSidebarOpen,
  onToggleSidebar,
  sites,
  activeSiteId,
  activeSite,
  onSelectSite,
  onOpenCreateSite,
  onEditSite,
  onRequestDeleteSite,
  netboxConfig,
  netboxSyncing,
  onOpenNetbox,
  onSyncNetbox,
  onCopyDeepLink,
  onOpenQuickSearch,
  onOpenMultiSiteOverview,
  onExportPng,
  onExportSvg,
  onExportJson,
  onImportJsonFile,
  zoomScale,
  onZoomIn,
  onZoomOut,
  onFitToScreen,
  onResetZoom,
  mode,
  onChangeMode,
  snapToGrid,
  onToggleSnapToGrid,
  canUndo = false,
  canRedo = false,
  onUndo,
  onRedo,
  layerVisibility = { portLabels: true, linkBadges: true, zones: true, annotations: true, netboxBadges: true },
  onToggleLayer,
  onResetLayers,
  onOpenUsers,
  onLogout
}) {
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const fileInputRef = useRef(null);
  const [layersMenuOpen, setLayersMenuOpen] = useState(false);
  const exportMenuRef = useRef(null);
  const layersMenuRef = useRef(null);

  useEffect(() => {
    const handleOutsideClick = (e) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target)) {
        setExportMenuOpen(false);
      }
      if (layersMenuRef.current && !layersMenuRef.current.contains(e.target)) {
        setLayersMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, []);

  return (
    <header className="h-14 border-b border-neutral-800 bg-[#252526] flex items-center justify-between px-3 shrink-0 z-30 gap-2.5 overflow-x-auto">
      {/* Left: Sidebar Toggle, Brand & Site Tabs */}
      <div className="flex items-center gap-2.5 shrink-0">
        {isAdmin && (
          <button
            onClick={onToggleSidebar}
            className="p-1.5 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-lg transition-colors"
            title={isSidebarOpen ? 'Collapse Sidebar' : 'Expand Sidebar'}
          >
            <PanelLeft className="w-5 h-5" />
          </button>
        )}

        <div className="flex items-center gap-2 text-blue-400 font-semibold tracking-wide">
          <Network className="w-5 h-5" />
          <span>TOPOFORGE</span>
        </div>

        <div className="h-5 w-px bg-neutral-700" />

        {/* Sites Selector */}
        <div className="flex items-center gap-1.5">
          <span className="text-xs text-neutral-500 font-medium uppercase tracking-wider hidden sm:inline">
            Site:
          </span>
          <div className="flex items-center bg-[#1e1e1e] rounded-lg p-1 border border-neutral-800 gap-0.5">
            {sites.map((site) => (
              <div key={site.id} className="flex items-center">
                <button
                  onClick={() => onSelectSite(site.id)}
                  className={`px-2.5 py-1 text-xs rounded-md transition-colors whitespace-nowrap ${
                    activeSiteId === site.id
                      ? 'bg-blue-600/20 text-blue-400 font-medium'
                      : 'hover:bg-neutral-800 text-neutral-400'
                  }`}
                >
                  {site.name}
                </button>

                {isAdmin && (
                  <button
                    onClick={() => onEditSite(site)}
                    className="p-1 text-neutral-500 hover:text-blue-400 rounded"
                    title="Rename site"
                  >
                    <Pencil className="w-3 h-3" />
                  </button>
                )}
              </div>
            ))}
            {isAdmin && (
              <button
                onClick={onOpenCreateSite}
                className="px-1.5 py-1 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-md ml-0.5"
                title="Add new site"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <button
            onClick={onOpenMultiSiteOverview}
            className="flex items-center gap-1.5 px-2.5 py-1.5 bg-[#1e1e1e] hover:bg-cyan-500/15 border border-neutral-800 hover:border-cyan-500/45 rounded-lg text-xs font-medium text-cyan-300 hover:text-white transition-colors"
            title="Multi-Site Topology Overview (Global Inter-Site Map)"
          >
            <Globe2 className="w-3.5 h-3.5 text-cyan-400" />
            <span className="hidden md:inline">Overview</span>
          </button>
        </div>
      </div>

      {/* Right: Search, NetBox, Export/Import, Zoom, Tools & User */}
      <div className="flex items-center gap-2 shrink-0">
        {/* Quick Search (Ctrl+K) */}
        <button
          onClick={onOpenQuickSearch}
          className="flex items-center gap-1.5 px-2.5 py-1.5 bg-[#1e1e1e] hover:bg-neutral-800 border border-neutral-800 rounded-lg text-xs text-neutral-300 transition-colors"
          title="Quick Search across all sites (Ctrl+K)"
        >
          <Search className="w-3.5 h-3.5 text-blue-400" />
          <span className="hidden md:inline">Search</span>
          <kbd className="hidden lg:inline px-1.5 py-0.5 text-[10px] font-mono bg-neutral-800 text-neutral-400 rounded border border-neutral-700">
            Ctrl+K
          </kbd>
        </button>

        {/* NetBox & Share Link */}
        <div className="flex items-center bg-[#1e1e1e] rounded-lg p-1 border border-neutral-800 gap-1">
          {isAdmin && (
            <>
              <button
                onClick={() => onOpenNetbox('import')}
                className="flex items-center gap-1.5 px-2 py-1 text-xs font-medium text-cyan-300 hover:text-white hover:bg-cyan-500/15 rounded-md transition-colors"
                title="Connect & Import Topologies from NetBox"
              >
                <span
                  className={`w-2 h-2 rounded-full ${
                    netboxConfig.hasToken ? 'bg-emerald-400' : 'bg-amber-400'
                  }`}
                />
                <NetboxIcon className="w-3.5 h-3.5 text-cyan-400" />
                <span className="hidden lg:inline">NetBox</span>
              </button>

              {(activeSite?.netboxSiteSlug || activeSite?.netboxSiteId) && (
                <button
                  onClick={onSyncNetbox}
                  disabled={netboxSyncing}
                  className="flex items-center gap-1 px-2 py-1 text-xs font-medium text-emerald-300 hover:text-white hover:bg-emerald-500/15 rounded-md transition-colors disabled:opacity-50"
                  title="Re-sync devices, statuses & cables from NetBox"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${netboxSyncing ? 'animate-spin' : ''}`} />
                  <span className="hidden xl:inline">Sync</span>
                </button>
              )}
            </>
          )}

          <button
            onClick={onCopyDeepLink}
            className="p-1.5 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-md transition-colors"
            title="Copy direct site URL"
          >
            <Share2 className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Export Dropdown (PNG / SVG / JSON) + Import JSON */}
        <div className="flex items-center bg-[#1e1e1e] rounded-lg p-1 border border-neutral-800 gap-1">
          <div className="relative" ref={exportMenuRef}>
            <button
              onClick={() => setExportMenuOpen((prev) => !prev)}
              className="flex items-center gap-1 px-2 py-1 text-xs font-medium text-neutral-300 hover:text-white hover:bg-neutral-800 rounded-md transition-colors"
              title="Export topology as PNG, SVG, or JSON"
            >
              <Download className="w-3.5 h-3.5 text-emerald-400" />
              <span className="hidden xl:inline">Export</span>
              <ChevronDown className="w-3 h-3 text-neutral-500" />
            </button>

            {exportMenuOpen && (
              <div className="fixed mt-2 w-48 bg-[#252526] border border-neutral-700 rounded-xl shadow-2xl py-1.5 z-[120]">
                <button
                  onClick={() => {
                    setExportMenuOpen(false);
                    onExportPng();
                  }}
                  className="w-full px-3.5 py-2 text-left text-xs text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5"
                >
                  <ImageIcon className="w-4 h-4 text-sky-400" />
                  <span>Export PNG Image (2x)</span>
                </button>
                <button
                  onClick={() => {
                    setExportMenuOpen(false);
                    onExportSvg();
                  }}
                  className="w-full px-3.5 py-2 text-left text-xs text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5"
                >
                  <FileCode2 className="w-4 h-4 text-purple-400" />
                  <span>Export SVG Vector</span>
                </button>
                <div className="my-1 border-t border-neutral-800" />
                <button
                  onClick={() => {
                    setExportMenuOpen(false);
                    onExportJson();
                  }}
                  className="w-full px-3.5 py-2 text-left text-xs text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5"
                >
                  <FileJson className="w-4 h-4 text-emerald-400" />
                  <span>Export JSON Backup</span>
                </button>
              </div>
            )}
          </div>

          {isAdmin && (
            <>
              <button
                onClick={() => fileInputRef.current?.click()}
                className="flex items-center gap-1 px-2 py-1 text-xs font-medium text-neutral-300 hover:text-white hover:bg-neutral-800 rounded-md transition-colors"
                title="Import site topology from JSON"
              >
                <Upload className="w-3.5 h-3.5 text-blue-400" />
                <span className="hidden xl:inline">Import</span>
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) onImportJsonFile(file);
                  e.target.value = '';
                }}
                className="hidden"
              />
            </>
          )}
        </div>

        {/* View & Layer Visibility Toggles */}
        <div className="relative" ref={layersMenuRef}>
          {(() => {
            const layerItems = [
              { key: 'portLabels', label: 'Port Labels' },
              { key: 'linkBadges', label: 'Link Labels & Capacity' },
              { key: 'zones', label: 'Zone Boxes' },
              { key: 'annotations', label: 'Text Annotations' },
              { key: 'netboxBadges', label: 'NetBox Status & Links' }
            ];
            const activeCount = layerItems.filter((item) => layerVisibility[item.key]).length;
            const hasHiddenLayers = activeCount < layerItems.length;

            return (
              <>
                <button
                  onClick={() => setLayersMenuOpen((prev) => !prev)}
                  className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium transition-colors ${
                    hasHiddenLayers
                      ? 'bg-amber-500/15 border-amber-500/45 text-amber-200 hover:bg-amber-500/25'
                      : 'bg-[#1e1e1e] border-neutral-800 text-neutral-300 hover:text-white hover:bg-neutral-800'
                  }`}
                  title="Toggle visibility of canvas layers & labels"
                >
                  <Layers className={`w-3.5 h-3.5 ${hasHiddenLayers ? 'text-amber-400' : 'text-blue-400'}`} />
                  <span className="hidden xl:inline">Layers</span>
                  {hasHiddenLayers && (
                    <span className="px-1.5 py-0.2 rounded-full bg-amber-500/25 text-amber-200 text-[10px] font-semibold">
                      {activeCount}/{layerItems.length}
                    </span>
                  )}
                  <ChevronDown className="w-3 h-3 text-neutral-500" />
                </button>

                {layersMenuOpen && (
                  <div className="fixed mt-2 w-56 bg-[#252526] border border-neutral-700 rounded-xl shadow-2xl py-2 z-[120]">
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
              </>
            );
          })()}
        </div>

        {/* Zoom & Fit-to-Screen Controls */}
        <div className="flex items-center bg-[#1e1e1e] rounded-lg p-1 border border-neutral-800">
          <button onClick={onZoomOut} className="p-1 text-neutral-400 hover:text-white rounded-md" title="Zoom Out">
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <span className="text-[11px] font-medium w-9 text-center text-neutral-400">
            {Math.round(zoomScale * 100)}%
          </span>
          <button onClick={onZoomIn} className="p-1 text-neutral-400 hover:text-white rounded-md" title="Zoom In">
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={onFitToScreen}
            className="p-1 text-blue-400 hover:text-blue-300 hover:bg-blue-500/15 rounded-md ml-0.5 border-l border-neutral-700 pl-1.5"
            title="Fit Topology to Screen"
          >
            <Scan className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={onResetZoom}
            className="p-1 text-neutral-400 hover:text-white rounded-md"
            title="Reset Zoom (100%)"
          >
            <Maximize className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Interaction Modes (Admin Only) */}
        {isAdmin && (
          <div className="flex bg-[#1e1e1e] rounded-lg p-1 border border-neutral-800 gap-0.5">
            <button
              onClick={() => onChangeMode('select')}
              className={`p-1.5 rounded-md ${
                mode === 'select' ? 'bg-blue-600/20 text-blue-400' : 'text-neutral-400 hover:text-white'
              }`}
              title="Select & Drag-Select Box"
            >
              <MousePointer2 className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => onChangeMode('pan')}
              className={`p-1.5 rounded-md ${
                mode === 'pan' ? 'bg-blue-600/20 text-blue-400' : 'text-neutral-400 hover:text-white'
              }`}
              title="Pan Canvas (Or Space + Drag)"
            >
              <Hand className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => onChangeMode('link')}
              className={`p-1.5 rounded-md ${
                mode === 'link' ? 'bg-blue-600/20 text-blue-400' : 'text-neutral-400 hover:text-white'
              }`}
              title="Draw Standard Link"
            >
              <LinkIcon className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => onChangeMode('port-channel')}
              className={`p-1.5 rounded-md ${
                mode === 'port-channel' ? 'bg-teal-600/25 text-teal-300' : 'text-neutral-400 hover:text-white'
              }`}
              title="Draw Port-Channel (LAG)"
            >
              <PortChannelToolIcon />
            </button>
            <div className="w-px bg-neutral-800 my-0.5 mx-0.5" />
            <button
              onClick={onToggleSnapToGrid}
              className={`flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium transition-colors ${
                snapToGrid
                  ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
                  : 'text-neutral-400 hover:text-white'
              }`}
              title="Snap to Grid (24px) — Hold Alt while dragging to bypass temporarily"
            >
              <svg viewBox="0 0 16 16" className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M2 5.5h12M2 10.5h12M5.5 2v12M10.5 2v12" />
              </svg>
              <span className="hidden xl:inline">Grid</span>
            </button>
            <div className="w-px bg-neutral-800 my-0.5 mx-0.5" />
            <button
              onClick={onUndo}
              disabled={!canUndo}
              className="p-1.5 rounded-md text-neutral-300 hover:text-white hover:bg-neutral-800 disabled:opacity-30 disabled:pointer-events-none transition-colors"
              title="Undo (Ctrl+Z)"
            >
              <Undo2 className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={onRedo}
              disabled={!canRedo}
              className="p-1.5 rounded-md text-neutral-300 hover:text-white hover:bg-neutral-800 disabled:opacity-30 disabled:pointer-events-none transition-colors"
              title="Redo (Ctrl+Y / Ctrl+Shift+Z)"
            >
              <Redo2 className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Delete Active Site (Admin Only) */}
        {isAdmin && activeSite && sites.length > 1 && (
          <button
            onClick={() => onRequestDeleteSite(activeSite)}
            className="p-1.5 text-neutral-500 hover:text-red-400 hover:bg-red-400/10 rounded-md"
            title="Delete current site"
          >
            <Trash2 className="w-4 h-4" />
          </button>
        )}

        <div className="h-5 w-px bg-neutral-700" />

        {/* User Info, Users Manager & Logout */}
        <div className="flex items-center bg-[#1e1e1e] rounded-lg p-1 border border-neutral-800 gap-1">
          <div className="flex items-center gap-1.5 px-2 py-0.5">
            {isAdmin ? (
              <Shield className="w-3.5 h-3.5 text-blue-400" />
            ) : (
              <Eye className="w-3.5 h-3.5 text-amber-400" />
            )}
            <span className="text-xs font-medium text-neutral-200">{currentUser.username}</span>
            <span
              className={`text-[10px] px-1.5 py-0.5 rounded uppercase font-semibold ${
                isAdmin ? 'bg-blue-500/20 text-blue-300' : 'bg-amber-500/20 text-amber-300'
              }`}
            >
              {currentUser.role}
            </span>
          </div>

          {isAdmin && (
            <button
              onClick={onOpenUsers}
              className="flex items-center gap-1 px-2 py-1 text-xs font-medium text-neutral-300 hover:text-white hover:bg-neutral-800 rounded-md border-l border-neutral-800 pl-2"
              title="Manage Users & Access Roles"
            >
              <Users className="w-3.5 h-3.5 text-blue-400" />
              <span>Users</span>
            </button>
          )}

          <button
            onClick={onLogout}
            className="p-1.5 text-neutral-400 hover:text-red-400 hover:bg-neutral-800 rounded-md transition-colors"
            title="Sign Out"
          >
            <LogOut className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </header>
  );
}
