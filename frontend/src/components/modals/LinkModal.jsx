import React from 'react';
import { X, Trash2, Link as LinkIcon } from 'lucide-react';
import { CAPACITY_PRESETS, LINK_COLORS } from '../../constants/topology';
import { PortChannelToolIcon } from '../icons/DeviceIcons';
import PortSelectInput from './PortSelectInput';
import { parseBandwidthToMbps } from '../../utils/bandwidth';

const LINE_STYLE_OPTIONS = [
  {
    value: 'straight',
    label: 'Straight',
    icon: (
      <svg viewBox="0 0 24 14" className="w-4 h-3.5" fill="none" stroke="currentColor" strokeWidth="2">
        <line x1="2" y1="7" x2="22" y2="7" strokeLinecap="round" />
      </svg>
    )
  },
  {
    value: 'curved',
    label: 'Curved',
    icon: (
      <svg viewBox="0 0 24 14" className="w-4 h-3.5" fill="none" stroke="currentColor" strokeWidth="2">
        <path d="M 2 11 Q 12 1 22 11" strokeLinecap="round" />
      </svg>
    )
  },
  {
    value: 'orthogonal',
    label: '90° Ortho',
    icon: (
      <svg viewBox="0 0 24 14" className="w-4 h-3.5" fill="none" stroke="currentColor" strokeWidth="2">
        <path d="M 2 11 L 12 11 L 12 3 L 22 3" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  }
];

const DASH_STYLE_OPTIONS = [
  { value: 'solid', label: 'Solid', dashArray: 'none' },
  { value: 'dashed', label: 'Dashed (Failover)', dashArray: '5,3' },
  { value: 'dotted', label: 'Dotted', dashArray: '1.5,3' }
];

export default function LinkModal({
  link,
  nodes,
  isAdmin,
  onChange,
  onSave,
  onDelete,
  onClose
}) {
  if (!link) return null;

  const srcNode = nodes.find((n) => n.id === link.sourceId);
  const dstNode = nodes.find((n) => n.id === link.targetId);
  const currentLineStyle = link.lineStyle || 'straight';
  const currentDashStyle = link.dashStyle || 'solid';
  const currentColor = link.color && LINK_COLORS[link.color] ? link.color : 'default';
  const bothNetbox = Boolean(srcNode?.netboxDeviceId && dstNode?.netboxDeviceId);

  const handleInterfaceMeta = (side, iface) => {
    const updates = {
      [side === 'source' ? 'sourcePort' : 'targetPort']: iface.name
    };
    if (!link.capacity && iface.speedLabel) {
      updates.capacity = iface.speedLabel;
    }
    onChange({ ...link, ...updates });
  };

  return (
    <div className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-[100] p-4">
      <div className="bg-neutral-900 border border-neutral-800 p-6 rounded-2xl shadow-2xl w-full max-w-md max-h-[92vh] overflow-y-auto">
        <div className="flex items-center justify-between mb-1">
          <h3 className="text-lg font-semibold text-white">
            {isAdmin ? 'Link Properties' : 'Link Details (Read-Only)'}
          </h3>
          <button onClick={onClose} className="text-neutral-400 hover:text-white">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="flex items-center justify-between gap-2 mb-4">
          <p className="text-xs text-neutral-400 truncate">
            {srcNode?.name || 'Source'} ↔ {dstNode?.name || 'Target'}
          </p>
          {bothNetbox && (
            <span
              className={`px-2 py-0.5 text-[10px] font-medium rounded-full border shrink-0 ${
                link.netboxCableId
                  ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                  : 'bg-cyan-500/15 text-cyan-300 border-cyan-500/35'
              }`}
            >
              {link.netboxCableId ? `NetBox Cable #${link.netboxCableId}` : 'NetBox Auto-Sync'}
            </span>
          )}
        </div>

        {isAdmin ? (
          <form onSubmit={onSave} className="flex flex-col gap-3.5">
            <div>
              <label className="block text-xs font-medium text-neutral-400 mb-1.5">
                Connection Type
              </label>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => onChange({ ...link, type: 'standard' })}
                  className={`flex items-center justify-center gap-2 py-2 px-3 rounded-lg border text-xs font-medium transition-colors ${
                    (link.type || 'standard') === 'standard'
                      ? 'bg-blue-600/20 border-blue-500 text-blue-300'
                      : 'bg-neutral-800 border-neutral-700 text-neutral-400 hover:text-white'
                  }`}
                >
                  <LinkIcon className="w-3.5 h-3.5" /> Standard Link
                </button>
                <button
                  type="button"
                  onClick={() =>
                    onChange({ ...link, type: 'port-channel', label: link.label || 'Po1' })
                  }
                  className={`flex items-center justify-center gap-2 py-2 px-3 rounded-lg border text-xs font-medium transition-colors ${
                    link.type === 'port-channel'
                      ? 'bg-teal-600/20 border-teal-500 text-teal-300'
                      : 'bg-neutral-800 border-neutral-700 text-neutral-400 hover:text-white'
                  }`}
                >
                  <PortChannelToolIcon /> Port-Channel
                </button>
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-neutral-400 mb-1.5">
                Routing Geometry
              </label>
              <div className="grid grid-cols-3 gap-2">
                {LINE_STYLE_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => onChange({ ...link, lineStyle: opt.value })}
                    className={`flex items-center justify-center gap-1.5 py-2 px-2.5 rounded-lg border text-xs font-medium transition-colors ${
                      currentLineStyle === opt.value
                        ? 'bg-blue-600/20 border-blue-500 text-blue-300'
                        : 'bg-neutral-800 border-neutral-700 text-neutral-400 hover:text-white'
                    }`}
                  >
                    {opt.icon}
                    <span>{opt.label}</span>
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-neutral-400 mb-1.5">
                Line Pattern (Primary / Failover)
              </label>
              <div className="grid grid-cols-3 gap-2">
                {DASH_STYLE_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => onChange({ ...link, dashStyle: opt.value })}
                    className={`flex items-center justify-center gap-1.5 py-2 px-2 rounded-lg border text-xs font-medium transition-colors ${
                      currentDashStyle === opt.value
                        ? 'bg-blue-600/20 border-blue-500 text-blue-300'
                        : 'bg-neutral-800 border-neutral-700 text-neutral-400 hover:text-white'
                    }`}
                  >
                    <svg viewBox="0 0 24 8" className="w-5 h-2 shrink-0" fill="none" stroke="currentColor" strokeWidth="2">
                      <line
                        x1="1"
                        y1="4"
                        x2="23"
                        y2="4"
                        strokeDasharray={opt.dashArray === 'none' ? undefined : opt.dashArray}
                      />
                    </svg>
                    <span className="truncate">{opt.label}</span>
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-neutral-400 mb-1.5">
                Link Color
              </label>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
                {Object.entries(LINK_COLORS).map(([key, item]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => onChange({ ...link, color: key === 'default' ? '' : key })}
                    className={`flex items-center gap-2 px-2.5 py-1.5 rounded-lg border text-xs font-medium transition-colors ${
                      currentColor === key
                        ? 'bg-neutral-800 border-blue-500 text-white'
                        : 'bg-neutral-800/50 border-neutral-700 text-neutral-400 hover:text-neutral-200'
                    }`}
                  >
                    <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${item.swatch}`} />
                    <span className="truncate">{item.label}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <PortSelectInput
                label={`${srcNode?.name || 'Source'} Port`}
                placeholder="e.g., Gi1/0/1"
                value={link.sourcePort || ''}
                netboxDeviceId={srcNode?.netboxDeviceId}
                autoFocus={!srcNode?.netboxDeviceId}
                onChangePort={(val) => onChange({ ...link, sourcePort: val })}
                onSelectInterfaceMeta={(iface) => handleInterfaceMeta('source', iface)}
              />
              <PortSelectInput
                label={`${dstNode?.name || 'Target'} Port`}
                placeholder="e.g., Eth1/1"
                value={link.targetPort || ''}
                netboxDeviceId={dstNode?.netboxDeviceId}
                dropdownAlign="right"
                onChangePort={(val) => onChange({ ...link, targetPort: val })}
                onSelectInterfaceMeta={(iface) => handleInterfaceMeta('target', iface)}
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-neutral-400 mb-1">
                Link Capacity / Speed
              </label>
              <input
                type="text"
                placeholder="e.g., 10G, 40G, 100G"
                value={link.capacity || ''}
                onChange={(e) => onChange({ ...link, capacity: e.target.value })}
                className="w-full px-3 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-white text-sm focus:outline-none focus:border-blue-500"
              />
              <div className="flex flex-wrap gap-1.5 mt-2">
                {CAPACITY_PRESETS.map((speed) => (
                  <button
                    key={speed}
                    type="button"
                    onClick={() => onChange({ ...link, capacity: speed })}
                    className={`px-2 py-0.5 text-[11px] rounded border ${
                      link.capacity === speed
                        ? 'bg-blue-600/30 border-blue-500 text-blue-300'
                        : 'bg-neutral-800 border-neutral-700 text-neutral-400 hover:text-white'
                    }`}
                  >
                    {speed}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-xs font-medium text-neutral-400">
                  Used Bandwidth / Current Traffic (Optional)
                </label>
                {(() => {
                  const capM = parseBandwidthToMbps(link.capacity);
                  const usedM = parseBandwidthToMbps(link.usedBandwidth);
                  if (capM > 0 && usedM > 0) {
                    const pct = Math.round((usedM / capM) * 1000) / 10;
                    return (
                      <span className="text-[11px] font-mono text-cyan-300 font-semibold">
                        {pct}% utilized
                      </span>
                    );
                  }
                  return null;
                })()}
              </div>
              <input
                type="text"
                placeholder="e.g., 2.5G, 450M"
                value={link.usedBandwidth || ''}
                onChange={(e) => onChange({ ...link, usedBandwidth: e.target.value })}
                className="w-full px-3 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-white text-sm focus:outline-none focus:border-cyan-500"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-neutral-400 mb-1">
                {link.type === 'port-channel' ? 'Port-Channel ID / Label' : 'Link Label / Note'}
              </label>
              <input
                type="text"
                placeholder={link.type === 'port-channel' ? 'e.g., Po1' : 'e.g., Trunk, Backup WAN'}
                value={link.label || ''}
                onChange={(e) => onChange({ ...link, label: e.target.value })}
                className="w-full px-3 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-white text-sm focus:outline-none focus:border-blue-500"
              />
            </div>

            <div className="flex justify-between items-center mt-2 pt-4 border-t border-neutral-800">
              <button
                type="button"
                onClick={() => {
                  onDelete(link.id);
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
                  Save Link
                </button>
              </div>
            </div>
          </form>
        ) : (
          <div className="space-y-3 text-xs">
            <div className="p-3.5 rounded-xl bg-neutral-800/60 border border-neutral-800 space-y-2">
              <div className="flex justify-between">
                <span className="text-neutral-400">Type</span>
                <span className="text-teal-300 font-medium uppercase">
                  {link.type || 'standard'}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-neutral-400">Style & Pattern</span>
                <span className="text-neutral-200 capitalize">
                  {currentLineStyle} • {currentDashStyle}
                </span>
              </div>
              <div className="flex justify-between items-center">
                <span className="text-neutral-400">Color</span>
                <span className="inline-flex items-center gap-1.5 text-neutral-200">
                  <span className={`w-2.5 h-2.5 rounded-full ${LINK_COLORS[currentColor].swatch}`} />
                  {LINK_COLORS[currentColor].label}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-neutral-400">{srcNode?.name || 'Source'} Port</span>
                <span className="text-amber-300 font-mono">{link.sourcePort || '—'}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-neutral-400">{dstNode?.name || 'Target'} Port</span>
                <span className="text-amber-300 font-mono">{link.targetPort || '—'}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-neutral-400">Capacity</span>
                <span className="text-blue-300 font-semibold">{link.capacity || '—'}</span>
              </div>
              {link.usedBandwidth && (
                <div className="flex justify-between">
                  <span className="text-neutral-400">Used Bandwidth</span>
                  <span className="text-cyan-300 font-semibold">{link.usedBandwidth}</span>
                </div>
              )}
              {link.label && (
                <div className="flex justify-between">
                  <span className="text-neutral-400">Label</span>
                  <span className="text-white">{link.label}</span>
                </div>
              )}
            </div>
            <div className="flex justify-end pt-2">
              <button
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
