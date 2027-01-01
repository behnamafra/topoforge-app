import React from 'react';
import { Trash2 } from 'lucide-react';
import { ZONE_COLORS } from '../../../constants/topology';

export default function ZoneModal({ zone, onChange, onSave, onDelete, onClose }) {
  if (!zone) return null;

  return (
    <div className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-[100] p-4">
      <div className="bg-neutral-900 border border-neutral-800 p-6 rounded-2xl shadow-2xl w-full max-w-sm">
        <h3 className="text-lg font-semibold text-white mb-4">Edit Zone Box</h3>
        <form onSubmit={onSave} className="flex flex-col gap-4">
          <div>
            <label className="block text-xs font-medium text-neutral-400 mb-1">Zone Title</label>
            <input
              type="text"
              autoFocus
              placeholder="e.g., DMZ, Core Layer"
              value={zone.title || ''}
              onChange={(e) => onChange({ ...zone, title: e.target.value })}
              className="w-full px-3 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-white focus:outline-none focus:border-blue-500"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-neutral-400 mb-1.5">Color Theme</label>
            <div className="flex items-center gap-2.5">
              {Object.entries(ZONE_COLORS).map(([key, theme]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => onChange({ ...zone, color: key })}
                  title={theme.label}
                  className={`w-7 h-7 rounded-full ${theme.swatch} transition-transform ${
                    (zone.color || 'blue') === key
                      ? 'ring-2 ring-white scale-110'
                      : 'opacity-70 hover:opacity-100'
                  }`}
                />
              ))}
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-neutral-400 mb-1.5">Border Style</label>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => onChange({ ...zone, borderStyle: 'dashed' })}
                className={`py-1.5 px-3 rounded-lg border text-xs font-medium ${
                  (zone.borderStyle || 'dashed') === 'dashed'
                    ? 'bg-blue-600/20 border-blue-500 text-blue-300'
                    : 'bg-neutral-800 border-neutral-700 text-neutral-400'
                }`}
              >
                Dashed
              </button>
              <button
                type="button"
                onClick={() => onChange({ ...zone, borderStyle: 'solid' })}
                className={`py-1.5 px-3 rounded-lg border text-xs font-medium ${
                  zone.borderStyle === 'solid'
                    ? 'bg-blue-600/20 border-blue-500 text-blue-300'
                    : 'bg-neutral-800 border-neutral-700 text-neutral-400'
                }`}
              >
                Solid
              </button>
            </div>
          </div>

          <div className="flex justify-between items-center mt-2 pt-4 border-t border-neutral-800">
            <button
              type="button"
              onClick={() => {
                onDelete(zone.id);
                onClose();
              }}
              className="px-3 py-2 text-sm bg-red-500/10 text-red-500 hover:bg-red-500/20 rounded-lg flex items-center gap-2"
            >
              <Trash2 className="w-4 h-4" /> Delete
            </button>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-sm text-neutral-400 hover:text-white"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-4 py-2 text-sm bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-medium"
              >
                Save Zone
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
