import React, { useEffect, useRef } from 'react';
import {
  Copy,
  Terminal,
  Globe,
  ExternalLink,
  CopyPlus,
  Pencil,
  Trash2,
  Eye,
  Radar,
  RefreshCw,
  PanelRight,
  Cable,
  FileCode2
} from 'lucide-react';
import { LINK_COLORS } from '../../../constants/topology';

const DASH_OPTIONS = [
  { value: 'solid', label: 'Solid' },
  { value: 'dashed', label: 'Dashed' },
  { value: 'dotted', label: 'Dotted' }
];

const GEOMETRY_OPTIONS = [
  { value: 'straight', label: 'Straight' },
  { value: 'curved', label: 'Curved' },
  { value: 'orthogonal', label: '90° Ortho' }
];

function copyTextFallback(text) {
  if (!text) return false;
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).catch(() => {});
    return true;
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand('copy');
    document.body.removeChild(textarea);
    return true;
  } catch (_) {
    return false;
  }
}

export default function CanvasContextMenu({
  menu,
  nodes,
  isAdmin,
  onClose,
  onEditNode,
  onDuplicateNode,
  onOpenWebSsh,
  onReadDevice,
  onRefreshDevice,
  onShowDetails,
  onShowConnections,
  onDeleteNode,
  onEditLink,
  onQuickUpdateLink,
  onDeleteLink,
  onToast
}) {
  const menuRef = useRef(null);

  useEffect(() => {
    if (!menu) return;
    const handleOutside = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) {
        onClose();
      }
    };
    const handleKey = (e) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('mousedown', handleOutside);
    window.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      window.removeEventListener('keydown', handleKey);
    };
  }, [menu, onClose]);

  if (!menu) return null;

  const menuWidth = menu.type === 'link' ? 256 : 232;
  const estimatedHeight = menu.type === 'link' ? (isAdmin ? 310 : 120) : isAdmin ? 440 : 255;
  const left = Math.min(menu.x, Math.max(12, window.innerWidth - menuWidth - 12));
  const top = Math.min(menu.y, Math.max(12, window.innerHeight - estimatedHeight - 12));

  const handleCopy = (value, label) => {
    if (copyTextFallback(value)) {
      onToast?.(`Copied ${label}: ${value}`);
    }
    onClose();
  };

  if (menu.type === 'node') {
    const node = menu.item;
    const isRemotePeer = node.type === 'remote_peer';
    const rawIp = (node.netboxIp || '').trim();
    const cleanHostIp = rawIp ? rawIp.split('/')[0].trim() : '';

    return (
      <div
        ref={menuRef}
        onPointerDown={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.preventDefault()}
        style={{ left: `${left}px`, top: `${top}px`, width: `${menuWidth}px` }}
        className="fixed z-[130] bg-[#252526]/98 backdrop-blur-md border border-neutral-700 rounded-xl shadow-2xl py-1.5 text-xs select-none"
      >
        {/* Header */}
        <div className="px-3.5 py-2 border-b border-neutral-800">
          <div className="font-semibold text-white truncate" title={node.name}>
            {node.name}
          </div>
          <div className="flex items-center justify-between gap-2 mt-0.5 text-[10px] text-neutral-400">
            <span className="uppercase tracking-wider">{node.type.replace('_', ' ')}</span>
            {cleanHostIp && <span className="font-mono text-cyan-300">{rawIp}</span>}
          </div>
        </div>

        {/* Copy Actions */}
        <div className="py-1">
          {/* 9.1.0: device panel */}
          {onShowDetails && !isRemotePeer && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onShowDetails(node);
              }}
              className="w-full px-3.5 py-1.5 text-left text-sky-200 hover:bg-sky-500/15 flex items-center gap-2.5 transition-colors"
              data-testid="menu-device-details"
            >
              <PanelRight className="w-3.5 h-3.5 text-sky-300" />
              <span>Device details</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => handleCopy(node.name, 'Device Name')}
            className="w-full px-3.5 py-1.5 text-left text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5 transition-colors"
          >
            <Copy className="w-3.5 h-3.5 text-neutral-400" />
            <span>Copy Device Name</span>
          </button>

          {cleanHostIp && (
            <button
              type="button"
              onClick={() => handleCopy(cleanHostIp, 'IP Address')}
              className="w-full px-3.5 py-1.5 text-left text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5 transition-colors"
            >
              <Copy className="w-3.5 h-3.5 text-cyan-400" />
              <span>Copy IP ({cleanHostIp})</span>
            </button>
          )}
        </div>

        {/* Direct Management / Console Links */}
        {(node.url || cleanHostIp || !isRemotePeer) && (
          <div className="py-1 border-t border-neutral-800">
            {!isRemotePeer && onOpenWebSsh && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenWebSsh(node);
                }}
                className="w-full px-3.5 py-1.5 text-left text-emerald-300 hover:bg-emerald-500/15 flex items-center gap-2.5 transition-colors font-medium"
              >
                <Terminal className="w-3.5 h-3.5 text-emerald-400" />
                <span>Web SSH (In-Browser)</span>
              </button>
            )}

            {node.url && (
              <button
                type="button"
                onClick={() => {
                  const targetUrl = node.url.startsWith('http') ? node.url : `https://${node.url}`;
                  window.open(targetUrl, '_blank', 'noopener,noreferrer');
                  onClose();
                }}
                className="w-full px-3.5 py-1.5 text-left text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5 transition-colors"
              >
                <ExternalLink className="w-3.5 h-3.5 text-blue-400" />
                <span>{node.netboxDeviceId ? 'Open in NetBox' : 'Open Management URL'}</span>
              </button>
            )}

            {cleanHostIp && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    window.open(`https://${cleanHostIp}`, '_blank', 'noopener,noreferrer');
                    onClose();
                  }}
                  className="w-full px-3.5 py-1.5 text-left text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5 transition-colors"
                >
                  <Globe className="w-3.5 h-3.5 text-sky-400" />
                  <span>Open Web GUI (HTTPS)</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    window.location.href = `ssh://${cleanHostIp}`;
                    onClose();
                  }}
                  className="w-full px-3.5 py-1.5 text-left text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5 transition-colors"
                >
                  <Terminal className="w-3.5 h-3.5 text-teal-400" />
                  <span>External SSH ({cleanHostIp})</span>
                </button>
              </>
            )}
          </div>
        )}

        {/* 9.4.0: custom site: pick connections of this device from NetBox */}
        {isAdmin && !isRemotePeer && node.netboxDeviceId && onShowConnections && (
          <div className="py-1 border-t border-neutral-800">
            <button
              type="button"
              onClick={() => {
                onClose();
                onShowConnections(node);
              }}
              className="w-full px-3.5 py-1.5 text-left text-sky-200 hover:bg-sky-500/15 flex items-center gap-2.5 transition-colors"
              title="Cabled interfaces of this device in NetBox; choose which links to draw"
              data-testid="menu-connections"
            >
              <Cable className="w-3.5 h-3.5 text-sky-300" />
              <span>Connections…</span>
            </button>
          </div>
        )}

        {/* 8.4.0: sync this device now (admins, devices linked to NetBox) */}
        {isAdmin && !isRemotePeer && node.netboxDeviceId && (onReadDevice || onRefreshDevice) && (
          <div className="py-1 border-t border-neutral-800" data-testid="node-sync-menu">
            {onReadDevice && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onReadDevice(node);
                }}
                className="w-full px-3.5 py-1.5 text-left text-violet-200 hover:bg-violet-500/15 flex items-center gap-2.5 transition-colors"
                title="The collector reads the device now; automatic changes go to NetBox, then the topology is updated"
              >
                <Radar className="w-3.5 h-3.5 text-violet-300" />
                <span>Read device now</span>
              </button>
            )}
            {onRefreshDevice && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onRefreshDevice(node);
                }}
                className="w-full px-3.5 py-1.5 text-left text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5 transition-colors"
                title="Read this device's data and cables from NetBox again (layout is kept)"
              >
                <RefreshCw className="w-3.5 h-3.5 text-emerald-400" />
                <span>Refresh from NetBox</span>
              </button>
            )}
          </div>
        )}

        {/* 9.7.0: configuration backup of this device (admins; needs a Device Discovery target with SSH/API) */}
        {isAdmin && !isRemotePeer && node.type !== 'cloud' && (
          <div className="py-1 border-t border-neutral-800" data-testid="node-config-menu">
            <button
              type="button"
              onClick={() => {
                onClose();
                window.dispatchEvent(new CustomEvent('topoforge:backup-config', { detail: { nodeId: node.id, name: node.name } }));
              }}
              className="w-full px-3.5 py-1.5 text-left text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5 transition-colors"
              title="The collector reads the device's configuration now; a new version is kept if it changed"
            >
              <FileCode2 className="w-3.5 h-3.5 text-violet-300" />
              <span>Back up config now</span>
            </button>
          </div>
        )}

        {/* Edit / Duplicate / Delete */}
        <div className="py-1 border-t border-neutral-800">
          <button
            type="button"
            onClick={() => {
              onClose();
              onEditNode?.(node);
            }}
            className="w-full px-3.5 py-1.5 text-left text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5 transition-colors"
          >
            {isAdmin ? (
              <>
                <Pencil className="w-3.5 h-3.5 text-amber-400" />
                <span>Edit Properties...</span>
              </>
            ) : (
              <>
                <Eye className="w-3.5 h-3.5 text-amber-400" />
                <span>Inspect Device...</span>
              </>
            )}
          </button>

          {isAdmin && !isRemotePeer && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onDuplicateNode?.(node);
              }}
              className="w-full px-3.5 py-1.5 text-left text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5 transition-colors"
            >
              <CopyPlus className="w-3.5 h-3.5 text-purple-400" />
              <span>Duplicate Device</span>
            </button>
          )}

          {isAdmin && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onDeleteNode?.(node.id);
              }}
              className="w-full px-3.5 py-1.5 text-left text-red-400 hover:bg-red-500/15 flex items-center gap-2.5 transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Delete Device</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  // Link Context Menu
  const link = menu.item;
  const srcNode = nodes.find((n) => n.id === link.sourceId);
  const dstNode = nodes.find((n) => n.id === link.targetId);
  const currentColor = link.color && LINK_COLORS[link.color] ? link.color : 'default';
  const currentDash = link.dashStyle || 'solid';
  const currentGeom = link.lineStyle || 'straight';

  return (
    <div
      ref={menuRef}
      onPointerDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      style={{ left: `${left}px`, top: `${top}px`, width: `${menuWidth}px` }}
      className="fixed z-[130] bg-[#252526]/98 backdrop-blur-md border border-neutral-700 rounded-xl shadow-2xl py-1.5 text-xs select-none"
    >
      {/* Header */}
      <div className="px-3.5 py-2 border-b border-neutral-800">
        <div className="font-semibold text-white truncate">
          {srcNode?.name || 'Source'} ↔ {dstNode?.name || 'Target'}
        </div>
        <div className="flex items-center justify-between gap-2 mt-0.5 text-[10px] text-neutral-400">
          <span className="uppercase">{link.type === 'port-channel' ? 'Port-Channel' : 'Link'}</span>
          {(link.sourcePort || link.targetPort) && (
            <span className="font-mono text-amber-300 truncate">
              {link.sourcePort || '?'} ↔ {link.targetPort || '?'}
            </span>
          )}
        </div>
      </div>

      {/* Instant Styling Controls (Admin Only) */}
      {isAdmin && (
        <>
          <div className="px-3.5 py-2 border-b border-neutral-800 space-y-2">
            <div>
              <div className="text-[10px] font-semibold uppercase tracking-wider text-neutral-400 mb-1.5">
                Quick Link Color
              </div>
              <div className="flex items-center justify-between gap-1">
                {Object.entries(LINK_COLORS).map(([key, item]) => (
                  <button
                    key={key}
                    type="button"
                    title={item.label}
                    onClick={() => {
                      onQuickUpdateLink?.(link, { color: key === 'default' ? '' : key });
                      onClose();
                    }}
                    className={`w-6 h-6 rounded-full flex items-center justify-center transition-transform hover:scale-110 ${
                      currentColor === key
                        ? 'ring-2 ring-white ring-offset-2 ring-offset-[#252526]'
                        : 'opacity-85 hover:opacity-100'
                    }`}
                  >
                    <span className={`w-4 h-4 rounded-full ${item.swatch}`} />
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="text-[10px] font-semibold uppercase tracking-wider text-neutral-400 mb-1">
                Line Pattern
              </div>
              <div className="grid grid-cols-3 gap-1">
                {DASH_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => {
                      onQuickUpdateLink?.(link, { dashStyle: opt.value });
                      onClose();
                    }}
                    className={`py-1 px-1.5 rounded-md border text-[11px] font-medium transition-colors ${
                      currentDash === opt.value
                        ? 'bg-blue-600/25 border-blue-500 text-blue-300'
                        : 'bg-neutral-800/80 border-neutral-700 text-neutral-400 hover:text-white'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="text-[10px] font-semibold uppercase tracking-wider text-neutral-400 mb-1">
                Routing Geometry
              </div>
              <div className="grid grid-cols-3 gap-1">
                {GEOMETRY_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => {
                      onQuickUpdateLink?.(link, { lineStyle: opt.value });
                      onClose();
                    }}
                    className={`py-1 px-1.5 rounded-md border text-[11px] font-medium transition-colors ${
                      currentGeom === opt.value
                        ? 'bg-blue-600/25 border-blue-500 text-blue-300'
                        : 'bg-neutral-800/80 border-neutral-700 text-neutral-400 hover:text-white'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </>
      )}

      {/* Edit / Delete Link */}
      <div className="py-1">
        <button
          type="button"
          onClick={() => {
            onClose();
            onEditLink?.(link);
          }}
          className="w-full px-3.5 py-1.5 text-left text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5 transition-colors"
        >
          {isAdmin ? (
            <>
              <Pencil className="w-3.5 h-3.5 text-amber-400" />
              <span>Edit Link Properties...</span>
            </>
          ) : (
            <>
              <Eye className="w-3.5 h-3.5 text-amber-400" />
              <span>Inspect Link Details...</span>
            </>
          )}
        </button>

        {isAdmin && (
          <button
            type="button"
            onClick={() => {
              onClose();
              onDeleteLink?.(link.id);
            }}
            className="w-full px-3.5 py-1.5 text-left text-red-400 hover:bg-red-500/15 flex items-center gap-2.5 transition-colors"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Delete Link</span>
          </button>
        )}
      </div>
    </div>
  );
}
