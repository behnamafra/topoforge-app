import React from 'react';
import { Pencil, X } from 'lucide-react';
import { ZONE_COLORS } from '../../../constants/topology';

export default function ZonesLayer({
  zones,
  localZoneRects,
  selectedZoneIds,
  isAdmin,
  onZonePointerDown,
  onZoneResizePointerDown,
  onEditZone,
  onDeleteZone
}) {
  return (
    <>
      {zones.map((zone) => {
        const rect = localZoneRects[zone.id] || {
          x: zone.x,
          y: zone.y,
          width: zone.width,
          height: zone.height
        };
        const colorTheme = ZONE_COLORS[zone.color] || ZONE_COLORS.blue;
        const isSelected = selectedZoneIds.includes(zone.id);
        const borderStyleClass = zone.borderStyle === 'solid' ? 'border-solid' : 'border-dashed';

        return (
          <div
            key={zone.id}
            onPointerDown={(e) => onZonePointerDown(e, zone)}
            onDoubleClick={(e) => {
              e.stopPropagation();
              if (!isAdmin) return;
              onEditZone(zone);
            }}
            style={{
              left: `${rect.x}px`,
              top: `${rect.y}px`,
              width: `${rect.width}px`,
              height: `${rect.height}px`,
              zIndex: 1
            }}
            className={`absolute rounded-2xl border-2 ${borderStyleClass} ${colorTheme.bg} ${
              isSelected ? colorTheme.selectedBorder : colorTheme.border
            } transition-colors select-none group`}
          >
            <div
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-tl-[14px] rounded-br-xl border-b border-r text-[11px] font-semibold tracking-wide ${
                isAdmin ? 'cursor-move' : 'cursor-default'
              } ${colorTheme.headerBg}`}
            >
              <span>{zone.title}</span>
              {isAdmin && (
                <button
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    onEditZone(zone);
                  }}
                  className="opacity-60 hover:opacity-100 p-0.5 rounded"
                  title="Edit Zone"
                >
                  <Pencil className="w-2.5 h-2.5" />
                </button>
              )}
            </div>

            {isAdmin && isSelected && (
              <button
                onPointerDown={(e) => {
                  e.stopPropagation();
                  onDeleteZone(zone.id);
                }}
                className="absolute -top-2.5 -right-2.5 p-1 bg-red-500 hover:bg-red-600 text-white rounded-full shadow-lg transition-transform hover:scale-110 z-20"
                title="Delete Zone"
              >
                <X className="w-3 h-3" />
              </button>
            )}

            {isAdmin && (
              <div
                onPointerDown={(e) => onZoneResizePointerDown(e, zone)}
                title="Drag to resize zone"
                className="absolute bottom-1 right-1 w-4 h-4 cursor-nwse-resize flex items-end justify-end p-0.5 opacity-50 group-hover:opacity-100"
              >
                <svg viewBox="0 0 12 12" className="w-3 h-3 text-neutral-300">
                  <path
                    d="M 11 2 L 2 11 M 11 6 L 6 11 M 11 10 L 10 11"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                  />
                </svg>
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}
