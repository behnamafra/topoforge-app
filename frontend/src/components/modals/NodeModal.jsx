import React, { useState, useEffect, useMemo } from 'react';
import {
  X,
  Trash2,
  ExternalLink,
  ArrowUpRight,
  Server,
  Terminal,
  RefreshCw,
  Loader2,
  Search,
  ShieldCheck,
  AlertTriangle,
  CheckCircle2,
  Router,
  Layers,
  Network,
  Cpu,
  Shield,
  HardDrive,
  Cloud,
  Monitor
} from 'lucide-react';
import { API_BASE, TOKEN_STORAGE_KEY, NETBOX_STATUS_STYLES } from '../../constants/topology';

const DEVICE_ICON_OPTIONS = [
  { value: 'router', label: 'Router', Icon: Router },
  { value: 'switch_l3', label: 'Switch L3', Icon: Layers },
  { value: 'switch_l2', label: 'Switch L2', Icon: Network },
  { value: 'fex', label: 'FEX', Icon: Cpu },
  { value: 'firewall', label: 'Firewall', Icon: Shield },
  { value: 'server', label: 'Server', Icon: HardDrive },
  { value: 'cloud', label: 'Cloud', Icon: Cloud },
  { value: 'pc', label: 'End Device', Icon: Monitor }
];

let cachedNetboxMetadata = null;

function matchDefaultRole(roles, nodeType) {
  if (!Array.isArray(roles) || roles.length === 0) return '';
  const patternsByType = {
    firewall: [/firewall|\bfw\b|security|forti|palo|asa|srx/i],
    router: [/router|\brtr\b|wan|edge|border|bgp/i],
    switch_l3: [/core|spine|l3|layer.?3|dist/i],
    switch_l2: [/switch|\bsw\b|access|leaf|tor/i],
    fex: [/\bfex\b|fabric.?extender|nexus.?2/i],
    server: [/server|\bsrv\b|host|compute|hypervisor|storage/i],
    cloud: [/cloud|\bisp\b|wan|internet/i],
    pc: [/\bpc\b|workstation|client|endpoint|user/i]
  };

  const patterns = patternsByType[nodeType] || [];
  for (const regex of patterns) {
    const found = roles.find((r) => regex.test(`${r.name} ${r.slug}`));
    if (found) return String(found.id);
  }
  return String(roles[0].id);
}

export default function NodeModal({
  node,
  nodes = [],
  activeSite,
  netboxConfig,
  isAdmin,
  onChange,
  onSave,
  onDelete,
  onJumpToRemoteSite,
  onOpenWebSsh,
  onClose
}) {
  const isNew = Boolean(node?.isNew);
  const isNetboxConfigured = Boolean(netboxConfig?.url && netboxConfig?.hasToken);
  const canRegisterNetbox = isAdmin && isNew && node?.type !== 'remote_peer' && isNetboxConfigured;

  const [registerInNetbox, setRegisterInNetbox] = useState(false);
  const [nbMetadata, setNbMetadata] = useState(cachedNetboxMetadata);
  const [nbLoading, setNbLoading] = useState(false);
  const [nbError, setNbError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const [nbSiteId, setNbSiteId] = useState('');
  const [nbRoleId, setNbRoleId] = useState('');
  const [nbDeviceTypeId, setNbDeviceTypeId] = useState('');
  const [nbRackId, setNbRackId] = useState('');
  const [nbRackPosition, setNbRackPosition] = useState('');
  const [nbRackFace, setNbRackFace] = useState('front');
  const [nbStatus, setNbStatus] = useState('active');
  const [deviceTypeFilter, setDeviceTypeFilter] = useState('');

  // Live duplicate name validation state (local topology + NetBox)
  const [nbNameCheck, setNbNameCheck] = useState({
    checking: false,
    duplicateMessage: '',
    verifiedAvailable: false
  });

  const fetchMetadata = async (forceRefresh = false) => {
    if (!forceRefresh && cachedNetboxMetadata) {
      setNbMetadata(cachedNetboxMetadata);
      setNbError('');
      return cachedNetboxMetadata;
    }

    setNbLoading(true);
    setNbError('');
    try {
      const token = localStorage.getItem(TOKEN_STORAGE_KEY);
      const query = forceRefresh ? '?refresh=1' : '';
      const res = await fetch(`${API_BASE}/netbox/metadata${query}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to load NetBox metadata');
      }
      cachedNetboxMetadata = data;
      setNbMetadata(data);
      return data;
    } catch (err) {
      setNbError(err.message || 'Unable to connect to NetBox');
      return null;
    } finally {
      setNbLoading(false);
    }
  };

  // Initialize NetBox registration defaults when opening Add Device modal
  useEffect(() => {
    if (!node || !isNew) {
      setRegisterInNetbox(false);
      setSubmitting(false);
      return;
    }

    setDeviceTypeFilter('');
    setNbRackId('');
    setNbRackPosition('');
    setNbStatus('active');
    setSubmitting(false);

    if (canRegisterNetbox) {
      setRegisterInNetbox(Boolean(activeSite?.netboxSiteId));
      fetchMetadata(false);
    } else {
      setRegisterInNetbox(false);
    }
  }, [node?.isNew, node?.type, canRegisterNetbox, activeSite?.id]);

  // Apply smart defaults once NetBox metadata is loaded
  useEffect(() => {
    if (!isNew || !nbMetadata) return;

    const sitesList = nbMetadata.sites || [];
    const rolesList = nbMetadata.roles || [];
    const typesList = nbMetadata.deviceTypes || [];

    if (!nbSiteId && sitesList.length > 0) {
      const matchedSite =
        sitesList.find(
          (s) =>
            (activeSite?.netboxSiteId && Number(s.id) === Number(activeSite.netboxSiteId)) ||
            (activeSite?.netboxSiteSlug && s.slug === activeSite.netboxSiteSlug) ||
            (activeSite?.name && s.name.toLowerCase() === activeSite.name.toLowerCase())
        ) || sitesList[0];
      setNbSiteId(String(matchedSite.id));
    }

    if (!nbRoleId && rolesList.length > 0) {
      setNbRoleId(matchDefaultRole(rolesList, node?.type));
    }

    if (!nbDeviceTypeId && typesList.length > 0) {
      setNbDeviceTypeId(String(typesList[0].id));
    }
  }, [isNew, nbMetadata, activeSite, node?.type]);

  // Instant local topology duplicate name check
  const localDuplicateError = useMemo(() => {
    if (!node || !isAdmin) return '';
    const trimmed = (node.name || '').trim().toLowerCase();
    if (!trimmed) return '';

    const targetSiteId = node.siteId || activeSite?.id;
    const dupInSameSite = nodes.find(
      (n) =>
        n.id !== node.id &&
        n.siteId === targetSiteId &&
        (n.name || '').trim().toLowerCase() === trimmed
    );
    if (dupInSameSite) {
      return `Duplicate name: "${dupInSameSite.name}" already exists in this site topology.`;
    }
    return '';
  }, [node?.id, node?.name, node?.siteId, nodes, activeSite?.id, isAdmin]);

  // Debounced live NetBox duplicate hostname check before submission
  useEffect(() => {
    if (!node || !isAdmin || !isNew || node.type === 'remote_peer' || !isNetboxConfigured) {
      setNbNameCheck({ checking: false, duplicateMessage: '', verifiedAvailable: false });
      return;
    }

    const trimmed = (node.name || '').trim();
    if (!trimmed || localDuplicateError) {
      setNbNameCheck({ checking: false, duplicateMessage: '', verifiedAvailable: false });
      return;
    }

    let cancelled = false;
    setNbNameCheck((prev) => ({
      checking: true,
      duplicateMessage: prev.duplicateMessage,
      verifiedAvailable: false
    }));

    const timer = setTimeout(async () => {
      try {
        const token = localStorage.getItem(TOKEN_STORAGE_KEY);
        const siteParam = nbSiteId || activeSite?.netboxSiteId || '';
        const params = new URLSearchParams({ name: trimmed });
        if (siteParam) params.set('site_id', String(siteParam));

        const res = await fetch(`${API_BASE}/netbox/check-device-name?${params.toString()}`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {}
        });
        const data = await res.json();
        if (cancelled) return;

        if (res.ok && data.exists && Array.isArray(data.matches) && data.matches.length > 0) {
          const first = data.matches[0];
          setNbNameCheck({
            checking: false,
            duplicateMessage: `Duplicate name: "${first.name}" already exists in NetBox (Site: ${first.siteName}, ID #${first.id}).`,
            verifiedAvailable: false
          });
        } else {
          setNbNameCheck({
            checking: false,
            duplicateMessage: '',
            verifiedAvailable: Boolean(res.ok)
          });
        }
      } catch (_) {
        if (!cancelled) {
          setNbNameCheck({ checking: false, duplicateMessage: '', verifiedAvailable: false });
        }
      }
    }, 280);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    node?.isNew,
    node?.name,
    node?.type,
    nbSiteId,
    activeSite?.netboxSiteId,
    isAdmin,
    isNew,
    isNetboxConfigured,
    localDuplicateError
  ]);

  const filteredDeviceTypes = useMemo(() => {
    const all = nbMetadata?.deviceTypes || [];
    const q = deviceTypeFilter.trim().toLowerCase();
    if (!q) return all;
    return all.filter(
      (dt) =>
        dt.display.toLowerCase().includes(q) ||
        dt.model.toLowerCase().includes(q) ||
        dt.manufacturer.toLowerCase().includes(q)
    );
  }, [nbMetadata, deviceTypeFilter]);

  useEffect(() => {
    if (filteredDeviceTypes.length === 0) return;
    const stillVisible = filteredDeviceTypes.some((dt) => String(dt.id) === String(nbDeviceTypeId));
    if (!stillVisible) {
      setNbDeviceTypeId(String(filteredDeviceTypes[0].id));
    }
  }, [filteredDeviceTypes]);

  const siteRacks = useMemo(() => {
    const all = nbMetadata?.racks || [];
    if (!nbSiteId) return all;
    return all.filter((rk) => !rk.siteId || String(rk.siteId) === String(nbSiteId));
  }, [nbMetadata, nbSiteId]);

  const selectedRackObj = useMemo(() => (nbRackId ? siteRacks.find((rk) => String(rk.id) === String(nbRackId)) || null : null), [siteRacks, nbRackId]);
  const selectedDeviceTypeObj = useMemo(() => (nbDeviceTypeId ? (nbMetadata?.deviceTypes || []).find((dt) => String(dt.id) === String(nbDeviceTypeId)) || null : null), [nbMetadata, nbDeviceTypeId]);

  if (!node) return null;

  const duplicateErrorMessage = localDuplicateError || nbNameCheck.duplicateMessage;
  const isDuplicateBlocked = Boolean(duplicateErrorMessage);
  const isCheckingName = Boolean(isNew && nbNameCheck.checking);
  const isNameEmpty = !(node.name || '').trim();

  const handleFormSubmit = async (e) => {
    e.preventDefault();
    if (submitting || isDuplicateBlocked || isCheckingName || isNameEmpty) return;

    let netboxPayload = null;
    if (isNew && registerInNetbox) {
      netboxPayload = {
        enabled: true,
        netboxSiteId: nbSiteId ? Number(nbSiteId) : null,
        roleId: nbRoleId ? Number(nbRoleId) : null,
        deviceTypeId: nbDeviceTypeId ? Number(nbDeviceTypeId) : null,
        rackId: nbRackId ? Number(nbRackId) : null,
        position: nbRackId && nbRackPosition ? Number(nbRackPosition) : null,
        face: nbRackId && nbRackPosition ? (nbRackFace || 'front') : null,
        status: nbStatus || 'active'
      };
    }

    setSubmitting(true);
    try {
      await onSave(e, netboxPayload);
      if (isNew && registerInNetbox) cachedNetboxMetadata = null;
    } finally {
      setSubmitting(false);
    }
  };

  const isNetboxFormIncomplete =
    isNew && registerInNetbox && (!nbSiteId || !nbRoleId || !nbDeviceTypeId || nbLoading);

  return (
    <div className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-[100] p-4">
      <div className="bg-neutral-900 border border-neutral-800 p-6 rounded-2xl shadow-2xl w-full max-w-md max-h-[92vh] overflow-y-auto">
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-lg font-semibold text-white">
            {!isAdmin ? 'Device Details (Read-Only)' : isNew ? 'Add Device' : 'Edit Device'}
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
          <form onSubmit={handleFormSubmit} className="flex flex-col gap-3.5">
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-xs font-medium text-neutral-400">
                  Device Name (Hostname)
                </label>
                {isNew && !isNameEmpty && (
                  <span className="text-[11px] flex items-center gap-1">
                    {isCheckingName ? (
                      <span className="text-neutral-400 inline-flex items-center gap-1">
                        <Loader2 className="w-3 h-3 animate-spin" /> Checking...
                      </span>
                    ) : isDuplicateBlocked ? (
                      <span className="text-red-400 font-medium inline-flex items-center gap-1">
                        <AlertTriangle className="w-3 h-3" /> Duplicate
                      </span>
                    ) : nbNameCheck.verifiedAvailable ? (
                      <span className="text-emerald-400 inline-flex items-center gap-1">
                        <CheckCircle2 className="w-3 h-3" /> Unique
                      </span>
                    ) : null}
                  </span>
                )}
              </div>

              <input
                type="text"
                autoFocus
                required
                placeholder="e.g., Core-SW-01"
                value={node.name || ''}
                onChange={(e) => onChange({ ...node, name: e.target.value })}
                className={`w-full px-3 py-2 bg-neutral-800 border rounded-lg text-white text-sm focus:outline-none ${
                  isDuplicateBlocked
                    ? 'border-red-500 focus:border-red-500 bg-red-950/20'
                    : 'border-neutral-700 focus:border-blue-500'
                }`}
              />

              {isDuplicateBlocked && (
                <div className="mt-1.5 px-2.5 py-2 rounded-lg bg-red-500/15 border border-red-500/40 text-red-300 text-xs flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                  <span>{duplicateErrorMessage}</span>
                </div>
              )}
            </div>

            {node.type !== 'remote_peer' && (
              <div>
                <label className="block text-xs font-medium text-neutral-400 mb-1.5">
                  Device Icon
                </label>
                <div className="grid grid-cols-4 gap-1.5">
                  {DEVICE_ICON_OPTIONS.map(({ value, label, Icon }) => {
                    const selected = (node.type || 'switch_l2') === value;
                    return (
                      <button
                        key={value}
                        type="button"
                        onClick={() => {
                          onChange({ ...node, type: value });
                          if (isNew && nbMetadata?.roles?.length > 0) {
                            setNbRoleId(matchDefaultRole(nbMetadata.roles, value));
                          }
                        }}
                        className={`flex flex-col items-center justify-center gap-1 py-2 px-1 rounded-lg border text-[10.5px] font-medium transition-colors ${
                          selected
                            ? 'bg-blue-600/20 border-blue-500 text-blue-200'
                            : 'bg-neutral-800/80 border-neutral-700/80 text-neutral-400 hover:text-neutral-200 hover:border-neutral-600'
                        }`}
                      >
                        <Icon className={`w-3.5 h-3.5 ${selected ? 'text-blue-400' : 'text-neutral-400'}`} />
                        <span className="truncate max-w-full">{label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {canRegisterNetbox && (
              <div className="rounded-xl border border-cyan-500/30 bg-cyan-950/15 p-3 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <label className="flex items-center gap-2 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={registerInNetbox}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setRegisterInNetbox(checked);
                        if (checked && !nbMetadata) {
                          fetchMetadata(false);
                        }
                      }}
                      className="w-4 h-4 rounded border-neutral-600 bg-neutral-800 text-cyan-500 focus:ring-cyan-500"
                    />
                    <span className="text-xs font-semibold text-cyan-200 flex items-center gap-1.5">
                      <Server className="w-3.5 h-3.5 text-cyan-400" />
                      Register in NetBox
                    </span>
                  </label>

                  {registerInNetbox && (
                    <button
                      type="button"
                      onClick={() => fetchMetadata(true)}
                      disabled={nbLoading}
                      title="Refresh Sites, Roles & Device Types from NetBox"
                      className="text-neutral-400 hover:text-cyan-300 p-1 transition-colors"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${nbLoading ? 'animate-spin text-cyan-400' : ''}`} />
                    </button>
                  )}
                </div>

                {registerInNetbox && (
                  <>
                    {nbLoading && !nbMetadata ? (
                      <div className="flex items-center gap-2 text-xs text-cyan-300 py-2">
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>Loading Sites, Roles & Device Types from NetBox...</span>
                      </div>
                    ) : nbError ? (
                      <div className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-lg p-2">
                        {nbError}
                      </div>
                    ) : (
                      <div className="space-y-2.5 pt-1">
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <label className="block text-[11px] font-medium text-neutral-400 mb-1">
                              NetBox Site *
                            </label>
                            <select
                              value={nbSiteId}
                              onChange={(e) => {
                                setNbSiteId(e.target.value);
                                setNbRackId('');
    setNbRackPosition('');
                              }}
                              className="w-full px-2.5 py-1.5 bg-neutral-800 border border-neutral-700 rounded-lg text-white text-xs focus:outline-none focus:border-cyan-500"
                            >
                              {(nbMetadata?.sites || []).map((s) => (
                                <option key={s.id} value={s.id}>
                                  {s.name}
                                </option>
                              ))}
                            </select>
                          </div>

                          <div>
                            <label className="block text-[11px] font-medium text-neutral-400 mb-1">
                              Device Role *
                            </label>
                            <select
                              value={nbRoleId}
                              onChange={(e) => setNbRoleId(e.target.value)}
                              className="w-full px-2.5 py-1.5 bg-neutral-800 border border-neutral-700 rounded-lg text-white text-xs focus:outline-none focus:border-cyan-500"
                            >
                              {(nbMetadata?.roles || []).map((r) => (
                                <option key={r.id} value={r.id}>
                                  {r.name}
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>

                        <div>
                          <div className="flex items-center justify-between mb-1">
                            <label className="text-[11px] font-medium text-neutral-400">
                              Device Type / Model *
                            </label>
                            <span className="text-[10px] text-neutral-500">
                              {filteredDeviceTypes.length} models
                            </span>
                          </div>
                          <div className="relative mb-1.5">
                            <Search className="w-3 h-3 text-neutral-500 absolute left-2.5 top-2" />
                            <input
                              type="text"
                              placeholder="Filter models (e.g., Nexus, FortiGate, Dell)..."
                              value={deviceTypeFilter}
                              onChange={(e) => setDeviceTypeFilter(e.target.value)}
                              className="w-full pl-7 pr-2.5 py-1 bg-neutral-800/70 border border-neutral-700/80 rounded-md text-neutral-200 text-[11px] focus:outline-none focus:border-cyan-500"
                            />
                          </div>
                          <select
                            value={nbDeviceTypeId}
                            onChange={(e) => setNbDeviceTypeId(e.target.value)}
                            className="w-full px-2.5 py-1.5 bg-neutral-800 border border-neutral-700 rounded-lg text-white text-xs focus:outline-none focus:border-cyan-500"
                          >
                            {filteredDeviceTypes.length === 0 ? (
                              <option value="">No matching device types</option>
                            ) : (
                              filteredDeviceTypes.map((dt) => (
                                <option key={dt.id} value={dt.id}>
                                  {dt.display}
                                </option>
                              ))
                            )}
                          </select>
                        </div>

                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <label className="block text-[11px] font-medium text-neutral-400 mb-1">
                              Rack (Optional)
                            </label>
                            <select
                              value={nbRackId}
                              onChange={(e) => { setNbRackId(e.target.value); setNbRackPosition(''); }}
                              className="w-full px-2.5 py-1.5 bg-neutral-800 border border-neutral-700 rounded-lg text-white text-xs focus:outline-none focus:border-cyan-500"
                            >
                              <option value="">— None —</option>
                              {siteRacks.map((rk) => (
                                <option key={rk.id} value={rk.id}>
                                  {rk.uHeight ? (rk.name + ' (' + rk.freeU + 'U free / ' + rk.uHeight + 'U)') : rk.name}
                                </option>
                              ))}
                            </select>
                          </div>

                          <div>
                            <label className="block text-[11px] font-medium text-neutral-400 mb-1">
                              Initial Status
                            </label>
                            <select
                              value={nbStatus}
                              onChange={(e) => setNbStatus(e.target.value)}
                              className="w-full px-2.5 py-1.5 bg-neutral-800 border border-neutral-700 rounded-lg text-white text-xs focus:outline-none focus:border-cyan-500"
                            >
                              <option value="active">Active</option>
                              <option value="planned">Planned</option>
                              <option value="staged">Staged</option>
                              <option value="offline">Offline</option>
                            </select>
                          </div>
                        </div>

                        {selectedRackObj && selectedRackObj.uHeight > 0 && (() => {
                          const reqU = Math.max(1, Math.ceil(selectedDeviceTypeObj?.uHeight || 1));
                          const occSet = new Set(selectedRackObj.occupiedUnits || []);
                          const unitOptions = [];
                          for (let u = 1; u <= selectedRackObj.uHeight; u++) {
                            let blocked = u + reqU - 1 > selectedRackObj.uHeight;
                            for (let k = u; !blocked && k < u + reqU; k++) {
                              if (occSet.has(k)) blocked = true;
                            }
                            unitOptions.push({ u, blocked });
                          }
                          return (
                            <div className="grid grid-cols-2 gap-2">
                              <div>
                                <label className="block text-[11px] font-medium text-neutral-400 mb-1">
                                  Rack Unit / Position (U)
                                </label>
                                <select
                                  value={nbRackPosition}
                                  onChange={(e) => setNbRackPosition(e.target.value)}
                                  className="w-full px-2.5 py-1.5 bg-neutral-800 border border-neutral-700 rounded-lg text-white text-xs focus:outline-none focus:border-cyan-500"
                                >
                                  <option value="">— Unmounted (No U) —</option>
                                  {unitOptions.map(({ u, blocked }) => (
                                    <option key={u} value={u} disabled={blocked}>
                                      U{u}{reqU > 1 ? `–U${u + reqU - 1}` : ''}{blocked ? ' (Occupied)' : ''}
                                    </option>
                                  ))}
                                </select>
                              </div>
                              <div>
                                <label className="block text-[11px] font-medium text-neutral-400 mb-1">
                                  Mount Face
                                </label>
                                <select
                                  value={nbRackFace}
                                  onChange={(e) => setNbRackFace(e.target.value)}
                                  disabled={!nbRackPosition}
                                  className="w-full px-2.5 py-1.5 bg-neutral-800 border border-neutral-700 rounded-lg text-white text-xs disabled:opacity-50 focus:outline-none focus:border-cyan-500"
                                >
                                  <option value="front">Front</option>
                                  <option value="rear">Rear</option>
                                </select>
                              </div>
                            </div>
                          );
                        })()}

                        {selectedRackObj && selectedRackObj.uHeight > 0 && (() => {
                          const reqU = selectedDeviceTypeObj?.uHeight || 1;
                          const bad = selectedRackObj.freeU < reqU;
                          const pct = selectedRackObj.utilizationPct ?? 0;
                          const txtCls = (bad || pct >= 95) ? 'text-red-400' : pct >= 75 ? 'text-amber-300' : 'text-emerald-400';
                          const barCls = (bad || pct >= 95) ? 'bg-red-500' : pct >= 75 ? 'bg-amber-400' : 'bg-emerald-400';
                          return (
                            <div className="p-2.5 rounded-lg bg-neutral-900/90 border border-neutral-700/80 space-y-1.5">
                              <div className="flex items-center justify-between text-[11px]">
                                <span className="text-neutral-300 font-medium">Rack Capacity: <strong className="text-white">{selectedRackObj.uHeight}U</strong></span>
                                <span className={'font-mono font-semibold ' + txtCls}>{selectedRackObj.freeU}U Free ({100 - pct}%)</span>
                              </div>
                              <div className="w-full h-1.5 rounded-full bg-neutral-800 overflow-hidden">
                                <div className={'h-full rounded-full transition-all ' + barCls} style={{ width: Math.min(100, pct) + '%' }} />
                              </div>
                              <div className="flex items-center justify-between text-[10px] text-neutral-400">
                                <span>Used: {selectedRackObj.usedU}U ({selectedRackObj.deviceCount} devices)</span>
                                <span>Device requires: {reqU}U</span>
                              </div>
                              {bad && <div className="text-[10.5px] text-red-300 font-medium">Warning: Less than {reqU}U free in selected rack!</div>}
                            </div>
                          );
                        })()}

                        <p className="text-[10.5px] text-cyan-300/80 flex items-center gap-1.5">
                          <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                          <span>
                            Device names are validated against NetBox before creation to prevent duplicates.
                          </span>
                        </p>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            <div>
              <label className="block text-xs font-medium text-neutral-400 mb-1">
                Description (Hover Tooltip)
              </label>
              <textarea
                placeholder="Add device details, specs, or IP addresses..."
                value={node.description || ''}
                onChange={(e) => onChange({ ...node, description: e.target.value })}
                className="w-full px-3 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-white text-sm focus:outline-none focus:border-blue-500 min-h-[64px] resize-none"
              />
            </div>

            {(!isNew || !registerInNetbox) && (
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
                    className="flex-1 px-3 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-white text-sm focus:outline-none focus:border-blue-500"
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
            )}

            <div className="flex justify-between items-center mt-2 pt-4 border-t border-neutral-800">
              {!isNew ? (
                <button
                  type="button"
                  onClick={() => {
                    onDelete(node.id);
                    onClose();
                  }}
                  title={
                    node.netboxDeviceId
                      ? 'Removes from map only — device remains safely preserved in NetBox'
                      : 'Delete device from map'
                  }
                  className="px-3 py-2 text-sm bg-red-500/10 text-red-500 hover:bg-red-500/20 rounded-lg transition-colors flex items-center gap-2"
                >
                  <Trash2 className="w-4 h-4" />
                  <span>{node.netboxDeviceId ? 'Remove from Map' : 'Delete'}</span>
                </button>
              ) : (
                <span className="text-[11px] text-neutral-500">
                  {isDuplicateBlocked
                    ? 'Change name to continue'
                    : registerInNetbox
                    ? 'Syncs to NetBox DCIM'
                    : 'Canvas-only device'}
                </span>
              )}

              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={submitting}
                  className="px-4 py-2 text-sm text-neutral-400 hover:text-white"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={
                    submitting ||
                    isDuplicateBlocked ||
                    isCheckingName ||
                    isNameEmpty ||
                    isNetboxFormIncomplete
                  }
                  className="px-4 py-2 text-sm bg-blue-600 hover:bg-blue-700 disabled:opacity-40 disabled:cursor-not-allowed text-white rounded-lg font-medium inline-flex items-center gap-1.5"
                >
                  {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>
                    {!isNew
                      ? 'Save Changes'
                      : registerInNetbox
                      ? 'Create & Register'
                      : 'Add to Map'}
                  </span>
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
                {node.type !== 'remote_peer' && onOpenWebSsh && (
                  <button
                    type="button"
                    onClick={() => {
                      const targetNode = node;
                      onClose();
                      onOpenWebSsh(targetNode);
                    }}
                    className="px-3 py-2 bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/35 text-emerald-300 rounded-lg inline-flex items-center gap-1.5 font-medium"
                  >
                    <Terminal className="w-3.5 h-3.5" /> Web SSH
                  </button>
                )}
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
