import React, { useState, useRef, useEffect, useMemo } from 'react';
import {
  Activity,
  RefreshCw,
  Gauge,
  ChevronDown,
  Power,
  Wifi,
  WifiOff,
  ArrowUpDown
} from 'lucide-react';
import {
  computeSiteBandwidthStats,
  formatMbps,
  formatBitrate,
  formatBytes
} from '../../../utils/bandwidth';

export default function PingBandwidthWidget({
  isAdmin,
  activeNodes = [],
  activeLinks = [],
  pingStatuses = {},
  pingSummary = null,
  pingConfig = { enabled: true, intervalSec: 30, probeMode: 'auto' },
  pingRunning = false,
  onRunPingNow,
  onUpdatePingConfig
}) {
  const [open, setOpen] = useState(false);
  const panelRef = useRef(null);

  useEffect(() => {
    const handleOutside = (e) => {
      if (panelRef.current && !panelRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  // Compute site-scoped ping health stats
  const sitePingStats = useMemo(() => {
    let up = 0;
    let down = 0;
    let rttSum = 0;
    let rttCount = 0;

    for (const node of activeNodes) {
      const st = pingStatuses[node.id];
      if (!st) continue;
      if (st.status === 'up') {
        up += 1;
        if (typeof st.latencyMs === 'number') {
          rttSum += st.latencyMs;
          rttCount += 1;
        }
      } else if (st.status === 'down') {
        down += 1;
      }
    }

    return {
      up,
      down,
      total: up + down,
      avgRtt: rttCount > 0 ? (rttSum / rttCount).toFixed(1) : null
    };
  }, [activeNodes, pingStatuses]);

  const bwStats = useMemo(() => computeSiteBandwidthStats(activeLinks), [activeLinks]);
  const probeBw = pingSummary?.probeBandwidth || {};

  return (
    <div
      ref={panelRef}
      onPointerDown={(e) => e.stopPropagation()}
      className="absolute top-4 right-4 z-20"
    >
      {/* Compact Top-Right Telemetry Pill */}
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className="flex items-center gap-2.5 px-3 py-1.5 rounded-2xl bg-[#252526]/95 hover:bg-neutral-800 backdrop-blur-md border border-neutral-700/85 shadow-2xl text-xs transition-colors"
        title="Live Ping Monitor & Bandwidth Utilization"
      >
        <span className="flex items-center gap-1.5">
          <span
            className={`w-2 h-2 rounded-full ${
              !pingConfig.enabled
                ? 'bg-neutral-500'
                : sitePingStats.down > 0
                ? 'bg-red-500 animate-pulse'
                : 'bg-emerald-400 animate-pulse'
            }`}
          />
          <span className="font-semibold text-emerald-400">{sitePingStats.up} UP</span>
          {sitePingStats.down > 0 && (
            <span className="font-semibold text-red-400">· {sitePingStats.down} DOWN</span>
          )}
          {sitePingStats.avgRtt && (
            <span className="hidden sm:inline font-mono text-[11px] text-neutral-400">
              ({sitePingStats.avgRtt} ms)
            </span>
          )}
        </span>

        <span className="h-3.5 w-px bg-neutral-700" />

        <span className="flex items-center gap-1 text-cyan-300 font-mono text-[11px]">
          <Gauge className="w-3.5 h-3.5 text-cyan-400" />
          <span>
            {bwStats.totalCapacityMbps > 0
              ? `${bwStats.utilizationPct}% BW`
              : formatBitrate(probeBw.bitrateBps || 0)}
          </span>
        </span>

        <ChevronDown className="w-3.5 h-3.5 text-neutral-400" />
      </button>

      {/* Detailed Popover */}
      {open && (
        <div className="mt-2 w-[22rem] sm:w-96 bg-[#232326] border border-neutral-700 rounded-2xl shadow-2xl overflow-hidden text-xs text-neutral-200">
          {/* Header */}
          <div className="px-4 py-3 bg-[#1b1b1e] border-b border-neutral-800 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Activity className="w-4 h-4 text-emerald-400" />
              <div>
                <div className="font-semibold text-white">Live Ping & Bandwidth Monitor</div>
                <div className="text-[10px] text-neutral-400">
                  ICMP / TCP Reachability & Traffic Utilization
                </div>
              </div>
            </div>

            {isAdmin && (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => onUpdatePingConfig?.({ enabled: !pingConfig.enabled })}
                  className={`p-1.5 rounded-lg border transition-colors ${
                    pingConfig.enabled
                      ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
                      : 'bg-neutral-800 border-neutral-700 text-neutral-400'
                  }`}
                  title={pingConfig.enabled ? 'Pause Auto-Ping' : 'Enable Auto-Ping'}
                >
                  <Power className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={onRunPingNow}
                  disabled={pingRunning}
                  className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-blue-600/20 hover:bg-blue-600/30 border border-blue-500/35 text-blue-300 font-medium transition-colors disabled:opacity-50"
                  title="Probe all devices now"
                >
                  <RefreshCw className={`w-3 h-3 ${pingRunning ? 'animate-spin' : ''}`} />
                  <span>Ping Now</span>
                </button>
              </div>
            )}
          </div>

          <div className="p-4 space-y-4 max-h-[75vh] overflow-y-auto">
            {/* 1. Reachability Summary */}
            <div className="grid grid-cols-3 gap-2">
              <div className="p-2.5 rounded-xl bg-[#18181b] border border-neutral-800">
                <div className="flex items-center gap-1 text-[10px] text-neutral-400">
                  <Wifi className="w-3 h-3 text-emerald-400" />
                  <span>Online (Site)</span>
                </div>
                <div className="text-base font-bold text-emerald-400 mt-0.5">{sitePingStats.up}</div>
              </div>

              <div className="p-2.5 rounded-xl bg-[#18181b] border border-neutral-800">
                <div className="flex items-center gap-1 text-[10px] text-neutral-400">
                  <WifiOff className="w-3 h-3 text-red-400" />
                  <span>Offline (Site)</span>
                </div>
                <div className="text-base font-bold text-red-400 mt-0.5">{sitePingStats.down}</div>
              </div>

              <div className="p-2.5 rounded-xl bg-[#18181b] border border-neutral-800">
                <div className="text-[10px] text-neutral-400">Avg Latency</div>
                <div className="text-base font-bold text-white font-mono mt-0.5">
                  {sitePingStats.avgRtt ? `${sitePingStats.avgRtt}ms` : '—'}
                </div>
              </div>
            </div>

            {/* 2. Topology Link Bandwidth Usage */}
            <div className="p-3 rounded-xl bg-[#18181b] border border-neutral-800 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold text-neutral-200 flex items-center gap-1.5">
                  <Gauge className="w-3.5 h-3.5 text-cyan-400" />
                  <span>Site Link Bandwidth Usage</span>
                </span>
                <span className="font-mono text-[11px] font-semibold text-cyan-300">
                  {bwStats.utilizationPct}%
                </span>
              </div>

              <div className="w-full h-2 rounded-full bg-neutral-800 overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all duration-300 ${
                    bwStats.utilizationPct >= 85
                      ? 'bg-red-500'
                      : bwStats.utilizationPct >= 65
                      ? 'bg-amber-400'
                      : 'bg-cyan-400'
                  }`}
                  style={{ width: `${Math.min(100, bwStats.utilizationPct)}%` }}
                />
              </div>

              <div className="flex items-center justify-between text-[11px] text-neutral-400">
                <span>
                  Used: <strong className="text-white">{formatMbps(bwStats.totalUsedMbps)}</strong>
                </span>
                <span>
                  Capacity:{' '}
                  <strong className="text-neutral-200">
                    {formatMbps(bwStats.totalCapacityMbps)}
                  </strong>
                </span>
              </div>

              {bwStats.linkBreakdown.filter((l) => l.usedMbps > 0).slice(0, 3).map((item) => (
                <div
                  key={item.id}
                  className="pt-1.5 border-t border-neutral-800/80 flex items-center justify-between text-[10px]"
                >
                  <span className="text-neutral-300 truncate max-w-[175px]">{item.label}</span>
                  <span className="font-mono text-cyan-300">
                    {formatMbps(item.usedMbps)}
                    {item.utilizationPct !== null ? ` (${item.utilizationPct}%)` : ''}
                  </span>
                </div>
              ))}
            </div>

            {/* 3. Monitoring Probe Bandwidth Consumption */}
            <div className="p-3 rounded-xl bg-[#18181b] border border-neutral-800 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold text-neutral-200 flex items-center gap-1.5">
                  <ArrowUpDown className="w-3.5 h-3.5 text-emerald-400" />
                  <span>Ping / TCP Probe Bandwidth</span>
                </span>
                <span className="font-mono text-[11px] text-emerald-300">
                  {formatBitrate(probeBw.bitrateBps || 0)}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-2 text-[11px]">
                <div className="flex justify-between bg-[#222226] px-2.5 py-1.5 rounded-lg">
                  <span className="text-neutral-400">Total Used:</span>
                  <span className="font-mono text-white">
                    {formatBytes(probeBw.totalBytes || 0)}
                  </span>
                </div>
                <div className="flex justify-between bg-[#222226] px-2.5 py-1.5 rounded-lg">
                  <span className="text-neutral-400">Est. Monthly:</span>
                  <span className="font-mono text-neutral-200">
                    {formatBytes(probeBw.estimatedMonthlyBytes || 0)}
                  </span>
                </div>
                <div className="flex justify-between bg-[#222226] px-2.5 py-1.5 rounded-lg">
                  <span className="text-neutral-400">TX / RX:</span>
                  <span className="font-mono text-neutral-300">
                    {formatBytes(probeBw.bytesSent || 0)} / {formatBytes(probeBw.bytesReceived || 0)}
                  </span>
                </div>
                <div className="flex justify-between bg-[#222226] px-2.5 py-1.5 rounded-lg">
                  <span className="text-neutral-400">Probes Run:</span>
                  <span className="font-mono text-neutral-300">{probeBw.totalProbes || 0}</span>
                </div>
              </div>
            </div>

            {/* 4. Admin Probe Settings */}
            {isAdmin && (
              <div className="grid grid-cols-2 gap-2 pt-1">
                <div>
                  <label className="block text-[10px] text-neutral-400 mb-1">Polling Interval</label>
                  <select
                    value={pingConfig.intervalSec}
                    onChange={(e) =>
                      onUpdatePingConfig?.({ intervalSec: Number(e.target.value) })
                    }
                    className="w-full px-2.5 py-1.5 bg-[#18181b] border border-neutral-700 rounded-lg text-xs text-white focus:outline-none focus:border-blue-500"
                  >
                    <option value={10}>Every 10 sec</option>
                    <option value={15}>Every 15 sec</option>
                    <option value={30}>Every 30 sec</option>
                    <option value={60}>Every 1 min</option>
                    <option value={300}>Every 5 min</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[10px] text-neutral-400 mb-1">Probe Protocol</label>
                  <select
                    value={pingConfig.probeMode}
                    onChange={(e) => onUpdatePingConfig?.({ probeMode: e.target.value })}
                    className="w-full px-2.5 py-1.5 bg-[#18181b] border border-neutral-700 rounded-lg text-xs text-white focus:outline-none focus:border-blue-500"
                  >
                    <option value="auto">Auto (ICMP + TCP)</option>
                    <option value="icmp">ICMP Ping Only</option>
                    <option value="tcp">TCP Port Check Only</option>
                  </select>
                </div>

                {/* 9.6.1 */}
                <div>
                  <label className="block text-[10px] text-neutral-400 mb-1">Pings per Check</label>
                  <select
                    value={pingConfig.probes ?? 3}
                    onChange={(e) => onUpdatePingConfig?.({ probes: Number(e.target.value) })}
                    data-testid="ping-probes"
                    className="w-full px-2.5 py-1.5 bg-[#18181b] border border-neutral-700 rounded-lg text-xs text-white focus:outline-none focus:border-blue-500"
                  >
                    {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-[10px] text-neutral-400 mb-1">Down After</label>
                  <select
                    value={pingConfig.downAfter ?? 2}
                    onChange={(e) => onUpdatePingConfig?.({ downAfter: Number(e.target.value) })}
                    data-testid="ping-down-after"
                    className="w-full px-2.5 py-1.5 bg-[#18181b] border border-neutral-700 rounded-lg text-xs text-white focus:outline-none focus:border-blue-500"
                  >
                    {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n === 1 ? '1 failed check' : `${n} failed checks`}</option>)}
                  </select>
                </div>
                <div className="col-span-2">
                  <label className="block text-[10px] text-neutral-400 mb-1">TCP Ports (in order, when ICMP fails)</label>
                  <input
                    key={(pingConfig.tcpPorts || []).join(',')}
                    defaultValue={(pingConfig.tcpPorts || [443, 80, 22]).join(', ')}
                    onBlur={(e) => {
                      const v = e.target.value.trim();
                      if (v && v !== (pingConfig.tcpPorts || []).join(', ')) onUpdatePingConfig?.({ tcpPorts: v });
                    }}
                    onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
                    data-testid="ping-tcp-ports"
                    className="w-full px-2.5 py-1.5 bg-[#18181b] border border-neutral-700 rounded-lg text-xs text-white font-mono focus:outline-none focus:border-blue-500"
                  />
                  <p className="text-[10px] text-neutral-500 mt-1">Leave out 22 if switches log the checks as failed SSH logins.</p>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
