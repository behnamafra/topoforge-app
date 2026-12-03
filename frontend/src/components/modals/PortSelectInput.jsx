import React, { useState, useEffect, useRef, useMemo } from 'react';
import { ChevronDown, RefreshCw, Loader2, Cable } from 'lucide-react';
import { API_BASE, TOKEN_STORAGE_KEY } from '../../constants/topology';

const interfaceCache = new Map();

export function clearPortInterfaceCache() {
  interfaceCache.clear();
}

export default function PortSelectInput({
  label,
  placeholder,
  value,
  netboxDeviceId,
  autoFocus = false,
  dropdownAlign = 'left',
  onChangePort,
  onSelectInterfaceMeta
}) {
  const [interfaces, setInterfaces] = useState([]);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState('');
  const [isOpen, setIsOpen] = useState(false);
  const [filterText, setFilterText] = useState('');
  const containerRef = useRef(null);

  const hasNetbox = Boolean(netboxDeviceId);

  const loadInterfaces = async (forceRefresh = false) => {
    if (!hasNetbox) return;
    const cacheKey = String(netboxDeviceId);

    if (!forceRefresh && interfaceCache.has(cacheKey)) {
      setInterfaces(interfaceCache.get(cacheKey));
      setFetchError('');
      return;
    }

    setLoading(true);
    setFetchError('');
    try {
      const token = localStorage.getItem(TOKEN_STORAGE_KEY);
      const res = await fetch(`${API_BASE}/netbox/devices/${netboxDeviceId}/interfaces`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to load interfaces');
      }
      const list = Array.isArray(data.interfaces) ? data.interfaces : [];
      interfaceCache.set(cacheKey, list);
      setInterfaces(list);
    } catch (err) {
      setFetchError(err.message || 'NetBox unavailable');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setInterfaces([]);
    setFetchError('');
    setFilterText('');
    setIsOpen(false);
    if (hasNetbox) {
      loadInterfaces(false);
    }
  }, [netboxDeviceId]);

  useEffect(() => {
    const handleOutsideClick = (e) => {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        setIsOpen(false);
        setFilterText('');
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, []);

  const filteredInterfaces = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return interfaces;
    return interfaces.filter(
      (iface) =>
        iface.name.toLowerCase().includes(q) ||
        (iface.description && iface.description.toLowerCase().includes(q)) ||
        (iface.speedLabel && iface.speedLabel.toLowerCase().includes(q)) ||
        (iface.connectedTo && iface.connectedTo.toLowerCase().includes(q))
    );
  }, [interfaces, filterText]);

  const handleSelectItem = (iface) => {
    onChangePort(iface.name);
    if (onSelectInterfaceMeta) {
      onSelectInterfaceMeta(iface);
    }
    setIsOpen(false);
    setFilterText('');
  };

  const dropdownPositionClass =
    dropdownAlign === 'right' ? 'right-0 min-w-[275px] max-w-[340px]' : 'left-0 min-w-[275px] max-w-[340px]';

  return (
    <div ref={containerRef} className="relative">
      <div className="flex items-center justify-between gap-1 mb-1">
        <label className="block text-xs font-medium text-neutral-400 truncate" title={label}>
          {label}
        </label>
        {hasNetbox && (
          <div className="flex items-center gap-1 shrink-0">
            <span className="px-1.5 py-0.2 text-[9px] font-semibold rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
              NetBox
            </span>
            <button
              type="button"
              onClick={() => loadInterfaces(true)}
              disabled={loading}
              title="Refresh interfaces from NetBox"
              className="text-neutral-400 hover:text-cyan-300 transition-colors p-0.5"
            >
              <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin text-cyan-400' : ''}`} />
            </button>
          </div>
        )}
      </div>

      <div className="relative flex items-center">
        <input
          type="text"
          autoFocus={autoFocus}
          title={value || ''}
          placeholder={loading ? 'Loading NetBox ports...' : placeholder}
          value={value || ''}
          onFocus={() => {
            if (hasNetbox && interfaces.length > 0) {
              setFilterText('');
              setIsOpen(true);
            }
          }}
          onChange={(e) => {
            const val = e.target.value;
            onChangePort(val);
            if (hasNetbox) {
              setFilterText(val);
              setIsOpen(true);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && isOpen) {
              e.stopPropagation();
              setIsOpen(false);
              setFilterText('');
            }
          }}
          className={`w-full px-2.5 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-white text-xs font-mono focus:outline-none focus:border-blue-500 ${
            hasNetbox ? 'pr-7' : ''
          }`}
        />

        {hasNetbox && (
          <button
            type="button"
            onClick={() => {
              setFilterText('');
              setIsOpen((prev) => !prev);
            }}
            title="Select interface from NetBox"
            className="absolute right-2 text-neutral-400 hover:text-white p-0.5"
          >
            {loading ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin text-cyan-400" />
            ) : (
              <ChevronDown
                className={`w-3.5 h-3.5 transition-transform ${isOpen ? 'rotate-180 text-blue-400' : ''}`}
              />
            )}
          </button>
        )}
      </div>

      {hasNetbox && fetchError && (
        <p className="mt-1 text-[10px] text-amber-400/90 truncate" title={fetchError}>
          NetBox: {fetchError} (manual input active)
        </p>
      )}

      {hasNetbox && isOpen && (
        <div
          className={`absolute ${dropdownPositionClass} mt-1 max-h-60 overflow-y-auto bg-neutral-900 border border-neutral-700 rounded-xl shadow-2xl z-[120] py-1`}
        >
          {filteredInterfaces.length === 0 ? (
            <div className="px-3 py-2.5 text-[11px] text-neutral-400 text-center">
              {loading ? 'Fetching interfaces...' : 'No matching interfaces (keep typing for custom)'}
            </div>
          ) : (
            filteredInterfaces.map((iface) => {
              const isSelected = value === iface.name;
              const tooltipText = [
                iface.name,
                iface.speedLabel,
                iface.typeLabel,
                iface.connectedTo ? `Connected: ${iface.connectedTo}` : '',
                iface.description
              ]
                .filter(Boolean)
                .join(' • ');

              return (
                <button
                  key={iface.id}
                  type="button"
                  title={tooltipText}
                  onClick={() => handleSelectItem(iface)}
                  className={`w-full px-2.5 py-1.5 text-left flex flex-col gap-0.5 transition-colors border-b border-neutral-800/60 last:border-b-0 ${
                    isSelected
                      ? 'bg-blue-600/25 text-white'
                      : 'hover:bg-neutral-800 text-neutral-200'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                          iface.enabled ? 'bg-emerald-400' : 'bg-neutral-500'
                        }`}
                      />
                      <span className="font-mono text-[11px] leading-tight text-amber-300 break-all">
                        {iface.name}
                      </span>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      {iface.isLag && (
                        <span className="px-1 py-0.2 text-[8.5px] rounded bg-teal-500/20 text-teal-300 border border-teal-500/40">
                          LAG
                        </span>
                      )}
                      {iface.mgmtOnly && (
                        <span className="px-1 py-0.2 text-[8.5px] rounded bg-purple-500/20 text-purple-300 border border-purple-500/40">
                          MGMT
                        </span>
                      )}
                      {iface.speedLabel && (
                        <span className="px-1.5 py-0.2 text-[8.5px] font-semibold rounded bg-blue-500/20 text-blue-300">
                          {iface.speedLabel}
                        </span>
                      )}
                    </div>
                  </div>

                  {(iface.connectedTo || iface.description) && (
                    <div
                      className="flex items-center gap-1 pl-3 text-[10px] text-neutral-400 truncate"
                      title={iface.connectedTo || iface.description}
                    >
                      {iface.connectedTo ? (
                        <>
                          <Cable className="w-2.5 h-2.5 text-cyan-400 shrink-0" />
                          <span className="text-cyan-300/90 truncate">{iface.connectedTo}</span>
                        </>
                      ) : (
                        <span className="truncate">{iface.description}</span>
                      )}
                    </div>
                  )}
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
