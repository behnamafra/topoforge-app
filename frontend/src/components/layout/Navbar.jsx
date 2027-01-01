import React, { useState, useRef, useEffect } from 'react';
import AlertsBell from './AlertsBell';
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
  Search,
  Users,
  Shield,
  Eye,
  LogOut,
  ChevronDown,
  Image as ImageIcon,
  FileCode2,
  FileJson,
  Globe2,
  Check,
  X,
  Info,
  History,
  Radar,
  ShieldCheck,
  BellRing,
  Map as MapIcon,
  PlusSquare
} from 'lucide-react';
import pkg from '../../../package.json';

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
  onAddFromNetbox,
  onOpenAlerts,
  zabbixData,
  onOpenZabbix,
  onCopyDeepLink,
  onOpenQuickSearch,
  onOpenMultiSiteOverview,
  onOpenGlobalMap,
  onExportPng,
  onExportSvg,
  onExportJson,
  onImportJsonFile,
  onOpenUsers,
  onOpenAuditLog,
  onOpenDiscovery,
  onOpenWebSshSettings,
  onLogout,
  onLogoutOthers
}) {
  const [siteMenuOpen, setSiteMenuOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);

  const fileInputRef = useRef(null);
  const siteMenuRef = useRef(null);
  const exportMenuRef = useRef(null);
  const userMenuRef = useRef(null);

  useEffect(() => {
    const handleOutsideClick = (e) => {
      if (siteMenuRef.current && !siteMenuRef.current.contains(e.target)) {
        setSiteMenuOpen(false);
      }
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target)) {
        setExportMenuOpen(false);
      }
      if (userMenuRef.current && !userMenuRef.current.contains(e.target)) {
        setUserMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, []);

  return (
    <header className="h-14 border-b border-neutral-800 bg-[#252526] flex items-center justify-between px-3.5 shrink-0 z-40 gap-3">
      {/* Left: Sidebar Toggle, Brand, Compact Site Switcher & Multi-Site Overview */}
      <div className="flex items-center gap-2.5 min-w-0">
        {isAdmin && (
          <button
            onClick={onToggleSidebar}
            className="p-1.5 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-lg transition-colors shrink-0"
            title={isSidebarOpen ? 'Collapse Sidebar' : 'Expand Sidebar'}
          >
            <PanelLeft className="w-5 h-5" />
          </button>
        )}

        <button
          type="button"
          onClick={() => setAboutOpen(true)}
          className="flex items-center gap-2 text-blue-400 hover:text-blue-300 font-semibold tracking-wide shrink-0 rounded-lg px-1.5 py-1 hover:bg-neutral-800/70 transition-colors"
          title="About TopoForge"
        >
          <Network className="w-5 h-5" />
          <span className="hidden sm:inline">TOPOFORGE</span>
        </button>

        <div className="h-5 w-px bg-neutral-700 shrink-0" />

        {/* Compact Site Switcher Dropdown */}
        <div className="relative" ref={siteMenuRef}>
          <button
            onClick={() => setSiteMenuOpen((prev) => !prev)}
            className="flex items-center gap-2 px-3 py-1.5 bg-[#1e1e1e] hover:bg-neutral-800 border border-neutral-800 hover:border-neutral-700 rounded-lg text-xs font-medium text-white transition-colors max-w-[220px]"
            title="Switch or manage sites"
          >
            <span className={`w-2 h-2 rounded-full shrink-0 ${activeSite?.kind === 'custom' ? 'bg-violet-400' : 'bg-blue-400'}`} />
            <span className="truncate">{activeSite?.name || 'Select Site'}</span>
            <ChevronDown className="w-3.5 h-3.5 text-neutral-400 shrink-0" />
          </button>

          {siteMenuOpen && (
            <div className="absolute left-0 mt-2 w-64 bg-[#252526] border border-neutral-700 rounded-xl shadow-2xl py-1.5 z-[120]">
              <div className="px-3.5 py-1.5 border-b border-neutral-800 flex items-center justify-between">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-neutral-400">
                  Topology Sites ({sites.length})
                </span>
              </div>

              <div className="max-h-60 overflow-y-auto py-1">
                {sites.map((site) => {
                  const isCurrent = site.id === activeSiteId;
                  return (
                    <div
                      key={site.id}
                      onClick={() => {
                        onSelectSite(site.id);
                        setSiteMenuOpen(false);
                      }}
                      className={`px-3 py-2 flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                        isCurrent
                          ? 'bg-blue-600/15 text-blue-300'
                          : 'text-neutral-300 hover:bg-neutral-800 hover:text-white'
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <Check
                          className={`w-3.5 h-3.5 shrink-0 ${
                            isCurrent ? 'text-blue-400 opacity-100' : 'opacity-0'
                          }`}
                        />
                        <div className="truncate">
                          <div className="text-xs font-medium truncate">{site.name}</div>
                          {site.netboxSiteSlug && (
                            <div className="text-[10px] text-cyan-400/80 font-mono truncate">
                              NetBox: {site.netboxSiteSlug}
                            </div>
                          )}
                          {site.kind === 'custom' && (
                            <div className="text-[10px] text-violet-300/90 truncate" title="Devices from any NetBox site; nothing is written to NetBox">
                              Custom · read-only NetBox
                            </div>
                          )}
                        </div>
                      </div>

                      {isAdmin && (
                        <div className="flex items-center gap-0.5 shrink-0">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSiteMenuOpen(false);
                              onEditSite(site);
                            }}
                            className="p-1 text-neutral-400 hover:text-blue-400 hover:bg-neutral-700/70 rounded"
                            title="Rename site"
                          >
                            <Pencil className="w-3 h-3" />
                          </button>
                          {sites.length > 1 && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setSiteMenuOpen(false);
                                onRequestDeleteSite(site);
                              }}
                              className="p-1 text-neutral-400 hover:text-red-400 hover:bg-neutral-700/70 rounded"
                              title="Delete site"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {isAdmin && (
                <div className="pt-1 mt-1 border-t border-neutral-800 px-2">
                  <button
                    type="button"
                    onClick={() => {
                      setSiteMenuOpen(false);
                      onOpenCreateSite();
                    }}
                    className="w-full px-2.5 py-1.5 rounded-lg text-xs font-medium text-blue-400 hover:text-white hover:bg-blue-600/25 flex items-center gap-2 transition-colors"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Create New Site</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Multi-Site Overview */}
        <button
          onClick={onOpenMultiSiteOverview}
          className="flex items-center gap-1.5 px-2.5 py-1.5 bg-[#1e1e1e] hover:bg-cyan-500/15 border border-neutral-800 hover:border-cyan-500/45 rounded-lg text-xs font-medium text-cyan-300 hover:text-white transition-colors shrink-0"
          title="Multi-Site Topology Overview (Global Inter-Site Map)"
        >
          <Globe2 className="w-3.5 h-3.5 text-cyan-400" />
          <span className="hidden md:inline">Overview</span>
        </button>

        {/* Network Map: all sites with all devices */}
        <button
          onClick={onOpenGlobalMap}
          className="flex items-center gap-1.5 px-2.5 py-1.5 bg-[#1e1e1e] hover:bg-cyan-500/15 border border-neutral-800 hover:border-cyan-500/45 rounded-lg text-xs font-medium text-cyan-300 hover:text-white transition-colors shrink-0"
          title="Network Map: every site with all of its devices and the links between sites"
        >
          <MapIcon className="w-3.5 h-3.5 text-cyan-400" />
          <span className="hidden md:inline">Network Map</span>
        </button>
      </div>

      {/* Right: Quick Search, NetBox & Share, Unified Export/Import & User Profile */}
      <div className="flex items-center gap-2 shrink-0">
        {/* Phase 6: Device Discovery alerts */}
        {isAdmin && onOpenAlerts && <AlertsBell onOpen={onOpenAlerts} />}

        {/* Quick Search (Ctrl+K) */}
        <button
          onClick={onOpenQuickSearch}
          className="flex items-center gap-2 px-2.5 py-1.5 bg-[#1e1e1e] hover:bg-neutral-800 border border-neutral-800 rounded-lg text-xs text-neutral-300 transition-colors"
          title="Quick Search across all sites (Ctrl+K)"
        >
          <Search className="w-3.5 h-3.5 text-blue-400" />
          <span className="hidden md:inline">Search</span>
          <kbd className="hidden lg:inline px-1.5 py-0.5 text-[10px] font-mono bg-neutral-800 text-neutral-400 rounded border border-neutral-700">
            Ctrl+K
          </kbd>
        </button>

        {/* NetBox & Direct Share Link */}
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

              {activeSite?.kind === 'custom' && onAddFromNetbox && (
                <button
                  onClick={onAddFromNetbox}
                  className="flex items-center gap-1 px-2 py-1 text-xs font-medium text-violet-200 hover:text-white hover:bg-violet-500/15 rounded-md transition-colors"
                  title="Add devices from any NetBox site to this custom site (NetBox is not changed)"
                  data-testid="custom-add-button"
                >
                  <PlusSquare className="w-3.5 h-3.5" />
                  <span className="hidden lg:inline">Add devices</span>
                </button>
              )}
              {(activeSite?.netboxSiteSlug || activeSite?.netboxSiteId || activeSite?.kind === 'custom') && (
                <button
                  onClick={onSyncNetbox}
                  disabled={netboxSyncing}
                  className="flex items-center gap-1 px-2 py-1 text-xs font-medium text-emerald-300 hover:text-white hover:bg-emerald-500/15 rounded-md transition-colors disabled:opacity-50"
                  title={activeSite?.kind === 'custom' ? 'Refresh names, IPs, status and cables from NetBox (read only; nothing is removed)' : 'Re-sync devices, statuses & cables from NetBox'}
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${netboxSyncing ? 'animate-spin' : ''}`} />
                  <span className="hidden xl:inline">Sync</span>
                </button>
              )}
            </>
          )}

          <button
            type="button"
            onClick={onOpenZabbix}
            className="flex items-center gap-1.5 px-2 py-1 text-xs font-medium text-neutral-200 hover:text-white hover:bg-neutral-800 rounded-md transition-colors"
            title="Zabbix Monitoring & Active Triggers"
          >
            <span
              className={`w-2 h-2 rounded-full ${
                !zabbixData?.configured
                  ? 'bg-neutral-500'
                  : (zabbixData?.summary?.disasterHighCount || 0) > 0
                  ? 'bg-red-500 animate-ping'
                  : (zabbixData?.summary?.totalProblems || 0) > 0
                  ? 'bg-amber-400 animate-pulse'
                  : 'bg-emerald-400'
              }`}
            />
            <BellRing
              className={`w-3.5 h-3.5 ${
                (zabbixData?.summary?.disasterHighCount || 0) > 0
                  ? 'text-red-400'
                  : (zabbixData?.summary?.totalProblems || 0) > 0
                  ? 'text-amber-400'
                  : 'text-red-400/80'
              }`}
            />
            <span className="hidden lg:inline">Zabbix</span>
            {(zabbixData?.summary?.totalProblems || 0) > 0 && (
              <span
                className={`px-1.5 py-0.2 rounded-full text-[10px] font-bold ${
                  (zabbixData?.summary?.disasterHighCount || 0) > 0
                    ? 'bg-red-500/25 text-red-300'
                    : 'bg-amber-500/25 text-amber-200'
                }`}
              >
                {zabbixData.summary.totalProblems}
              </span>
            )}
          </button>

          <button
            onClick={onCopyDeepLink}
            className="p-1.5 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-md transition-colors"
            title="Copy direct site URL"
          >
            <Share2 className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Unified Export / Import Dropdown */}
        <div className="relative" ref={exportMenuRef}>
          <button
            onClick={() => setExportMenuOpen((prev) => !prev)}
            className="flex items-center gap-1.5 px-2.5 py-1.5 bg-[#1e1e1e] hover:bg-neutral-800 border border-neutral-800 rounded-lg text-xs font-medium text-neutral-300 hover:text-white transition-colors"
            title="Export PNG/SVG/JSON or Import JSON"
          >
            <Download className="w-3.5 h-3.5 text-emerald-400" />
            <span className="hidden sm:inline">Export</span>
            <ChevronDown className="w-3 h-3 text-neutral-500" />
          </button>

          {exportMenuOpen && (
            <div className="absolute right-0 mt-2 w-52 bg-[#252526] border border-neutral-700 rounded-xl shadow-2xl py-1.5 z-[120]">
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

              {isAdmin && (
                <>
                  <div className="my-1 border-t border-neutral-800" />
                  <button
                    onClick={() => {
                      setExportMenuOpen(false);
                      fileInputRef.current?.click();
                    }}
                    className="w-full px-3.5 py-2 text-left text-xs text-blue-300 hover:bg-neutral-800 flex items-center gap-2.5"
                  >
                    <Upload className="w-4 h-4 text-blue-400" />
                    <span>Import JSON Site...</span>
                  </button>
                </>
              )}
            </div>
          )}

          {isAdmin && (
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
          )}
        </div>

        {/* Compact User Profile & Account Menu */}
        <div className="relative" ref={userMenuRef}>
          <button
            onClick={() => setUserMenuOpen((prev) => !prev)}
            className="flex items-center gap-1.5 px-2.5 py-1.5 bg-[#1e1e1e] hover:bg-neutral-800 border border-neutral-800 rounded-lg text-xs font-medium text-neutral-200 transition-colors"
            title="Account & User Management"
          >
            {isAdmin ? (
              <Shield className="w-3.5 h-3.5 text-blue-400" />
            ) : (
              <Eye className="w-3.5 h-3.5 text-amber-400" />
            )}
            <span className="hidden sm:inline max-w-[96px] truncate">{currentUser.username}</span>
            <ChevronDown className="w-3 h-3 text-neutral-500" />
          </button>

          {userMenuOpen && (
            <div className="absolute right-0 mt-2 w-52 bg-[#252526] border border-neutral-700 rounded-xl shadow-2xl py-1.5 z-[120]">
              <div className="px-3.5 py-2 border-b border-neutral-800 flex items-center justify-between">
                <div className="truncate">
                  <div className="text-xs font-semibold text-white truncate">
                    {currentUser.username}
                  </div>
                  <div className="text-[10px] text-neutral-400">Signed in</div>
                </div>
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
                  onClick={() => {
                    setUserMenuOpen(false);
                    onOpenUsers();
                  }}
                  className="w-full px-3.5 py-2 text-left text-xs text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5 mt-1"
                >
                  <Users className="w-4 h-4 text-blue-400" />
                  <span>Manage Users & Roles</span>
                </button>
              )}

              {isAdmin && (
                <button
                  onClick={() => {
                    setUserMenuOpen(false);
                    onOpenAuditLog?.();
                  }}
                  className="w-full px-3.5 py-2 text-left text-xs text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5"
                >
                  <History className="w-4 h-4 text-emerald-400" />
                  <span>Audit Log & History</span>
                </button>
              )}

              {isAdmin && (
                <button
                  onClick={() => {
                    setUserMenuOpen(false);
                    onOpenDiscovery?.();
                  }}
                  className="w-full px-3.5 py-2 text-left text-xs text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5"
                >
                  <Radar className="w-4 h-4 text-violet-400" />
                  <span>Device Discovery</span>
                </button>
              )}

              {isAdmin && (
                <button
                  onClick={() => {
                    setUserMenuOpen(false);
                    onOpenWebSshSettings?.();
                  }}
                  className="w-full px-3.5 py-2 text-left text-xs text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5"
                >
                  <ShieldCheck className="w-4 h-4 text-emerald-400" />
                  <span>Web-SSH Security</span>
                </button>
              )}

              {onLogoutOthers && (
                <button
                  onClick={() => {
                    setUserMenuOpen(false);
                    onLogoutOthers();
                  }}
                  className="w-full px-3.5 py-2 text-left text-xs text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5"
                  title="End your sessions on other browsers and devices; this one stays signed in"
                  data-testid="logout-others"
                >
                  <LogOut className="w-4 h-4 text-neutral-400" />
                  <span>Sign Out Other Devices</span>
                </button>
              )}

              <button
                onClick={() => {
                  setUserMenuOpen(false);
                  onLogout();
                }}
                className="w-full px-3.5 py-2 text-left text-xs text-red-400 hover:bg-neutral-800 flex items-center gap-2.5"
              >
                <LogOut className="w-4 h-4" />
                <span>Sign Out</span>
              </button>

              <div className="mt-1.5 pt-1.5 px-3.5 border-t border-neutral-800 flex items-center justify-between text-[10px] text-neutral-500">
                <button
                  type="button"
                  onClick={() => {
                    setUserMenuOpen(false);
                    setAboutOpen(true);
                  }}
                  className="hover:text-neutral-300 flex items-center gap-1 transition-colors"
                >
                  <Info className="w-3 h-3" />
                  <span>About</span>
                </button>
                <span className="px-1.5 py-0.5 rounded bg-[#18181b] border border-neutral-800 font-mono text-[10px] text-neutral-400">
                  v{pkg.version}
                </span>
              </div>
            </div>
          )}
        </div>
      </div>
      {aboutOpen && (
        <div
          className="fixed inset-0 z-[150] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setAboutOpen(false);
          }}
        >
          <div className="w-full max-w-md bg-[#232326] border border-neutral-700/90 rounded-2xl shadow-2xl overflow-hidden text-neutral-200">
            <div className="px-5 py-4 bg-[#1c1c1f] border-b border-neutral-800 flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl bg-blue-600/15 border border-blue-500/30 flex items-center justify-center">
                  <Network className="w-4 h-4 text-blue-400" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="text-sm font-bold tracking-wider text-white">TOPOFORGE</h3>
                    <span className="px-1.5 py-0.5 rounded bg-[#252529] border border-neutral-700 font-mono text-[10px] text-blue-300">
                      v{pkg.version}
                    </span>
                  </div>
                  <p className="text-[11px] text-neutral-400">Network Topology & Live Operations Platform</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setAboutOpen(false)}
                className="p-1.5 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-lg transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs">
              <p className="text-neutral-300 leading-relaxed">
                Full-stack interactive network diagramming, automated graph layout, NetBox synchronization, and multi-tab Web-SSH operations suite.
              </p>

              <div className="p-3.5 rounded-xl bg-[#18181b] border border-neutral-800">
                <div className="text-[10px] uppercase tracking-wider text-neutral-500 font-semibold">
                  Engineered & Maintained By
                </div>
                <div className="text-sm font-semibold text-white mt-0.5">
                  MABNA(BEN)
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </header>
  );
}
