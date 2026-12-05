import React, { useState, useEffect } from 'react';
import { X, Trash2, Link as LinkIcon, Plus, Layers } from 'lucide-react';
import {
  CAPACITY_PRESETS,
  LINK_COLORS,
  API_BASE,
  TOKEN_STORAGE_KEY
} from '../../constants/topology';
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

function resolveEffectiveNbId(node, allNodes) {
  if (!node) return null;
  if (node.netboxDeviceId) return node.netboxDeviceId;
  if (node.type === 'remote_peer') {
    if (node.remoteNodeId) {
      const target = allNodes.find((item) => item.id === node.remoteNodeId);
      if (target?.netboxDeviceId) return target.netboxDeviceId;
    }
    const byName = allNodes.find(
      (item) =>
        item.type !== 'remote_peer' &&
        item.netboxDeviceId &&
        item.name?.trim().toLowerCase() === node.name?.trim().toLowerCase()
    );
    if (byName?.netboxDeviceId) return byName.netboxDeviceId;
  }
  return null;
}

function parseMemberList(rawStr) {
  return String(rawStr || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export default function LinkModal({
  link,
  nodes,
  isAdmin,
  onChange,
  onSave,
  onDelete,
  onClose
}) {
  const [srcInterfaces, setSrcInterfaces] = useState([]);
  const [dstInterfaces, setDstInterfaces] = useState([]);
  const [newSrcMember, setNewSrcMember] = useState('');
  const [newDstMember, setNewDstMember] = useState('');

  const srcNode = link ? nodes.find((n) => n.id === link.sourceId) : null;
  const dstNode = link ? nodes.find((n) => n.id === link.targetId) : null;
  const srcNbId = resolveEffectiveNbId(srcNode, nodes || []);
  const dstNbId = resolveEffectiveNbId(dstNode, nodes || []);

  useEffect(() => {
    if (!link || link.type !== 'port-channel') return;
    let cancelled = false;
    const token = localStorage.getItem(TOKEN_STORAGE_KEY);
    const headers = token ? { Authorization: `Bearer ${token}` } : {};

    if (srcNbId) {
      fetch(`${API_BASE}/netbox/devices/${srcNbId}/interfaces`, { headers })
        .then((r) => (r.ok ? r.json() : { interfaces: [] }))
        .then((d) => {
          if (!cancelled) setSrcInterfaces(Array.isArray(d.interfaces) ? d.interfaces : []);
        })
        .catch(() => {});
    } else {
      setSrcInterfaces([]);
    }

    if (dstNbId) {
      fetch(`${API_BASE}/netbox/devices/${dstNbId}/interfaces`, { headers })
        .then((r) => (r.ok ? r.json() : { interfaces: [] }))
        .then((d) => {
          if (!cancelled) setDstInterfaces(Array.isArray(d.interfaces) ? d.interfaces : []);
        })
        .catch(() => {});
    } else {
      setDstInterfaces([]);
    }

    return () => {
      cancelled = true;
    };
  }, [link?.id, link?.type, srcNbId, dstNbId]);

  if (!link) return null;

  const currentLineStyle = link.lineStyle || 'straight';
  const currentDashStyle = link.dashStyle || 'solid';
  const currentColor = link.color && LINK_COLORS[link.color] ? link.color : 'default';
  const bothNetbox = Boolean(srcNbId && dstNbId);
  const srcMembers = parseMemberList(link.sourceMemberPorts);
  const dstMembers = parseMemberList(link.targetMemberPorts);

  const addMemberPort = (side, portName) => {
    const clean = (portName || '').trim();
    if (!clean) return;
    const field = side === 'source' ? 'sourceMemberPorts' : 'targetMemberPorts';
    const currentList = side === 'source' ? srcMembers : dstMembers;
    if (currentList.some((p) => p.toLowerCase() === clean.toLowerCase())) return;
    onChange({ ...link, [field]: [...currentList, clean].join(', ') });
    if (side === 'source') setNewSrcMember('');
    else setNewDstMember('');
  };

  const removeMemberPort = (side, portName) => {
    const field = side === 'source' ? 'sourceMemberPorts' : 'targetMemberPorts';
    const currentList = side === 'source' ? srcMembers : dstMembers;
    onChange({ ...link, [field]: currentList.filter((p) => p !== portName).join(', ') });
  };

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
                  onClick={() => {
                    const initSrc =
                      link.sourceMemberPorts ||
                      (link.sourcePort && link.sourcePort.includes(',') ? link.sourcePort : '');
                    const initDst =
                      link.targetMemberPorts ||
                      (link.targetPort && link.targetPort.includes(',') ? link.targetPort : '');
                    onChange({
                      ...link,
                      type: 'port-channel',
                      label: link.label || 'Po1',
                      sourceMemberPorts: initSrc,
                      targetMemberPorts: initDst
                    });
                  }}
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
                netboxDeviceId={srcNbId}
                autoFocus={!srcNbId}
                onChangePort={(val) => onChange({ ...link, sourcePort: val })}
                onSelectInterfaceMeta={(iface) => handleInterfaceMeta('source', iface)}
              />
              <PortSelectInput
                label={`${dstNode?.name || 'Target'} Port`}
                placeholder="e.g., Eth1/1"
                value={link.targetPort || ''}
                netboxDeviceId={dstNbId}
                dropdownAlign="right"
                onChangePort={(val) => onChange({ ...link, targetPort: val })}
                onSelectInterfaceMeta={(iface) => handleInterfaceMeta('target', iface)}
              />
            </div>

            {link.type === 'port-channel' && (
              <div className="p-3.5 rounded-xl bg-teal-950/20 border border-teal-500/30 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-teal-300 flex items-center gap-1.5">
                    <Layers className="w-3.5 h-3.5 text-teal-400" />
                    <span>Port-Channel Member Ports (LAG)</span>
                  </span>
                  <span className="text-[10px] font-mono text-teal-200/80 bg-teal-500/15 px-2 py-0.5 rounded-full">
                    {Math.max(srcMembers.length, dstMembers.length)} member(s)
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <label className="block text-[11px] font-medium text-neutral-300 truncate">
                      {srcNode?.name || 'Source'} Members
                    </label>
                    {srcInterfaces.length > 0 && (
                      <select
                        value=""
                        onChange={(e) => {
                          if (e.target.value) addMemberPort('source', e.target.value);
                        }}
                        className="w-full px-2.5 py-1.5 bg-neutral-900 border border-neutral-700 rounded-lg text-xs text-white focus:outline-none focus:border-teal-500"
                      >
                        <option value="">+ Select NetBox port...</option>
                        {srcInterfaces
                          .filter((ifc) => !ifc.isLag && !srcMembers.includes(ifc.name))
                          .map((ifc) => (
                            <option key={ifc.id} value={ifc.name}>
                              {ifc.name} {ifc.speedLabel ? `(${ifc.speedLabel})` : ''}
                            </option>
                          ))}
                      </select>
                    )}
                    <div className="flex gap-1">
                      <input
                        type="text"
                        placeholder="e.g., Gi1/0/1"
                        value={newSrcMember}
                        onChange={(e) => setNewSrcMember(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            addMemberPort('source', newSrcMember);
                          }
                        }}
                        className="flex-1 min-w-0 px-2.5 py-1 bg-neutral-900 border border-neutral-700 rounded-lg text-xs text-white font-mono focus:outline-none focus:border-teal-500"
                      />
                      <button
                        type="button"
                        onClick={() => addMemberPort('source', newSrcMember)}
                        className="px-2 py-1 bg-teal-600/30 hover:bg-teal-600/50 border border-teal-500/40 text-teal-200 rounded-lg text-xs"
                        title="Add Source Member Port"
                      >
                        <Plus className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <div className="flex flex-wrap gap-1 pt-0.5 min-h-[22px]">
                      {srcMembers.length === 0 ? (
                        <span className="text-[10px] text-neutral-500">No member ports added</span>
                      ) : (
                        srcMembers.map((p) => (
                          <span
                            key={p}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-neutral-800 border border-teal-500/35 text-[11px] font-mono text-amber-300"
                          >
                            <span>{p}</span>
                            <button
                              type="button"
                              onClick={() => removeMemberPort('source', p)}
                              className="text-neutral-400 hover:text-red-400"
                            >
                              <X className="w-2.5 h-2.5" />
                            </button>
                          </span>
                        ))
                      )}
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label className="block text-[11px] font-medium text-neutral-300 truncate">
                      {dstNode?.name || 'Target'} Members
                    </label>
                    {dstInterfaces.length > 0 && (
                      <select
                        value=""
                        onChange={(e) => {
                          if (e.target.value) addMemberPort('target', e.target.value);
                        }}
                        className="w-full px-2.5 py-1.5 bg-neutral-900 border border-neutral-700 rounded-lg text-xs text-white focus:outline-none focus:border-teal-500"
                      >
                        <option value="">+ Select NetBox port...</option>
                        {dstInterfaces
                          .filter((ifc) => !ifc.isLag && !dstMembers.includes(ifc.name))
                          .map((ifc) => (
                            <option key={ifc.id} value={ifc.name}>
                              {ifc.name} {ifc.speedLabel ? `(${ifc.speedLabel})` : ''}
                            </option>
                          ))}
                      </select>
                    )}
                    <div className="flex gap-1">
                      <input
                        type="text"
                        placeholder="e.g., Eth1/1"
                        value={newDstMember}
                        onChange={(e) => setNewDstMember(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            addMemberPort('target', newDstMember);
                          }
                        }}
                        className="flex-1 min-w-0 px-2.5 py-1 bg-neutral-900 border border-neutral-700 rounded-lg text-xs text-white font-mono focus:outline-none focus:border-teal-500"
                      />
                      <button
                        type="button"
                        onClick={() => addMemberPort('target', newDstMember)}
                        className="px-2 py-1 bg-teal-600/30 hover:bg-teal-600/50 border border-teal-500/40 text-teal-200 rounded-lg text-xs"
                        title="Add Target Member Port"
                      >
                        <Plus className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <div className="flex flex-wrap gap-1 pt-0.5 min-h-[22px]">
                      {dstMembers.length === 0 ? (
                        <span className="text-[10px] text-neutral-500">No member ports added</span>
                      ) : (
                        dstMembers.map((p) => (
                          <span
                            key={p}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-neutral-800 border border-teal-500/35 text-[11px] font-mono text-amber-300"
                          >
                            <span>{p}</span>
                            <button
                              type="button"
                              onClick={() => removeMemberPort('target', p)}
                              className="text-neutral-400 hover:text-red-400"
                            >
                              <X className="w-2.5 h-2.5" />
                            </button>
                          </span>
                        ))
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}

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
              {link.type === 'port-channel' && (link.sourceMemberPorts || link.targetMemberPorts) && (
                <div className="pt-1.5 border-t border-neutral-700/70 space-y-1">
                  <div className="text-[11px] text-teal-300 font-medium">Member Ports</div>
                  {link.sourceMemberPorts && (
                    <div className="flex justify-between gap-2">
                      <span className="text-neutral-400">{srcNode?.name || 'Source'}:</span>
                      <span className="text-amber-200 font-mono text-right">{link.sourceMemberPorts}</span>
                    </div>
                  )}
                  {link.targetMemberPorts && (
                    <div className="flex justify-between gap-2">
                      <span className="text-neutral-400">{dstNode?.name || 'Target'}:</span>
                      <span className="text-amber-200 font-mono text-right">{link.targetMemberPorts}</span>
                    </div>
                  )}
                </div>
              )}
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
