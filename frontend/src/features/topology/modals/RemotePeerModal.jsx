import React from 'react';
import { ArrowUpRight, Trash2 } from 'lucide-react';
import { DEVICE_TYPES } from '../../../components/icons/DeviceIcons';

export default function RemotePeerModal({
  modalData,
  sites,
  nodes,
  activeSiteId,
  activeNodes,
  onChange,
  onSave,
  onDelete,
  onClose
}) {
  if (!modalData) return null;

  const otherSites = sites.filter((s) => s.id !== activeSiteId);
  const targetSiteDevices = modalData.remoteSiteId
    ? nodes.filter((n) => n.siteId === modalData.remoteSiteId && n.type !== 'remote_peer')
    : [];
  const localDevices = activeNodes.filter((n) => n.type !== 'remote_peer');

  return (
    <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-[105] p-4">
      <div className="bg-neutral-900 border border-neutral-800 p-6 rounded-2xl shadow-2xl w-full max-w-md">
        <div className="flex items-center gap-2.5 mb-1">
          <div className="p-1.5 rounded-lg bg-cyan-500/15 text-cyan-400">
            <ArrowUpRight className="w-5 h-5" />
          </div>
          <h3 className="text-lg font-semibold text-white">
            {modalData.isNew ? 'Add Inter-Site Remote Peer' : 'Edit Inter-Site Remote Peer'}
          </h3>
        </div>
        <p className="text-xs text-neutral-400 mb-4">
          Represent a device located in another site to draw links across sites.
        </p>

        <form onSubmit={onSave} className="flex flex-col gap-3.5">
          <div>
            <label className="block text-xs font-medium text-neutral-400 mb-1">Remote Site</label>
            {otherSites.length > 0 && (
              <select
                value={modalData.remoteSiteId}
                onChange={(e) => {
                  const selectedId = e.target.value;
                  const siteObj = otherSites.find((s) => s.id === selectedId);
                  const siteDevs = selectedId
                    ? nodes.filter((n) => n.siteId === selectedId && n.type !== 'remote_peer')
                    : [];
                  const firstDev = siteDevs[0] || null;
                  onChange({
                    ...modalData,
                    remoteSiteId: selectedId,
                    remoteSiteName: siteObj ? siteObj.name : modalData.remoteSiteName,
                    remoteNodeId: firstDev?.id || '',
                    name: firstDev ? firstDev.name : modalData.name,
                    remoteDeviceType: firstDev ? firstDev.type : modalData.remoteDeviceType
                  });
                }}
                className="w-full px-3 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-sm text-white"
              >
                {otherSites.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
                <option value="">-- Custom / External Site Name --</option>
              </select>
            )}

            {(!modalData.remoteSiteId || otherSites.length === 0) && (
              <input
                type="text"
                required
                placeholder="e.g., Disaster Recovery DC"
                value={modalData.remoteSiteName || ''}
                onChange={(e) => onChange({ ...modalData, remoteSiteName: e.target.value })}
                className="w-full mt-2 px-3 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-sm text-white"
              />
            )}
          </div>

          {targetSiteDevices.length > 0 && (
            <div>
              <label className="block text-xs font-medium text-neutral-400 mb-1">
                Target Device in {modalData.remoteSiteName}
              </label>
              <select
                value={modalData.remoteNodeId}
                onChange={(e) => {
                  const devObj = targetSiteDevices.find((d) => d.id === e.target.value);
                  onChange({
                    ...modalData,
                    remoteNodeId: e.target.value,
                    name: devObj ? devObj.name : modalData.name,
                    remoteDeviceType: devObj ? devObj.type : modalData.remoteDeviceType
                  });
                }}
                className="w-full px-3 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-sm text-white"
              >
                {targetSiteDevices.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
                <option value="">-- Custom Remote Device --</option>
              </select>
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-neutral-400 mb-1">
                Peer Device Name
              </label>
              <input
                type="text"
                required
                value={modalData.name || ''}
                onChange={(e) => onChange({ ...modalData, name: e.target.value })}
                className="w-full px-3 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-sm text-white"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-neutral-400 mb-1">Device Icon</label>
              <select
                value={modalData.remoteDeviceType || 'router'}
                onChange={(e) => onChange({ ...modalData, remoteDeviceType: e.target.value })}
                className="w-full px-3 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-sm text-white"
              >
                {DEVICE_TYPES.map((dt) => (
                  <option key={dt.type} value={dt.type}>
                    {dt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {modalData.isNew && localDevices.length > 0 && (
            <div className="p-3 rounded-xl bg-neutral-800/70 border border-neutral-700/80 space-y-2.5">
              <div>
                <label className="block text-xs font-medium text-neutral-300 mb-1">
                  Connect to Local Device (Optional)
                </label>
                <select
                  value={modalData.localAnchorNodeId || ''}
                  onChange={(e) => onChange({ ...modalData, localAnchorNodeId: e.target.value })}
                  className="w-full px-2.5 py-1.5 bg-neutral-900 border border-neutral-700 rounded-lg text-xs text-white"
                >
                  <option value="">-- Place peer without connecting yet --</option>
                  {localDevices.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </select>
              </div>

              {modalData.remoteSiteId && modalData.remoteNodeId && modalData.localAnchorNodeId && (
                <label className="flex items-center gap-2 text-xs text-cyan-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(modalData.createReciprocal)}
                    onChange={(e) =>
                      onChange({ ...modalData, createReciprocal: e.target.checked })
                    }
                    className="rounded accent-cyan-500"
                  />
                  <span>Also create return link inside "{modalData.remoteSiteName}"</span>
                </label>
              )}
            </div>
          )}

          <div className="flex justify-between items-center mt-2 pt-4 border-t border-neutral-800">
            {!modalData.isNew ? (
              <button
                type="button"
                onClick={() => {
                  onDelete(modalData.id);
                  onClose();
                }}
                className="px-3 py-2 text-sm bg-red-500/10 text-red-500 hover:bg-red-500/20 rounded-lg flex items-center gap-2"
              >
                <Trash2 className="w-4 h-4" /> Delete
              </button>
            ) : (
              <div />
            )}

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
                className="px-4 py-2 text-sm bg-cyan-600 hover:bg-cyan-500 text-white rounded-lg font-medium"
              >
                {modalData.isNew ? 'Add Peer' : 'Save Changes'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
