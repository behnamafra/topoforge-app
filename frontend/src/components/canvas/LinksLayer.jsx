import React from 'react';
import { Pencil, Eye, Trash2 } from 'lucide-react';
import { NODE_CENTER_OFFSET } from '../../constants/topology';

export default function LinksLayer({
  links,
  nodes,
  localNodePositions,
  selectedLinkId,
  isAdmin,
  mode,
  connectingState,
  mousePos,
  onSelectLink,
  onEditLink,
  onDeleteLink
}) {
  const selectedLink = selectedLinkId ? links.find((l) => l.id === selectedLinkId) : null;

  return (
    <>
      <svg
        id="links-layer"
        className="absolute inset-0 overflow-visible pointer-events-none w-full h-full"
        style={{ zIndex: 5 }}
      >
        {links.map((link) => {
          const sourceNode = nodes.find((n) => n.id === link.sourceId);
          const targetNode = nodes.find((n) => n.id === link.targetId);
          if (!sourceNode || !targetNode) return null;

          const sourcePos = localNodePositions[sourceNode.id] || { x: sourceNode.x, y: sourceNode.y };
          const targetPos = localNodePositions[targetNode.id] || { x: targetNode.x, y: targetNode.y };

          const x1 = sourcePos.x + NODE_CENTER_OFFSET;
          const y1 = sourcePos.y + NODE_CENTER_OFFSET;
          const x2 = targetPos.x + NODE_CENTER_OFFSET;
          const y2 = targetPos.y + NODE_CENTER_OFFSET;

          const dx = x2 - x1;
          const dy = y2 - y1;
          const len = Math.hypot(dx, dy) || 1;
          const ux = dx / len;
          const uy = dy / len;
          const px = -uy;
          const py = ux;

          const mx = (x1 + x2) / 2;
          const my = (y1 + y2) / 2;
          const angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI;

          const isSelected = selectedLinkId === link.id;
          const isPortChannel = link.type === 'port-channel';
          const strokeColor = isSelected ? '#3b82f6' : isPortChannel ? '#14b8a6' : '#64748b';

          const portOffsetDist = Math.min(46, len * 0.25);
          const srcPortX = x1 + ux * portOffsetDist;
          const srcPortY = y1 + uy * portOffsetDist;
          const dstPortX = x2 - ux * portOffsetDist;
          const dstPortY = y2 - uy * portOffsetDist;

          const centerParts = [];
          if (link.label) centerParts.push(link.label);
          if (link.capacity) centerParts.push(link.capacity);
          const centerBadgeText = centerParts.join(' • ');

          return (
            <g
              key={link.id}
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
                {`${sourceNode.name}${link.sourcePort ? ` (${link.sourcePort})` : ''} ↔ ${targetNode.name}${
                  link.targetPort ? ` (${link.targetPort})` : ''
                }${centerBadgeText ? ` | ${centerBadgeText}` : ''} (${
                  isAdmin ? 'Double-click to edit' : 'Double-click to inspect'
                })`}
              </title>

              <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="transparent" strokeWidth="18" />

              {isPortChannel ? (
                <>
                  <line
                    x1={x1 + px * 3.5}
                    y1={y1 + py * 3.5}
                    x2={x2 + px * 3.5}
                    y2={y2 + py * 3.5}
                    stroke={strokeColor}
                    strokeWidth={isSelected ? '2.5' : '2'}
                  />
                  <line
                    x1={x1 - px * 3.5}
                    y1={y1 - py * 3.5}
                    x2={x2 - px * 3.5}
                    y2={y2 - py * 3.5}
                    stroke={strokeColor}
                    strokeWidth={isSelected ? '2.5' : '2'}
                  />
                  <ellipse
                    cx={mx}
                    cy={my}
                    rx="8"
                    ry="13"
                    transform={`rotate(${angleDeg} ${mx} ${my})`}
                    fill="#1e1e1e"
                    stroke={strokeColor}
                    strokeWidth={isSelected ? '2.5' : '2'}
                  />
                </>
              ) : (
                <line
                  x1={x1}
                  y1={y1}
                  x2={x2}
                  y2={y2}
                  stroke={strokeColor}
                  strokeWidth={isSelected ? '3' : '2'}
                  strokeDasharray={isSelected ? '5,5' : 'none'}
                />
              )}

              {link.sourcePort && len > 65 && (
                <g transform={`translate(${srcPortX}, ${srcPortY})`}>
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

              {link.targetPort && len > 65 && (
                <g transform={`translate(${dstPortX}, ${dstPortY})`}>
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

              {centerBadgeText && (
                <g transform={`translate(${mx}, ${isPortChannel ? my - 20 : my})`}>
                  <rect
                    x={-(centerBadgeText.length * 3.4 + 7)}
                    y="-9"
                    width={centerBadgeText.length * 6.8 + 14}
                    height="18"
                    rx="9"
                    fill="#09090b"
                    stroke={isPortChannel ? '#0d9488' : '#3b82f6'}
                    strokeWidth="1"
                  />
                  <text
                    textAnchor="middle"
                    dominantBaseline="central"
                    fill={isPortChannel ? '#5eead4' : '#93c5fd'}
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
      {selectedLink &&
        (() => {
          const sNode = nodes.find((n) => n.id === selectedLink.sourceId);
          const tNode = nodes.find((n) => n.id === selectedLink.targetId);
          if (!sNode || !tNode) return null;

          const sPos = localNodePositions[sNode.id] || { x: sNode.x, y: sNode.y };
          const tPos = localNodePositions[tNode.id] || { x: tNode.x, y: tNode.y };
          const mx = (sPos.x + tPos.x) / 2 + NODE_CENTER_OFFSET;
          const my = (sPos.y + tPos.y) / 2 + NODE_CENTER_OFFSET;

          return (
            <div
              onPointerDown={(e) => e.stopPropagation()}
              style={{ left: `${mx}px`, top: `${my + 22}px`, zIndex: 60 }}
              className="absolute -translate-x-1/2 flex items-center gap-1 bg-neutral-900/95 border border-neutral-700 rounded-full px-2 py-1 shadow-xl"
            >
              <button
                onClick={() => onEditLink(selectedLink)}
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
                  onClick={() => onDeleteLink(selectedLink.id)}
                  className="p-1 text-red-400 hover:bg-red-500/20 rounded-full transition-colors"
                  title="Delete Link"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              )}
            </div>
          );
        })()}
    </>
  );
}
