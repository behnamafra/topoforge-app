import React, { useState, useEffect, useCallback } from 'react';
import {
  History,
  X,
  Search,
  RefreshCw,
  Download,
  Trash2,
  Terminal,
  Server,
  Link2,
  MapPin,
  SquareDashed,
  StickyNote,
  Users,
  ShieldAlert,
  Database
} from 'lucide-react';
import { apiFetch } from '../../api/client';

const CATEGORIES = [
  { id: 'all', label: 'All Activity' },
  { id: 'node', label: 'Devices' },
  { id: 'link', label: 'Links' },
  { id: 'site', label: 'Sites' },
  { id: 'zone', label: 'Zones' },
  { id: 'annotation', label: 'Notes' },
  { id: 'ssh', label: 'Web-SSH' },
  { id: 'netbox', label: 'NetBox' },
  { id: 'user', label: 'Users' },
  { id: 'auth', label: 'Auth' }
];

function formatTimestamp(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });
}

function getCategoryBadge(category) {
  switch (category) {
    case 'ssh':
      return {
        icon: Terminal,
        label: 'Web-SSH',
        cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
      };
    case 'node':
      return {
        icon: Server,
        label: 'Device',
        cls: 'bg-blue-500/15 text-blue-300 border-blue-500/30'
      };
    case 'link':
      return {
        icon: Link2,
        label: 'Link',
        cls: 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30'
      };
    case 'site':
      return {
        icon: MapPin,
        label: 'Site',
        cls: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30'
      };
    case 'zone':
      return {
        icon: SquareDashed,
        label: 'Zone',
        cls: 'bg-purple-500/15 text-purple-300 border-purple-500/30'
      };
    case 'annotation':
      return {
        icon: StickyNote,
        label: 'Note',
        cls: 'bg-amber-500/15 text-amber-300 border-amber-500/30'
      };
    case 'netbox':
      return {
        icon: Database,
        label: 'NetBox',
        cls: 'bg-sky-500/15 text-sky-300 border-sky-500/30'
      };
    case 'user':
      return {
        icon: Users,
        label: 'User',
        cls: 'bg-pink-500/15 text-pink-300 border-pink-500/30'
      };
    default:
      return {
        icon: ShieldAlert,
        label: category || 'System',
        cls: 'bg-neutral-700/40 text-neutral-300 border-neutral-600/40'
      };
  }
}

function getActionBadgeClass(action) {
  if (action === 'CREATE' || action === 'LOGIN' || action === 'SSH_CONNECT') {
    return 'text-emerald-400 bg-emerald-500/10 border-emerald-500/25';
  }
  if (action === 'DELETE' || action === 'PURGE' || action === 'SSH_FAILED' || action === 'LOGIN_FAILED') {
    return 'text-red-400 bg-red-500/10 border-red-500/25';
  }
  if (action === 'UPDATE' || action === 'MOVE' || action === 'LAYOUT_UPDATE') {
    return 'text-amber-300 bg-amber-500/10 border-amber-500/25';
  }
  return 'text-sky-300 bg-sky-500/10 border-sky-500/25';
}

export default function AuditLogModal({ isOpen, onClose, onToast }) {
  const [logs, setLogs] = useState([]);
  const [total, setTotal] = useState(0);
  const [stats, setStats] = useState({ totalAll: 0, last24h: 0, sshSessions: 0 });
  const [loading, setLoading] = useState(false);

  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('all');
  const [confirmClear, setConfirmClear] = useState(false);

  const fetchLogs = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({
        limit: '200',
        offset: '0',
        category: selectedCategory
      });
      if (searchQuery.trim()) {
        params.set('q', searchQuery.trim());
      }
      const resp = await apiFetch(`/audit-logs?${params.toString()}`);
      const data = await resp.json();
      if (!resp.ok) {
        throw new Error(data.error || 'Failed to load audit logs');
      }
      setLogs(data.logs || []);
      setTotal(data.total || 0);
      if (data.stats) setStats(data.stats);
    } catch (err) {
      onToast?.(err.message || 'Failed to load audit logs');
    } finally {
      setLoading(false);
    }
  }, [searchQuery, selectedCategory, onToast]);

  useEffect(() => {
    if (!isOpen) {
      setConfirmClear(false);
      return;
    }
    const timer = setTimeout(() => {
      fetchLogs();
    }, 150);
    return () => clearTimeout(timer);
  }, [isOpen, fetchLogs]);

  const handleExportCsv = () => {
    if (!logs.length) {
      onToast?.('No log entries to export');
      return;
    }
    const headers = [
      'Timestamp',
      'Username',
      'Role',
      'Client IP',
      'Category',
      'Action',
      'Target',
      'Site',
      'Details'
    ];
    const escapeCsv = (val) => `"${String(val ?? '').replace(/"/g, '""')}"`;
    const rows = logs.map((l) =>
      [
        new Date(l.createdAt).toISOString(),
        l.username,
        l.userRole,
        l.ipAddress,
        l.category,
        l.action,
        l.targetName,
        l.siteName,
        l.details
      ]
        .map(escapeCsv)
        .join(',')
    );
    const csvContent = [headers.join(','), ...rows].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `topoforge-audit-log-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    onToast?.('Audit log exported as CSV');
  };

  const handleClearLogs = async () => {
    try {
      const resp = await apiFetch('/audit-logs', { method: 'DELETE' });
      if (!resp.ok) throw new Error('Failed to clear logs');
      setConfirmClear(false);
      onToast?.('Audit log history cleared');
      fetchLogs();
    } catch (err) {
      onToast?.(err.message);
    }
  };

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[145] bg-black/75 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-6xl h-[86vh] min-h-[520px] bg-[#232326] border border-neutral-700/90 rounded-2xl shadow-2xl flex flex-col overflow-hidden text-neutral-200">
        {/* Header */}
        <div className="px-5 py-3.5 bg-[#1b1b1e] border-b border-neutral-800 flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center">
              <History className="w-5 h-5 text-emerald-400" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-white tracking-wide">
                Audit Log & Operations History
              </h2>
              <p className="text-[11px] text-neutral-400">
                Track topology modifications, user actions, and Web-SSH console sessions
              </p>
            </div>
          </div>

          {/* KPI Pills + Close */}
          <div className="flex items-center gap-2.5">
            <div className="hidden md:flex items-center gap-2 text-[11px]">
              <span className="px-2.5 py-1 rounded-lg bg-[#252529] border border-neutral-800 text-neutral-300">
                Total: <strong className="text-white">{stats.totalAll}</strong>
              </span>
              <span className="px-2.5 py-1 rounded-lg bg-[#252529] border border-neutral-800 text-neutral-300">
                Last 24h: <strong className="text-blue-400">{stats.last24h}</strong>
              </span>
              <span className="px-2.5 py-1 rounded-lg bg-[#252529] border border-neutral-800 text-neutral-300">
                Web-SSH Sessions: <strong className="text-emerald-400">{stats.sshSessions}</strong>
              </span>
            </div>

            <button
              type="button"
              onClick={onClose}
              className="p-1.5 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-lg transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Search & Filter Toolbar */}
        <div className="px-5 py-3 bg-[#1f1f23] border-b border-neutral-800 space-y-2.5 shrink-0">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="relative flex-1 min-w-[240px]">
              <Search className="w-4 h-4 text-neutral-500 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search by user, device, target IP, site, or action details..."
                className="w-full pl-9 pr-3 py-1.5 bg-[#161618] border border-neutral-700/90 rounded-lg text-xs text-white placeholder-neutral-500 focus:outline-none focus:border-blue-500"
              />
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={fetchLogs}
                disabled={loading}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-[#28282d] hover:bg-neutral-700 border border-neutral-700 rounded-lg text-xs text-neutral-200 transition-colors disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>

              <button
                type="button"
                onClick={handleExportCsv}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-blue-600/15 hover:bg-blue-600/25 border border-blue-500/30 rounded-lg text-xs text-blue-300 font-medium transition-colors"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export CSV</span>
              </button>

              {!confirmClear ? (
                <button
                  type="button"
                  onClick={() => setConfirmClear(true)}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-red-500/10 hover:bg-red-500/20 border border-red-500/25 rounded-lg text-xs text-red-300 transition-colors"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Clear</span>
                </button>
              ) : (
                <div className="flex items-center gap-1 bg-red-500/15 border border-red-500/40 rounded-lg px-2 py-1">
                  <span className="text-[11px] text-red-200 mr-1">Confirm?</span>
                  <button
                    type="button"
                    onClick={handleClearLogs}
                    className="px-2 py-0.5 bg-red-600 hover:bg-red-500 text-white text-[11px] font-semibold rounded"
                  >
                    Yes
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClear(false)}
                    className="px-2 py-0.5 bg-neutral-700 hover:bg-neutral-600 text-neutral-200 text-[11px] rounded"
                  >
                    No
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Category Filter Chips */}
          <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
            {CATEGORIES.map((cat) => {
              const active = selectedCategory === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setSelectedCategory(cat.id)}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors shrink-0 ${
                    active
                      ? 'bg-blue-600 text-white'
                      : 'bg-[#161618] text-neutral-400 hover:text-neutral-200 hover:bg-neutral-800 border border-neutral-800'
                  }`}
                >
                  {cat.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Logs Table */}
        <div className="flex-1 overflow-auto bg-[#18181b]">
          {logs.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-neutral-500 p-8 text-center">
              <History className="w-10 h-10 mb-2 opacity-35" />
              <p className="text-sm font-medium text-neutral-400">No audit records found</p>
              <p className="text-xs mt-1">
                Changes to devices, links, sites, or Web-SSH sessions will appear here automatically.
              </p>
            </div>
          ) : (
            <table className="w-full text-left border-collapse text-xs">
              <thead className="sticky top-0 bg-[#1f1f23] border-b border-neutral-800 text-[11px] uppercase tracking-wider text-neutral-400 z-10">
                <tr>
                  <th className="py-2.5 px-4 font-semibold">Timestamp</th>
                  <th className="py-2.5 px-3 font-semibold">User</th>
                  <th className="py-2.5 px-3 font-semibold">Client IP</th>
                  <th className="py-2.5 px-3 font-semibold">Category</th>
                  <th className="py-2.5 px-3 font-semibold">Action</th>
                  <th className="py-2.5 px-3 font-semibold">Target / Site</th>
                  <th className="py-2.5 px-4 font-semibold">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-800/70">
                {logs.map((entry) => {
                  const badge = getCategoryBadge(entry.category);
                  const BadgeIcon = badge.icon;
                  return (
                    <tr
                      key={entry.id}
                      className="hover:bg-neutral-800/45 transition-colors align-top"
                    >
                      <td className="py-2.5 px-4 font-mono text-[11px] text-neutral-400 whitespace-nowrap">
                        {formatTimestamp(entry.createdAt)}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span className="font-semibold text-white">{entry.username}</span>
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-neutral-400 whitespace-nowrap">
                        {entry.ipAddress || '—'}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10px] font-medium ${badge.cls}`}
                        >
                          <BadgeIcon className="w-3 h-3" />
                          <span>{badge.label}</span>
                        </span>
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span
                          className={`inline-block px-2 py-0.5 rounded border font-mono text-[10px] font-semibold ${getActionBadgeClass(
                            entry.action
                          )}`}
                        >
                          {entry.action}
                        </span>
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="font-medium text-neutral-200 max-w-[200px] truncate">
                          {entry.targetName || '—'}
                        </div>
                        {entry.siteName && (
                          <div className="text-[10px] text-neutral-500 truncate">
                            Site: {entry.siteName}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-4 text-neutral-300 max-w-md break-words">
                        {entry.details}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-2.5 bg-[#1b1b1e] border-t border-neutral-800 flex items-center justify-between text-[11px] text-neutral-400 shrink-0">
          <span>
            Showing <strong className="text-neutral-200">{logs.length}</strong> of{' '}
            <strong className="text-neutral-200">{total}</strong> matching events
          </span>
          <span>Admin Audit Trail</span>
        </div>
      </div>
    </div>
  );
}
