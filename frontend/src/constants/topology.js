export const API_BASE = '/api';
export const TOKEN_STORAGE_KEY = 'topoforge_auth_token';

export const NODE_SIZE = 56;
export const NODE_CENTER_OFFSET = NODE_SIZE / 2;
export const MIN_ZONE_WIDTH = 140;
export const MIN_ZONE_HEIGHT = 100;
export const ZOOM_MIN = 0.25;
export const ZOOM_MAX = 3;
export const ZOOM_STEP = 0.1;

export const CAPACITY_PRESETS = ['100M', '1G', '10G', '20G', '25G', '40G', '80G', '100G'];

export const ZONE_COLORS = {
  blue: {
    label: 'Blue',
    swatch: 'bg-blue-500',
    border: 'border-blue-500/60',
    selectedBorder: 'border-blue-400 ring-2 ring-blue-500/30',
    bg: 'bg-blue-500/10',
    headerBg: 'bg-blue-950/90 border-blue-500/50 text-blue-200',
    hex: '#3b82f6'
  },
  emerald: {
    label: 'Green',
    swatch: 'bg-emerald-500',
    border: 'border-emerald-500/60',
    selectedBorder: 'border-emerald-400 ring-2 ring-emerald-500/30',
    bg: 'bg-emerald-500/10',
    headerBg: 'bg-emerald-950/90 border-emerald-500/50 text-emerald-200',
    hex: '#10b981'
  },
  red: {
    label: 'Red / DMZ',
    swatch: 'bg-red-500',
    border: 'border-red-500/60',
    selectedBorder: 'border-red-400 ring-2 ring-red-500/30',
    bg: 'bg-red-500/10',
    headerBg: 'bg-red-950/90 border-red-500/50 text-red-200',
    hex: '#ef4444'
  },
  amber: {
    label: 'Amber',
    swatch: 'bg-amber-500',
    border: 'border-amber-500/60',
    selectedBorder: 'border-amber-400 ring-2 ring-amber-500/30',
    bg: 'bg-amber-500/10',
    headerBg: 'bg-amber-950/90 border-amber-500/50 text-amber-200',
    hex: '#f59e0b'
  },
  purple: {
    label: 'Purple',
    swatch: 'bg-purple-500',
    border: 'border-purple-500/60',
    selectedBorder: 'border-purple-400 ring-2 ring-purple-500/30',
    bg: 'bg-purple-500/10',
    headerBg: 'bg-purple-950/90 border-purple-500/50 text-purple-200',
    hex: '#a855f7'
  },
  slate: {
    label: 'Gray',
    swatch: 'bg-neutral-500',
    border: 'border-neutral-500/60',
    selectedBorder: 'border-neutral-300 ring-2 ring-neutral-400/30',
    bg: 'bg-neutral-500/10',
    headerBg: 'bg-neutral-800/95 border-neutral-500/50 text-neutral-200',
    hex: '#64748b'
  }
};

export const NETBOX_STATUS_STYLES = {
  active: { label: 'Active', dot: 'bg-emerald-500', hex: '#10b981', badge: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40' },
  offline: { label: 'Offline', dot: 'bg-red-500', hex: '#ef4444', badge: 'bg-red-500/15 text-red-300 border-red-500/40' },
  failed: { label: 'Failed', dot: 'bg-red-500', hex: '#ef4444', badge: 'bg-red-500/15 text-red-300 border-red-500/40' },
  planned: { label: 'Planned', dot: 'bg-sky-400', hex: '#38bdf8', badge: 'bg-sky-500/15 text-sky-300 border-sky-500/40' },
  staged: { label: 'Staged', dot: 'bg-amber-400', hex: '#fbbf24', badge: 'bg-amber-500/15 text-amber-300 border-amber-500/40' },
  decommissioning: { label: 'Decommissioning', dot: 'bg-neutral-400', hex: '#a3a3a3', badge: 'bg-neutral-500/15 text-neutral-300 border-neutral-500/40' }
};

export const MIN_ANNOTATION_WIDTH = 120;
export const MIN_ANNOTATION_HEIGHT = 54;

export const ANNOTATION_COLORS = {
  amber: {
    label: 'Amber Note',
    swatch: 'bg-amber-500',
    border: 'border-amber-500/55',
    selectedBorder: 'border-amber-400 ring-2 ring-amber-500/35',
    bg: 'bg-amber-950/75',
    text: 'text-amber-100',
    hex: '#f59e0b',
    bgHex: 'rgba(69, 26, 3, 0.82)',
    textHex: '#fef3c7'
  },
  slate: {
    label: 'Dark Slate',
    swatch: 'bg-neutral-500',
    border: 'border-neutral-600/70',
    selectedBorder: 'border-blue-400 ring-2 ring-blue-500/35',
    bg: 'bg-neutral-900/85',
    text: 'text-neutral-100',
    hex: '#71717a',
    bgHex: 'rgba(24, 24, 27, 0.88)',
    textHex: '#f4f4f5'
  },
  blue: {
    label: 'Blue Info',
    swatch: 'bg-blue-500',
    border: 'border-blue-500/55',
    selectedBorder: 'border-blue-400 ring-2 ring-blue-500/35',
    bg: 'bg-blue-950/75',
    text: 'text-blue-100',
    hex: '#3b82f6',
    bgHex: 'rgba(23, 37, 84, 0.82)',
    textHex: '#dbeafe'
  },
  emerald: {
    label: 'Green / OK',
    swatch: 'bg-emerald-500',
    border: 'border-emerald-500/55',
    selectedBorder: 'border-emerald-400 ring-2 ring-emerald-500/35',
    bg: 'bg-emerald-950/75',
    text: 'text-emerald-100',
    hex: '#10b981',
    bgHex: 'rgba(2, 44, 34, 0.82)',
    textHex: '#d1fae5'
  },
  red: {
    label: 'Red / Alert',
    swatch: 'bg-red-500',
    border: 'border-red-500/55',
    selectedBorder: 'border-red-400 ring-2 ring-red-500/35',
    bg: 'bg-red-950/75',
    text: 'text-red-100',
    hex: '#ef4444',
    bgHex: 'rgba(69, 10, 10, 0.82)',
    textHex: '#fee2e2'
  },
  purple: {
    label: 'Purple / VLAN',
    swatch: 'bg-purple-500',
    border: 'border-purple-500/55',
    selectedBorder: 'border-purple-400 ring-2 ring-purple-500/35',
    bg: 'bg-purple-950/75',
    text: 'text-purple-100',
    hex: '#a855f7',
    bgHex: 'rgba(59, 7, 100, 0.82)',
    textHex: '#f3e8ff'
  }
};

export const LINK_COLORS = {
  default: { label: 'Default', swatch: 'bg-slate-500', hex: null, badgeText: null },
  blue: { label: 'Blue / Primary', swatch: 'bg-blue-500', hex: '#3b82f6', badgeText: '#93c5fd' },
  emerald: { label: 'Green / Active', swatch: 'bg-emerald-500', hex: '#10b981', badgeText: '#6ee7b7' },
  amber: { label: 'Amber / Failover', swatch: 'bg-amber-500', hex: '#f59e0b', badgeText: '#fcd34d' },
  red: { label: 'Red / Critical', swatch: 'bg-red-500', hex: '#ef4444', badgeText: '#fca5a5' },
  purple: { label: 'Purple / WAN', swatch: 'bg-purple-500', hex: '#a855f7', badgeText: '#d8b4fe' },
  cyan: { label: 'Cyan / Tunnel', swatch: 'bg-cyan-500', hex: '#06b6d4', badgeText: '#67e8f9' }
};

export function resolveLinkStrokeColor(link) {
  const custom = link?.color && LINK_COLORS[link.color]?.hex;
  if (custom) return custom;
  return link?.type === 'port-channel' ? '#14b8a6' : '#64748b';
}

export function resolveLinkDashArray(dashStyle) {
  if (dashStyle === 'dashed') return '8,5';
  if (dashStyle === 'dotted') return '2,5';
  return 'none';
}
