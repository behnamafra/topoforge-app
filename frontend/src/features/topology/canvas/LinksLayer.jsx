import React, { useMemo } from 'react';
import { Pencil, Eye, Trash2 } from 'lucide-react';
import { NODE_SIZE, NODE_CENTER_OFFSET, LINK_COLORS, resolveLinkStrokeColor, resolveLinkDashArray } from '../../../constants/topology';
import { buildParallelLinkMap, computeLinkGeometry } from '../../../utils/linkGeometry';
import { computeOrthoRoutes } from '../../../utils/orthoRouter';
import { parseBandwidthToMbps } from '../../../utils/bandwidth';
import { TRAFFIC_COLORS, fmtBps } from './TrafficLegend';

export default function LinksLayer({
  links,
  nodes,
  localNodePositions,
  selectedLinkId,
  isAdmin,
  mode,
  connectingState,
  mousePos,
  showPortLabels = true,
  showLinkBadges = true,
  showZabbixAlerts = true,
  zabbixStatuses = {},
  traffic = null,
  onSelectLink,
  onLinkContextMenu,
  onEditLink,
  onDeleteLink
}) {
  const parallelMap = useMemo(() => buildParallelLinkMap(links), [links]);

  const nodeMap = useMemo(() => {
    const map = new Map();
    nodes.forEach((n) => map.set(n.id, n));
    return map;
  }, [nodes]);

  const computedLinks = useMemo(() => {
    const posOf = (n) => localNodePositions[n.id] || { x: n.x, y: n.y };

    // 90° links are routed together (edge ports, corridor tracks, obstacle detours, line jumps)
    const orthoEntries = [];
    links.forEach((link) => {
      if (link.lineStyle !== 'orthogonal') return;
      const s = nodeMap.get(link.sourceId);
      const t = nodeMap.get(link.targetId);
      if (!s || !t || s.id === t.id) return;
      orthoEntries.push({
        id: link.id,
        sourceId: s.id,
        targetId: t.id,
        source: posOf(s),
        target: posOf(t),
        srcLabel: showPortLabels ? link.sourcePort : '',
        dstLabel: showPortLabels ? link.targetPort : ''
      });
    });
    const orthoMap = computeOrthoRoutes(
      orthoEntries,
      NODE_SIZE,
      nodes.map((n) => ({ id: n.id, ...posOf(n) }))
    );

    return links
      .map((link) => {
        const sourceNode = nodeMap.get(link.sourceId);
        const targetNode = nodeMap.get(link.targetId);
        if (!sourceNode || !targetNode) return null;

        const sourcePos = localNodePositions[sourceNode.id] || {
          x: sourceNode.x,
          y: sourceNode.y
        };
        const targetPos = localNodePositions[targetNode.id] || {
          x: targetNode.x,
          y: targetNode.y
        };

        const geom = orthoMap.get(link.id) || computeLinkGeometry({
          x1: sourcePos.x + NODE_CENTER_OFFSET,
          y1: sourcePos.y + NODE_CENTER_OFFSET,
          x2: targetPos.x + NODE_CENTER_OFFSET,
          y2: targetPos.y + NODE_CENTER_OFFSET,
          sourceId: link.sourceId,
          targetId: link.targetId,
          lineStyle: link.lineStyle || 'straight',
          parallelInfo: parallelMap[link.id]
        });

        return { link, sourceNode, targetNode, geom };
      })
      .filter(Boolean);
  }, [links, nodes, nodeMap, localNodePositions, parallelMap, showPortLabels]);

  const selectedEntry = selectedLinkId
    ? computedLinks.find((entry) => entry.link.id === selectedLinkId)
    : null;

  return (
    <>
      <svg
        id="links-layer"
        className="absolute inset-0 overflow-visible pointer-events-none w-full h-full"
        style={{ zIndex: 5 }}
      >
        {computedLinks.map(({ link, sourceNode, targetNode, geom }) => {
          const isSelected = selectedLinkId === link.id;
          const isPortChannel = link.type === 'port-channel';
          const customColorDef = link.color ? LINK_COLORS[link.color] : null;
          const srcZbx = showZabbixAlerts ? zabbixStatuses[sourceNode.id] : null;
          const dstZbx = showZabbixAlerts ? zabbixStatuses[targetNode.id] : null;
          const endpointMaxPriority = Math.max(
            Number(srcZbx?.maxPriority || 0),
            Number(dstZbx?.maxPriority || 0)
          );
          const linkAlertStroke =
            endpointMaxPriority >= 4
              ? '#ef4444'
              : endpointMaxPriority >= 2
              ? '#f59e0b'
              : null;
          // 9.4.0: a cable that is gone from NetBox (custom sites keep the link, marked)
          const goneFromNetbox = Boolean(link.missingSince);
          // 9.5.0: the "Link traffic" layer colours and thickens a link by its utilisation
          const tr = traffic ? traffic[link.id] : null;
          const trColor = tr && tr.level !== 'unknown' ? TRAFFIC_COLORS[tr.level] : null;
          const strokeColor = trColor || linkAlertStroke || (goneFromNetbox ? '#71717a' : resolveLinkStrokeColor(link));
          const extraW = tr && tr.util != null && tr.level !== 'down' ? Math.min(2.4, (tr.util / 100) * 2.4) : 0;
          const w = (base) => String(+(Number(base) + extraW).toFixed(2));
          const dashArray = resolveLinkDashArray(link.dashStyle);

          const centerParts = [];
          const memberCount = isPortChannel
            ? Math.max(
                (link.sourceMemberPorts || '').split(',').map((s) => s.trim()).filter(Boolean).length,
                (link.targetMemberPorts || '').split(',').map((s) => s.trim()).filter(Boolean).length
              )
            : 0;
          if (link.label) {
            centerParts.push(memberCount > 0 ? `${link.label} (${memberCount}x)` : link.label);
          } else if (memberCount > 0) {
            centerParts.push(`LAG (${memberCount}x)`);
          }
          const trPeak = tr ? Math.max(tr.aToB || 0, tr.bToA || 0) : 0;
          if (tr && tr.level === 'down') {
            centerParts.push('down');
          } else if (tr) {
            centerParts.push(tr.speedBps ? `${fmtBps(trPeak)} / ${fmtBps(tr.speedBps)}${tr.util != null ? ` (${Math.round(tr.util)}%)` : ''}` : fmtBps(trPeak));
          } else if (link.capacity) {
            const capM = parseBandwidthToMbps(link.capacity);
            const usedM = parseBandwidthToMbps(link.usedBandwidth);
            if (capM > 0 && usedM > 0) {
              const pct = Math.round((usedM / capM) * 100);
              centerParts.push(`${link.capacity} (${pct}%)`);
            } else {
              centerParts.push(link.capacity);
            }
          } else if (link.usedBandwidth) {
            centerParts.push(`${link.usedBandwidth} used`);
          }
          if (goneFromNetbox) centerParts.push('not in NetBox');
          const centerBadgeText = centerParts.join(' • ');

          return (
            <g
              key={link.id}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onLinkContextMenu?.(e, link);
              }}
              className="pointer-events-auto cursor-pointer group"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onSelectLink(link.id);
              }}
              onDoubleClick={(e) => {
                e.stopPropagation();
                onEditLink(link);
              }}
            >
              <title>
                {`${sourceNode.name}${link.sourcePort ? ` (${link.sourcePort})` : ''} ↔ ${
                  targetNode.name
                }${link.targetPort ? ` (${link.targetPort})` : ''}${
                  centerBadgeText ? ` | ${centerBadgeText}` : ''
                }${tr ? ` | ${sourceNode.name} → ${targetNode.name}: ${fmtBps(tr.aToB)}, ${targetNode.name} → ${sourceNode.name}: ${fmtBps(tr.bToA)}${tr.members ? ` | ${tr.members.map((m) => `${m.port}: ${fmtBps(m.outBps)} out / ${fmtBps(m.inBps)} in`).join(', ')}` : ''} (Zabbix, ${tr.from === 'source' ? sourceNode.name : targetNode.name})` : ''} (${isAdmin ? 'Double-click to edit' : 'Double-click to inspect'})`}
              </title>

              {/* Wide transparent hit area */}
              <path
                d={geom.pathD}
                fill="none"
                stroke="transparent"
                strokeWidth="18"
                strokeLinejoin="round"
              />

              {linkAlertStroke && !isSelected && (
                <path
                  d={geom.pathD}
                  fill="none"
                  stroke={linkAlertStroke}
                  strokeOpacity="0.24"
                  strokeWidth="8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )}

              {isSelected && (
                <path
                  d={geom.pathD}
                  fill="none"
                  stroke="#3b82f6"
                  strokeOpacity="0.32"
                  strokeWidth="9"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )}

              {isPortChannel ? (
                <>
                  <path
                    d={geom.pcPath1}
                    fill="none"
                    stroke={strokeColor}
                    strokeWidth={w(isSelected ? '2.6' : '2')}
                    strokeDasharray={dashArray}
                    strokeLinejoin="round"
                  />
                  <path
                    d={geom.pcPath2}
                    fill="none"
                    stroke={strokeColor}
                    strokeWidth={w(isSelected ? '2.6' : '2')}
                    strokeDasharray={dashArray}
                    strokeLinejoin="round"
                  />
                  <ellipse
                    cx={geom.midX}
                    cy={geom.midY}
                    rx="8"
                    ry="13"
                    transform={`rotate(${geom.midAngleDeg} ${geom.midX} ${geom.midY})`}
                    fill="#1e1e1e"
                    stroke={strokeColor}
                    strokeWidth={isSelected ? '2.5' : '2'}
                  />
                </>
              ) : (
                <path
                  d={geom.pathD}
                  fill="none"
                  stroke={strokeColor}
                  strokeWidth={w(isSelected ? '2.8' : '2.1')}
                  strokeDasharray={dashArray}
                  strokeLinejoin="round"
                />
              )}

              {showPortLabels && link.sourcePort && geom.len > 65 && (
                <g transform={`translate(${geom.srcPortX}, ${geom.srcPortY})`}>
                  <rect
                    x={-(link.sourcePort.length * 3.2 + 5)}
                    y="-8"
                    width={link.sourcePort.length * 6.4 + 10}
                    height="16"
                    rx="4"
                    fill="#18181b"
                    stroke="#3f3f46"
                    strokeWidth="1"
                  />
                  <text
                    textAnchor="middle"
                    dominantBaseline="central"
                    fill="#fcd34d"
                    fontSize="9"
                    fontFamily="monospace"
                  >
                    {link.sourcePort}
                  </text>
                </g>
              )}

              {showPortLabels && link.targetPort && geom.len > 65 && (
                <g transform={`translate(${geom.dstPortX}, ${geom.dstPortY})`}>
                  <rect
                    x={-(link.targetPort.length * 3.2 + 5)}
                    y="-8"
                    width={link.targetPort.length * 6.4 + 10}
                    height="16"
                    rx="4"
                    fill="#18181b"
                    stroke="#3f3f46"
                    strokeWidth="1"
                  />
                  <text
                    textAnchor="middle"
                    dominantBaseline="central"
                    fill="#fcd34d"
                    fontSize="9"
                    fontFamily="monospace"
                  >
                    {link.targetPort}
                  </text>
                </g>
              )}

              {showLinkBadges && centerBadgeText && (
                <g transform={`translate(${geom.midX}, ${isPortChannel ? geom.midY - 20 : geom.midY})`}>
                  <rect
                    x={-(centerBadgeText.length * 3.4 + 7)}
                    y="-9"
                    width={centerBadgeText.length * 6.8 + 14}
                    height="18"
                    rx="9"
                    fill="#09090b"
                    stroke={trColor || customColorDef?.hex || (isPortChannel ? '#0d9488' : '#3b82f6')}
                    strokeWidth="1"
                  />
                  <text
                    textAnchor="middle"
                    dominantBaseline="central"
                    fill={trColor || customColorDef?.badgeText || (isPortChannel ? '#5eead4' : '#93c5fd')}
                    data-testid={tr ? 'traffic-badge' : undefined}
                    fontSize="9.5"
                    fontWeight="600"
                  >
                    {centerBadgeText}
                  </text>
                </g>
              )}
            </g>
          );
        })}

        {/* Active Drawing Preview Line */}
        {isAdmin &&
          (mode === 'link' || mode === 'port-channel') &&
          connectingState &&
          (() => {
            const sourceNode = nodes.find((n) => n.id === connectingState.nodeId);
            if (!sourceNode) return null;
            const sourcePos = localNodePositions[sourceNode.id] || {
              x: sourceNode.x,
              y: sourceNode.y
            };
            const x1 = sourcePos.x + NODE_CENTER_OFFSET;
            const y1 = sourcePos.y + NODE_CENTER_OFFSET;
            const x2 = mousePos.x;
            const y2 = mousePos.y;

            if (connectingState.linkType === 'port-channel') {
              const dx = x2 - x1;
              const dy = y2 - y1;
              const len = Math.hypot(dx, dy) || 1;
              const px = -dy / len;
              const py = dx / len;
              return (
                <g className="opacity-80">
                  <line
                    x1={x1 + px * 3.5}
                    y1={y1 + py * 3.5}
                    x2={x2 + px * 3.5}
                    y2={y2 + py * 3.5}
                    stroke="#14b8a6"
                    strokeWidth="2"
                    strokeDasharray="4,4"
                  />
                  <line
                    x1={x1 - px * 3.5}
                    y1={y1 - py * 3.5}
                    x2={x2 - px * 3.5}
                    y2={y2 - py * 3.5}
                    stroke="#14b8a6"
                    strokeWidth="2"
                    strokeDasharray="4,4"
                  />
                </g>
              );
            }

            return (
              <line
                x1={x1}
                y1={y1}
                x2={x2}
                y2={y2}
                stroke="#3b82f6"
                strokeWidth="2"
                strokeDasharray="4,4"
                className="opacity-75"
              />
            );
          })()}
      </svg>

      {/* Floating Action Pill on Selected Link */}
      {selectedEntry && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          style={{
            left: `${selectedEntry.geom.midX}px`,
            top: `${selectedEntry.geom.midY + 22}px`,
            zIndex: 60
          }}
          className="absolute -translate-x-1/2 flex items-center gap-1 bg-neutral-900/95 border border-neutral-700 rounded-full px-2 py-1 shadow-xl"
        >
          <button
            onClick={() => onEditLink(selectedEntry.link)}
            className="flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium text-blue-400 hover:bg-blue-500/20 rounded-full transition-colors"
          >
            {isAdmin ? (
              <>
                <Pencil className="w-3 h-3" /> Edit Link
              </>
            ) : (
              <>
                <Eye className="w-3 h-3" /> Details
              </>
            )}
          </button>
          {isAdmin && (
            <button
              onClick={() => onDeleteLink(selectedEntry.link.id)}
              className="p-1 text-red-400 hover:bg-red-500/20 rounded-full transition-colors"
              title="Delete Link"
            >
              <Trash2 className="w-3 h-3" />
            </button>
          )}
        </div>
      )}
    </>
  );
}
