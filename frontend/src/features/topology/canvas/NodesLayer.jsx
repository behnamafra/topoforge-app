import React from 'react';
import { Globe, ArrowUpRight, X } from 'lucide-react';
import { NODE_SIZE, NETBOX_STATUS_STYLES } from '../../../constants/topology';
import { DEVICE_TYPES, RemotePeerIcon } from '../../../components/icons/DeviceIcons';

export default function NodesLayer({
  nodes,
  localNodePositions,
  selectedNodeIds,
  highlightedNodeId,
  connectingState,
  isAdmin,
  mode,
  isDragging,
  showNetboxBadges = true,
  showPingStatus = true,
  pingStatuses = {},
  showZabbixAlerts = true,
  zabbixStatuses = {},
  onNodePointerDown,
  onNodeContextMenu,
  onNodePointerUp,
  onNodeDoubleClick,
  onJumpToRemoteSite,
  onDeleteNode
}) {
  return (
    <>
      {nodes.map((node) => {
        const pos = localNodePositions[node.id] || { x: node.x, y: node.y };
        const isRemotePeer = node.type === 'remote_peer';
        const deviceConfig = isRemotePeer
          ? DEVICE_TYPES.find((d) => d.type === (node.remoteDeviceType || 'router')) || {
              icon: RemotePeerIcon
            }
          : DEVICE_TYPES.find((d) => d.type === node.type);

        if (!deviceConfig) return null;
        const Icon = deviceConfig.icon;
        const isSelected = selectedNodeIds.includes(node.id);
        const isHighlighted = highlightedNodeId === node.id;
        const isConnecting = connectingState?.nodeId === node.id;
        const nbStatusStyle = node.netboxStatus
          ? NETBOX_STATUS_STYLES[node.netboxStatus.toLowerCase()]
          : null;
        const pingInfo = !isRemotePeer ? pingStatuses[node.id] : null;
        const isPingUp = pingInfo?.status === 'up';
        const isPingDown = pingInfo?.status === 'down';
        const zbxInfo = !isRemotePeer ? zabbixStatuses[node.id] : null;
        const zbxPriority = showZabbixAlerts && zbxInfo ? Number(zbxInfo.maxPriority || 0) : 0;
        const hasZbxAlert = zbxPriority >= 2;
        const isZbxCritical = zbxPriority >= 4;

        const hoverTitle = [
          isRemotePeer ? `[Remote Peer → ${node.remoteSiteName || 'External Site'}]` : '',
          node.name,
          nbStatusStyle ? `NetBox: ${nbStatusStyle.label}` : '',
          pingInfo ? `Live Ping: ${pingInfo.status.toUpperCase()} (${pingInfo.method}${pingInfo.latencyMs !== null ? `, ${pingInfo.latencyMs} ms` : ''})` : '',
          hasZbxAlert ? `Zabbix [${zbxInfo.severityLabel.toUpperCase()}]: ${zbxInfo.triggers?.[0]?.description || 'Active trigger'}` : '',
          node.netboxIp ? `IP: ${node.netboxIp}` : '',
          node.netboxRack ? `Rack: ${node.netboxRack}` : '',
          node.netboxSiteName ? `NetBox site: ${node.netboxSiteName}` : '',
          node.missingSince ? 'No longer in NetBox' : '',
        ]
          .filter(Boolean)
          .join(' • ');

        return (
          <div
            key={node.id}
            onPointerDown={(e) => onNodePointerDown(e, node)}
            onPointerUp={(e) => onNodePointerUp(e, node)}
            onDoubleClick={(e) => {
              e.stopPropagation();
              onNodeDoubleClick(node);
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onNodeContextMenu?.(e, node);
            }}
            title={hoverTitle || (isAdmin ? 'Double-click to edit' : 'Double-click to inspect')}
            className="absolute select-none group"
            style={{
              left: `${pos.x}px`,
              top: `${pos.y}px`,
              width: `${NODE_SIZE}px`,
              height: `${NODE_SIZE}px`,
              cursor: !isAdmin
                ? 'pointer'
                : mode === 'link' || mode === 'port-channel'
                ? 'crosshair'
                : isDragging
                ? 'grabbing'
                : 'grab',
              zIndex: isSelected || isHighlighted ? 40 : 15
            }}
          >
            <div
              className={`w-full h-full flex items-center justify-center transition-all duration-150
                ${
                  isRemotePeer
                    ? 'p-1.5 rounded-2xl border-2 border-dashed border-cyan-400/75 bg-cyan-950/45 shadow-[0_0_12px_rgba(34,211,238,0.18)]'
                    : ''
                }
                ${isHighlighted ? 'ring-4 ring-amber-400 bg-amber-500/20 rounded-2xl animate-pulse' : ''}
                ${
                  isSelected
                    ? 'ring-2 ring-blue-400 bg-blue-500/15 rounded-xl drop-shadow-[0_0_8px_rgba(59,130,246,0.7)]'
                    : 'drop-shadow-md group-hover:drop-shadow-lg'
                }
                ${isConnecting ? 'ring-4 ring-teal-400/50 rounded-full' : ''}
                ${
                  !isSelected && !isHighlighted && hasZbxAlert
                    ? isZbxCritical
                      ? 'ring-2 ring-red-500 bg-red-500/15 rounded-xl shadow-[0_0_16px_rgba(239,68,68,0.45)]'
                      : 'ring-2 ring-amber-400 bg-amber-500/15 rounded-xl shadow-[0_0_14px_rgba(245,158,11,0.35)]'
                    : ''
                }
              `}
            >
              <Icon />
            </div>

            {showNetboxBadges && nbStatusStyle && (
              <span
                title={`NetBox Status: ${nbStatusStyle.label}`}
                className={`absolute -bottom-0.5 -right-0.5 w-3.5 h-3.5 rounded-full border-2 border-[#1e1e1e] ${nbStatusStyle.dot} shadow z-40`}
              />
            )}

            {showPingStatus && pingInfo && (isPingUp || isPingDown) && (
              <span
                title={
                  isPingUp
                    ? `Online (${pingInfo.targetIp}) via ${pingInfo.method} • ${pingInfo.latencyMs} ms`
                    : `Offline (${pingInfo.targetIp}) • ${pingInfo.error || 'Unreachable'}`
                }
                className={`absolute -top-1 -right-1 w-3 h-3 rounded-full border-2 border-[#1e1e1e] shadow z-40 ${
                  isPingUp ? 'bg-emerald-400' : 'bg-red-500 animate-ping'
                }`}
              />
            )}
            {hasZbxAlert && (
              <span
                title={`Zabbix ${zbxInfo.severityLabel}: ${zbxInfo.triggerCount} active alert(s)`}
                className={`absolute -bottom-1 -left-1 min-w-[16px] h-4 px-1 rounded-full border border-[#1e1e1e] text-[9px] font-bold flex items-center justify-center shadow z-40 ${
                  isZbxCritical
                    ? 'bg-red-600 text-white animate-pulse'
                    : 'bg-amber-500 text-neutral-950'
                }`}
              >
                {zbxInfo.triggerCount > 1 ? zbxInfo.triggerCount : '!'}
              </span>
            )}

            {showPingStatus && isPingDown && (
              <span
                className="absolute -top-1 -right-1 w-3 h-3 rounded-full border-2 border-[#1e1e1e] bg-red-500 shadow z-40"
              />
            )}

            {showNetboxBadges && node.url && (
              <button
                onPointerDown={(e) => {
                  e.stopPropagation();
                  window.open(
                    node.url.startsWith('http') ? node.url : `https://${node.url}`,
                    '_blank'
                  );
                }}
                className="absolute -top-3 -left-3 p-1 bg-blue-500 hover:bg-blue-600 text-white rounded-full shadow-lg transition-transform hover:scale-110 z-50"
                title={node.netboxDeviceId ? `Open in NetBox: ${node.url}` : `Open Link: ${node.url}`}
              >
                <Globe className="w-3 h-3" />
              </button>
            )}

            <div className="absolute top-[calc(100%+5px)] left-1/2 -translate-x-1/2 whitespace-nowrap text-center z-50 flex flex-col items-center gap-1">
              <div
                className={`px-2 py-0.5 rounded text-[11px] font-medium transition-colors ${
                  isSelected
                    ? 'bg-blue-600 text-white'
                    : isRemotePeer
                    ? 'bg-cyan-950/90 text-cyan-200 border border-cyan-500/40'
                    : isZbxCritical || (showPingStatus && isPingDown)
                    ? 'bg-red-950/90 text-red-200 border border-red-500/45'
                    : hasZbxAlert
                    ? 'bg-amber-950/90 text-amber-200 border border-amber-500/45'
                    : 'bg-neutral-800/85 text-neutral-300'
                }`}
              >
                {node.name}
              </div>

              {showPingStatus && pingInfo && (isPingUp || isPingDown) && (
                <div
                  className={`inline-flex items-center gap-1 px-1.5 py-0.2 rounded-full text-[9.5px] font-mono font-semibold border shadow ${
                    isPingUp
                      ? 'bg-emerald-950/90 text-emerald-300 border-emerald-500/40'
                      : 'bg-red-950/95 text-red-300 border-red-500/50'
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      isPingUp ? 'bg-emerald-400' : 'bg-red-500'
                    }`}
                  />
                  <span>
                    {isPingUp
                      ? pingInfo.latencyMs !== null
                        ? `${pingInfo.latencyMs < 1 ? '<1' : pingInfo.latencyMs} ms`
                        : 'UP'
                      : 'DOWN'}
                  </span>
                </div>
              )}

              {hasZbxAlert && (
                <div
                  title={zbxInfo.triggers?.map((t) => t.description).join(' | ')}
                  className={`inline-flex items-center gap-1 px-1.5 py-0.2 rounded-full text-[9px] font-bold uppercase tracking-wide border shadow ${
                    isZbxCritical
                      ? 'bg-red-950/95 text-red-200 border-red-500/60'
                      : 'bg-amber-950/95 text-amber-200 border-amber-500/55'
                  }`}
                >
                  <span>ZBX: {zbxInfo.severityLabel}</span>
                </div>
              )}

              {/* 9.4.0: custom sites: the NetBox site of the device, and devices gone from NetBox */}
              {node.missingSince ? (
                <div className="inline-flex px-1.5 py-0.2 rounded-full text-[9px] font-semibold bg-neutral-800/95 text-neutral-300 border border-neutral-600 shadow" title="This device is no longer in NetBox; it stays here until you delete it">
                  not in NetBox
                </div>
              ) : node.netboxSiteName ? (
                <div className="inline-flex px-1.5 py-0.2 rounded-full text-[9px] bg-violet-950/80 text-violet-200/90 border border-violet-500/30 shadow max-w-[150px] truncate" title={`NetBox site: ${node.netboxSiteName}`}>
                  {node.netboxSiteName}
                </div>
              ) : null}

              {isRemotePeer && (
                <button
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    onJumpToRemoteSite(node);
                  }}
                  title={`Jump to ${node.remoteSiteName || 'Remote Site'}`}
                  className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-cyan-500/20 hover:bg-cyan-500/35 text-cyan-300 border border-cyan-400/45 shadow transition-transform hover:scale-105"
                >
                  <ArrowUpRight className="w-2.5 h-2.5" />
                  <span>{node.remoteSiteName || 'Remote Site'}</span>
                </button>
              )}
            </div>

            {isAdmin && mode === 'select' && isSelected && selectedNodeIds.length === 1 && (
              <button
                onPointerDown={(e) => {
                  e.stopPropagation();
                  onDeleteNode(node.id);
                }}
                className="absolute -top-3 -right-3 p-1 bg-red-500 hover:bg-red-600 text-white rounded-full shadow-lg transition-transform hover:scale-110 z-50"
                title="Delete device"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        );
      })}
    </>
  );
}
