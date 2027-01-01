import React from 'react';
import { X, Trash2 } from 'lucide-react';
import { ANNOTATION_COLORS } from '../../../constants/topology';

const FONT_SIZES = [11, 12, 13, 14, 16, 18, 20];

export default function AnnotationModal({ annotation, onChange, onSave, onDelete, onClose }) {
  if (!annotation) return null;

  return (
    <div className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-[100] p-4">
      <div className="bg-neutral-900 border border-neutral-800 p-6 rounded-2xl shadow-2xl w-full max-w-md">
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-lg font-semibold text-white">Edit Text Annotation</h3>
          <button onClick={onClose} className="text-neutral-400 hover:text-white">
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={onSave} className="flex flex-col gap-4">
          <div>
            <label className="block text-xs font-medium text-neutral-400 mb-1">
              Note Content (VLANs, Routing, Failover Docs)
            </label>
            <textarea
              autoFocus
              rows={4}
              placeholder="e.g., VLAN 100: Prod Servers&#10;BGP AS 65001 -> Primary ISP"
              value={annotation.text || ''}
              onChange={(e) => onChange({ ...annotation, text: e.target.value })}
              className="w-full px-3 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-white text-sm focus:outline-none focus:border-blue-500 resize-y"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-neutral-400 mb-2">Color Theme</label>
            <div className="grid grid-cols-3 gap-2">
              {Object.entries(ANNOTATION_COLORS).map(([key, item]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => onChange({ ...annotation, color: key })}
                  className={`flex items-center gap-2 px-3 py-2 rounded-lg border text-xs font-medium transition-colors ${
                    (annotation.color || 'amber') === key
                      ? 'bg-neutral-800 border-blue-500 text-white'
                      : 'bg-neutral-800/50 border-neutral-700 text-neutral-400 hover:text-neutral-200'
                  }`}
                >
                  <span className={`w-3 h-3 rounded-full shrink-0 ${item.swatch}`} />
                  <span className="truncate">{item.label}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-neutral-400 mb-1">Font Size</label>
              <select
                value={annotation.fontSize || 13}
                onChange={(e) => onChange({ ...annotation, fontSize: Number(e.target.value) })}
                className="w-full px-3 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-white text-xs focus:outline-none focus:border-blue-500"
              >
                {FONT_SIZES.map((sz) => (
                  <option key={sz} value={sz}>
                    {sz} px
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-neutral-400 mb-1">Box Border</label>
              <select
                value={annotation.borderStyle || 'solid'}
                onChange={(e) => onChange({ ...annotation, borderStyle: e.target.value })}
                className="w-full px-3 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-white text-xs focus:outline-none focus:border-blue-500"
              >
                <option value="solid">Solid Box</option>
                <option value="dashed">Dashed Box</option>
                <option value="none">Borderless Text</option>
              </select>
            </div>
          </div>

          <div className="flex justify-between items-center mt-2 pt-4 border-t border-neutral-800">
            <button
              type="button"
              onClick={() => {
                onDelete(annotation.id);
                onClose();
              }}
              className="px-3 py-2 text-sm bg-red-500/10 text-red-500 hover:bg-red-500/20 rounded-lg transition-colors flex items-center gap-2"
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
                Save Note
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
