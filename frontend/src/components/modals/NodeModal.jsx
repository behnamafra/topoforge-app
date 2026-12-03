import React from 'react';
import { X, Trash2, ExternalLink, ArrowUpRight } from 'lucide-react';
import { NETBOX_STATUS_STYLES } from '../../constants/topology';

export default function NodeModal({
  node,
  isAdmin,
  onChange,
  onSave,
  onDelete,
  onJumpToRemoteSite,
  onClose
}) {
  if (!node) return null;

  return (
    <div className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-[100] p-4">
      <div className="bg-neutral-900 border border-neutral-800 p-6 rounded-2xl shadow-2xl w-full max-w-md">
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-lg font-semibold text-white">
            {isAdmin ? 'Edit Device' : 'Device Details (Read-Only)'}
          </h3>
          {node.netboxDeviceId ? (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
              NetBox ID #{node.netboxDeviceId}
            </span>
          ) : (
            <button onClick={onClose} className="text-neutral-400 hover:text-white">
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {(node.netboxStatus || node.netboxIp || node.netboxRack || node.netboxModel) && (
          <div className="mb-4 p-3 rounded-xl bg-neutral-800/80 border border-neutral-700/80 space-y-1.5 text-xs">
            {node.netboxStatus && (
              <div className="flex items-center justify-between">
                <span className="text-neutral-400">NetBox Status:</span>
                {(() => {
                  const st =
                    NETBOX_STATUS_STYLES[(node.netboxStatus || 'active').toLowerCase()] ||
                    NETBOX_STATUS_STYLES.active;
                  return (
                    <span
                      className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-[11px] font-medium ${st.badge}`}
                    >
                      <span className={`w-1.5 h-1.5 rounded-full ${st.dot}`} />
                      {st.label}
                    </span>
                  );
                })()}
              </div>
            )}
            {node.netboxModel && (
              <div className="flex items-center justify-between">
                <span className="text-neutral-400">Device Model:</span>
                <span className="text-neutral-200 font-medium">{node.netboxModel}</span>
              </div>
            )}
            {node.netboxIp && (
              <div className="flex items-center justify-between">
                <span className="text-neutral-400">Primary IP:</span>
                <span className="text-amber-300 font-mono">{node.netboxIp}</span>
              </div>
            )}
            {node.netboxRack && (
              <div className="flex items-center justify-between">
                <span className="text-neutral-400">Rack Location:</span>
                <span className="text-neutral-200">{node.netboxRack}</span>
              </div>
            )}
          </div>
        )}

        {isAdmin ? (
          <form onSubmit={onSave} className="flex flex-col gap-4">
            <div>
              <label className="block text-xs font-medium text-neutral-400 mb-1">Name</label>
              <input
                type="text"
                autoFocus
                placeholder="Device Name"
                value={node.name || ''}
                onChange={(e) => onChange({ ...node, name: e.target.value })}
                className="w-full px-3 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-white focus:outline-none focus:border-blue-500"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-neutral-400 mb-1">
                Description (Hover Tooltip)
              </label>
              <textarea
                placeholder="Add device details, specs, or IP addresses..."
                value={node.description || ''}
                onChange={(e) => onChange({ ...node, description: e.target.value })}
                className="w-full px-3 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-white focus:outline-none focus:border-blue-500 min-h-[72px] resize-none"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-neutral-400 mb-1">
                External / NetBox URL
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  placeholder="https://..."
                  value={node.url || ''}
                  onChange={(e) => onChange({ ...node, url: e.target.value })}
                  className="flex-1 px-3 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-white focus:outline-none focus:border-blue-500"
                />
                {node.url && (
                  <button
                    type="button"
                    onClick={() =>
                      window.open(
                        node.url.startsWith('http') ? node.url : `https://${node.url}`,
                        '_blank'
                      )
                    }
                    className="px-3 py-2 bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 rounded-lg text-blue-400"
                    title="Open URL in new tab"
                  >
                    <ExternalLink className="w-4 h-4" />
                  </button>
                )}
              </div>
            </div>
            <div className="flex justify-between items-center mt-2 pt-4 border-t border-neutral-800">
              <button
                type="button"
                onClick={() => {
                  onDelete(node.id);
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
                  Save Changes
                </button>
              </div>
            </div>
          </form>
        ) : (
          <div className="space-y-3 text-xs">
            <div className="p-3.5 rounded-xl bg-neutral-800/60 border border-neutral-800 space-y-2">
              <div className="flex justify-between">
                <span className="text-neutral-400">Name</span>
                <span className="text-white font-semibold">{node.name}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-neutral-400">Type</span>
                <span className="text-neutral-200 uppercase">{node.type}</span>
              </div>
              {node.remoteSiteName && (
                <div className="flex justify-between">
                  <span className="text-neutral-400">Remote Site</span>
                  <span className="text-cyan-300 font-medium">{node.remoteSiteName}</span>
                </div>
              )}
            </div>

            {node.description && (
              <div className="p-3.5 rounded-xl bg-neutral-800/60 border border-neutral-800">
                <div className="text-neutral-500 mb-1">Description</div>
                <p className="text-neutral-200 leading-relaxed whitespace-pre-wrap">
                  {node.description}
                </p>
              </div>
            )}

            <div className="flex justify-between items-center pt-3 border-t border-neutral-800">
              <div className="flex gap-2">
                {node.url && (
                  <button
                    type="button"
                    onClick={() =>
                      window.open(
                        node.url.startsWith('http') ? node.url : `https://${node.url}`,
                        '_blank'
                      )
                    }
                    className="px-3 py-2 bg-blue-600/20 hover:bg-blue-600/30 text-blue-300 rounded-lg inline-flex items-center gap-1.5"
                  >
                    <ExternalLink className="w-3.5 h-3.5" /> Open URL
                  </button>
                )}
                {node.type === 'remote_peer' && (
                  <button
                    type="button"
                    onClick={() => {
                      const peer = node;
                      onClose();
                      onJumpToRemoteSite(peer);
                    }}
                    className="px-3 py-2 bg-cyan-600/20 hover:bg-cyan-600/30 text-cyan-300 rounded-lg inline-flex items-center gap-1.5"
                  >
                    <ArrowUpRight className="w-3.5 h-3.5" /> Jump to Site
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 bg-neutral-800 hover:bg-neutral-700 text-white rounded-lg"
              >
                Close
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
