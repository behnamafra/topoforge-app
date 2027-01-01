import React from 'react';
import { Pencil, X } from 'lucide-react';
import { ANNOTATION_COLORS } from '../../../constants/topology';

export default function AnnotationsLayer({
  annotations,
  localAnnotationRects,
  selectedAnnotationIds,
  isAdmin,
  onAnnotationPointerDown,
  onAnnotationResizePointerDown,
  onEditAnnotation,
  onDeleteAnnotation
}) {
  return (
    <>
      {annotations.map((ann) => {
        const rect = localAnnotationRects[ann.id] || {
          x: ann.x,
          y: ann.y,
          width: ann.width || 220,
          height: ann.height || 90
        };
        const theme = ANNOTATION_COLORS[ann.color] || ANNOTATION_COLORS.amber;
        const isSelected = selectedAnnotationIds.includes(ann.id);
        const borderClass =
          ann.borderStyle === 'none'
            ? isSelected
              ? 'border border-dashed border-blue-400'
              : 'border border-transparent hover:border-neutral-700/70'
            : ann.borderStyle === 'dashed'
            ? `border border-dashed ${isSelected ? theme.selectedBorder : theme.border}`
            : `border border-solid ${isSelected ? theme.selectedBorder : theme.border}`;

        return (
          <div
            key={ann.id}
            onPointerDown={(e) => onAnnotationPointerDown(e, ann)}
            onDoubleClick={(e) => {
              e.stopPropagation();
              if (!isAdmin) return;
              onEditAnnotation(ann);
            }}
            style={{
              left: `${rect.x}px`,
              top: `${rect.y}px`,
              width: `${rect.width}px`,
              height: `${rect.height}px`,
              zIndex: 15
            }}
            className={`absolute rounded-xl backdrop-blur-sm shadow-lg px-3 py-2.5 select-none group transition-colors ${
              ann.borderStyle === 'none' ? 'bg-transparent shadow-none' : theme.bg
            } ${borderClass} ${isAdmin ? 'cursor-move' : 'cursor-default'}`}
          >
            <div
              style={{ fontSize: `${ann.fontSize || 13}px` }}
              className={`w-full h-full overflow-hidden whitespace-pre-wrap break-words leading-snug font-medium ${theme.text}`}
            >
              {ann.text || 'Double-click to edit note...'}
            </div>

            {isAdmin && (
              <button
                onPointerDown={(e) => {
                  e.stopPropagation();
                  onEditAnnotation(ann);
                }}
                className="opacity-0 group-hover:opacity-100 absolute top-1.5 right-1.5 p-1 rounded-md bg-neutral-900/80 text-neutral-300 hover:text-white border border-neutral-700/70 transition-opacity"
                title="Edit Note"
              >
                <Pencil className="w-2.5 h-2.5" />
              </button>
            )}

            {isAdmin && isSelected && (
              <button
                onPointerDown={(e) => {
                  e.stopPropagation();
                  onDeleteAnnotation(ann.id);
                }}
                className="absolute -top-2.5 -right-2.5 p-1 bg-red-500 hover:bg-red-600 text-white rounded-full shadow-lg transition-transform hover:scale-110 z-20"
                title="Delete Note"
              >
                <X className="w-3 h-3" />
              </button>
            )}

            {isAdmin && (
              <div
                onPointerDown={(e) => onAnnotationResizePointerDown(e, ann)}
                title="Drag to resize note"
                className="absolute bottom-1 right-1 w-4 h-4 cursor-nwse-resize flex items-end justify-end p-0.5 opacity-40 group-hover:opacity-100"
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
