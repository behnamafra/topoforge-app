import React, { useState, useEffect, useMemo } from 'react';
import { Search, X, MapPin, Cpu, Link as LinkIcon, SquareDashed } from 'lucide-react';

export default function QuickSearchModal({
  isOpen,
  sites,
  nodes,
  links,
  zones,
  onSelectResult,
  onClose
}) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    if (isOpen) {
      setQuery('');
      setActiveIndex(0);
    }
  }, [isOpen]);

  const siteNameMap = useMemo(() => {
    const map = {};
    sites.forEach((s) => {
      map[s.id] = s.name;
    });
    return map;
  }, [sites]);

  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = [];

    sites.forEach((s) => {
      if (!q || s.name.toLowerCase().includes(q) || (s.netboxSiteSlug || '').toLowerCase().includes(q)) {
        list.push({
          kind: 'site',
          id: s.id,
          siteId: s.id,
          title: s.name,
          subtitle: s.netboxSiteSlug ? `Site • ${s.netboxSiteSlug}` : 'Site',
          item: s
        });
      }
    });

    nodes.forEach((n) => {
      const hay = `${n.name} ${n.netboxIp || ''} ${n.description || ''} ${n.netboxModel || ''} ${n.netboxRack || ''}`.toLowerCase();
      if (!q || hay.includes(q)) {
        list.push({
          kind: 'node',
          id: n.id,
          siteId: n.siteId,
          title: n.name,
          subtitle: [siteNameMap[n.siteId], n.netboxIp, n.type].filter(Boolean).join(' • '),
          item: n
        });
      }
    });

    links.forEach((l) => {
      const hay = `${l.sourcePort || ''} ${l.targetPort || ''} ${l.label || ''} ${l.capacity || ''}`.toLowerCase();
      if (q && hay.includes(q)) {
        const src = nodes.find((n) => n.id === l.sourceId);
        const dst = nodes.find((n) => n.id === l.targetId);
        list.push({
          kind: 'link',
          id: l.id,
          siteId: l.siteId,
          title: `${src?.name || 'Source'} ↔ ${dst?.name || 'Target'}`,
          subtitle: [
            siteNameMap[l.siteId],
            l.sourcePort && l.targetPort ? `${l.sourcePort} ↔ ${l.targetPort}` : l.sourcePort || l.targetPort,
            l.label,
            l.capacity
          ]
            .filter(Boolean)
            .join(' • '),
          item: l
        });
      }
    });

    zones.forEach((z) => {
      if (q && (z.title || '').toLowerCase().includes(q)) {
        list.push({
          kind: 'zone',
          id: z.id,
          siteId: z.siteId,
          title: z.title,
          subtitle: `${siteNameMap[z.siteId] || ''} • Zone Box`,
          item: z
        });
      }
    });

    return list.slice(0, 25);
  }, [query, sites, nodes, links, zones, siteNameMap]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  if (!isOpen) return null;

  const handleKeyDown = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (results.length > 0 ? (prev + 1) % results.length : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) =>
        results.length > 0 ? (prev - 1 + results.length) % results.length : 0
      );
    } else if (e.key === 'Enter' && results[activeIndex]) {
      e.preventDefault();
      onSelectResult(results[activeIndex]);
      onClose();
    }
  };

  const renderIcon = (kind) => {
    if (kind === 'site') return <MapPin className="w-4 h-4 text-emerald-400 shrink-0" />;
    if (kind === 'link') return <LinkIcon className="w-4 h-4 text-teal-400 shrink-0" />;
    if (kind === 'zone') return <SquareDashed className="w-4 h-4 text-purple-400 shrink-0" />;
    return <Cpu className="w-4 h-4 text-blue-400 shrink-0" />;
  };

  return (
    <div
      className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-start justify-center pt-20 z-[125] p-4"
      onClick={onClose}
    >
      <div
        className="bg-neutral-900 border border-neutral-700 rounded-2xl shadow-2xl w-full max-w-xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3 px-4 py-3.5 border-b border-neutral-800 bg-[#252526]">
          <Search className="w-4 h-4 text-blue-400 shrink-0" />
          <input
            type="text"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Search devices, IPs, ports (e.g. Gi1/0/1, Po1), zones, or sites..."
            className="flex-1 bg-transparent text-sm text-white placeholder-neutral-500 focus:outline-none"
          />
          <button onClick={onClose} className="text-neutral-400 hover:text-white">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="max-h-80 overflow-y-auto p-2 space-y-1">
          {results.length === 0 ? (
            <p className="text-xs text-neutral-500 text-center py-8">No matching results found.</p>
          ) : (
            results.map((res, idx) => (
              <button
                key={`${res.kind}-${res.id}`}
                onClick={() => {
                  onSelectResult(res);
                  onClose();
                }}
                onMouseEnter={() => setActiveIndex(idx)}
                className={`w-full px-3 py-2.5 rounded-xl text-left flex items-center gap-3 transition-colors ${
                  idx === activeIndex
                    ? 'bg-blue-600/20 border border-blue-500/40'
                    : 'hover:bg-neutral-800 border border-transparent'
                }`}
              >
                {renderIcon(res.kind)}
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-white truncate">{res.title}</div>
                  {res.subtitle && (
                    <div className="text-[11px] text-neutral-400 truncate">{res.subtitle}</div>
                  )}
                </div>
                <span className="text-[10px] uppercase font-semibold px-1.5 py-0.5 rounded bg-neutral-800 text-neutral-400">
                  {res.kind}
                </span>
              </button>
            ))
          )}
        </div>

        <div className="px-4 py-2 border-t border-neutral-800 bg-[#1e1e1e] flex items-center justify-between text-[11px] text-neutral-500">
          <span>↑↓ Navigate • Enter to jump & focus</span>
          <span>Esc to close</span>
        </div>
      </div>
    </div>
  );
}
