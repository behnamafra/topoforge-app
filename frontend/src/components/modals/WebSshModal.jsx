import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Terminal as TerminalIcon,
  X,
  Maximize2,
  Minimize2,
  Minus,
  Plus,
  RotateCcw,
  Power,
  Trash2,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  ShieldCheck,
  ShieldAlert
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';

/** One-time ticket for the WebSocket upgrade; the session token never appears in a URL. */
async function fetchSshTicket() {
  const resp = await apiFetch('/webssh/ticket', { method: 'POST' });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || `Ticket request failed (HTTP ${resp.status})`);
  return data.ticket;
}

function extractInitialHost(node) {
  if (!node) return '';
  if (node.netboxIp) {
    return String(node.netboxIp).split('/')[0].trim();
  }
  if (node.url) {
    try {
      const raw = String(node.url).trim();
      const parsed = new URL(raw.startsWith('http') ? raw : `https://${raw}`);
      return parsed.hostname || '';
    } catch {
      return String(node.url).trim();
    }
  }
  return '';
}

function SshSessionPane({
  session,
  isActive,
  isMaximized,
  onMetaChange,
  onToast
}) {
  const [host, setHost] = useState(() => extractInitialHost(session.node));
  const [port, setPort] = useState('22');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [privateKey, setPrivateKey] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showKeyInput, setShowKeyInput] = useState(false);

  const [status, setStatus] = useState('idle'); // idle | connecting | connected | disconnected | error
  const [statusMessage, setStatusMessage] = useState('');
  const [hostKeyPrompt, setHostKeyPrompt] = useState(null); // { host, port, keyType, fingerprint }
  const [hostKeyAlert, setHostKeyAlert] = useState(null); // { host, port, expected, fingerprint }

  const terminalContainerRef = useRef(null);
  const termRef = useRef(null);
  const fitAddonRef = useRef(null);
  const wsRef = useRef(null);

  useEffect(() => {
    onMetaChange?.(session.id, { status, host: host.trim() });
  }, [session.id, status, host, onMetaChange]);

  const closeWebSocket = useCallback(() => {
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'disconnect' }));
        }
        ws.close();
      } catch (_) {}
    }
  }, []);

  const syncTerminalSize = useCallback(() => {
    const fitAddon = fitAddonRef.current;
    const term = termRef.current;
    if (!fitAddon || !term) return;
    try {
      fitAddon.fit();
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(
          JSON.stringify({
            type: 'resize',
            cols: term.cols,
            rows: term.rows
          })
        );
      }
    } catch (_) {}
  }, []);

  // Mount xterm once per tab session and keep alive until tab is closed
  useEffect(() => {
    if (!terminalContainerRef.current || termRef.current) return;

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13.5,
      fontFamily:
        'JetBrains Mono, Fira Code, Cascadia Code, Menlo, Monaco, Consolas, monospace',
      scrollback: 5000,
      theme: {
        background: '#0d1117',
        foreground: '#e6edf3',
        cursor: '#38bdf8',
        selectionBackground: 'rgba(56, 189, 248, 0.3)',
        black: '#161b22',
        red: '#f85149',
        green: '#3fb950',
        yellow: '#d29922',
        blue: '#58a6ff',
        magenta: '#bc8cff',
        cyan: '#39c5cf',
        white: '#b1bac4',
        brightBlack: '#6e7681',
        brightRed: '#ffa198',
        brightGreen: '#56d364',
        brightYellow: '#e3b341',
        brightBlue: '#79c0ff',
        brightMagenta: '#d2a8ff',
        brightCyan: '#56d4dd',
        brightWhite: '#ffffff'
      }
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(terminalContainerRef.current);

    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type === 'keydown' && ev.ctrlKey && ev.shiftKey && ev.code === 'KeyC') {
        const sel = term.getSelection();
        if (sel && navigator.clipboard) {
          navigator.clipboard.writeText(sel).catch(() => {});
          onToast?.('Copied terminal selection');
        }
        return false;
      }
      return true;
    });

    term.onData((data) => {
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: 'input', data }));
      }
    });

    termRef.current = term;
    fitAddonRef.current = fitAddon;

    const resizeObserver = new ResizeObserver(() => {
      if (terminalContainerRef.current && terminalContainerRef.current.offsetParent !== null) {
        syncTerminalSize();
      }
    });
    resizeObserver.observe(terminalContainerRef.current);

    return () => {
      resizeObserver.disconnect();
      closeWebSocket();
      term.dispose();
      termRef.current = null;
      fitAddonRef.current = null;
    };
  }, [closeWebSocket, syncTerminalSize, onToast]);

  // Refit & focus when this tab becomes visible or window maximizes
  useEffect(() => {
    if (!isActive || status === 'idle') return;
    const timer = setTimeout(() => {
      syncTerminalSize();
      termRef.current?.focus();
    }, 50);
    return () => clearTimeout(timer);
  }, [isActive, isMaximized, status, syncTerminalSize]);

  const handleConnect = (e) => {
    if (e) e.preventDefault();
    const cleanHost = host.trim().split('/')[0];
    const cleanUser = username.trim();
    if (!cleanHost || !cleanUser) {
      onToast?.('Host IP/hostname and username are required');
      return;
    }

    closeWebSocket();
    setHostKeyPrompt(null);
    setHostKeyAlert(null);
    setStatus('connecting');
    setStatusMessage(`Connecting to ${cleanUser}@${cleanHost}:${port || 22}...`);

    const openSocket = (ticket) => requestAnimationFrame(() => {
      fitAddonRef.current?.fit();
      const cols = termRef.current?.cols || 100;
      const rows = termRef.current?.rows || 30;

      termRef.current?.writeln(
        `\x1b[36m[TopoForge Web-SSH]\x1b[0m Opening session to \x1b[1m${cleanUser}@${cleanHost}:${port || 22}\x1b[0m...`
      );

      const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${wsProto}//${window.location.host}/api/ssh-ws?ticket=${encodeURIComponent(ticket)}`;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: 'connect',
            host: cleanHost,
            port: Number(port) || 22,
            username: cleanUser,
            password,
            privateKey: showKeyInput ? privateKey : '',
            cols,
            rows
          })
        );
      };

      ws.onmessage = (event) => {
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }

        if (msg.type === 'output') {
          termRef.current?.write(msg.data);
        } else if (msg.type === 'hostkey') {
          if (msg.status === 'new') {
            setHostKeyPrompt({ host: msg.host, port: msg.port, keyType: msg.keyType, fingerprint: msg.fingerprint });
            termRef.current?.writeln(
              `\r\n\x1b[33m[Host key] First connection to ${msg.host}:${msg.port}. ${msg.keyType} ${msg.fingerprint}\x1b[0m`
            );
          } else if (msg.status === 'changed') {
            setHostKeyAlert({ host: msg.host, port: msg.port, expected: msg.expected, fingerprint: msg.fingerprint });
            termRef.current?.writeln(
              `\r\n\x1b[41;97m WARNING: HOST KEY CHANGED for ${msg.host}:${msg.port} \x1b[0m\r\n\x1b[31m expected ${msg.expected}\r\n received ${msg.fingerprint}\x1b[0m`
            );
          }
        } else if (msg.type === 'status') {
          setStatus(msg.status);
          setStatusMessage(msg.message || '');
          if (msg.status !== 'connecting') setHostKeyPrompt(null);
          if (msg.status === 'connected') {
            requestAnimationFrame(() => {
              syncTerminalSize();
              termRef.current?.focus();
            });
          } else if (msg.status === 'disconnected') {
            termRef.current?.writeln(`\r\n\x1b[33m[${msg.message || 'Session closed'}]\x1b[0m`);
          }
        } else if (msg.type === 'error') {
          setHostKeyPrompt(null);
          setStatus('error');
          setStatusMessage(msg.message || 'Connection failed');
          termRef.current?.writeln(
            `\r\n\x1b[31m[SSH Error] ${msg.message || 'Connection failed'}\x1b[0m`
          );
        }
      };

      ws.onerror = () => {
        setStatus('error');
        setStatusMessage('WebSocket transport error.');
      };

      ws.onclose = () => {
        if (wsRef.current === ws) {
          wsRef.current = null;
          setStatus((prev) => (prev === 'error' ? 'error' : 'disconnected'));
        }
      };
    });

    fetchSshTicket()
      .then((ticket) => openSocket(ticket))
      .catch((err) => {
        setStatus('error');
        setStatusMessage(err.message || 'Web-SSH is not available.');
        termRef.current?.writeln(`\r\n\x1b[31m[Web-SSH] ${err.message || 'Not available'}\x1b[0m`);
      });
  };

  const answerHostKey = (accept) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'hostkey-response', accept }));
    }
    if (accept) {
      termRef.current?.writeln('\x1b[32m[Host key] Trusted and saved.\x1b[0m');
    }
    setHostKeyPrompt(null);
  };

  const handleDisconnect = () => {
    setHostKeyPrompt(null);
    closeWebSocket();
    setStatus('disconnected');
    setStatusMessage('Disconnected by user.');
    termRef.current?.writeln('\r\n\x1b[33m[Disconnected]\x1b[0m');
  };

  const handleCopySelection = () => {
    const sel = termRef.current?.getSelection();
    if (!sel) {
      onToast?.('Select text inside the terminal first');
      return;
    }
    if (navigator.clipboard) {
      navigator.clipboard.writeText(sel).catch(() => {});
      onToast?.('Copied terminal output');
    }
  };

  return (
    <div className={isActive ? 'flex-1 min-h-0 flex flex-col overflow-hidden' : 'hidden'}>
      {/* Session Sub-Toolbar */}
      <div className="px-4 py-1.5 bg-[#161b22] border-b border-neutral-800/90 flex items-center justify-between gap-3 shrink-0">
        <div className="text-[11px] text-neutral-400 truncate">
          {statusMessage || (host ? `Target: ${host}:${port}` : 'Enter target host & credentials')}
        </div>

        {status !== 'idle' && (
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={handleCopySelection}
              className="p-1 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded transition-colors"
              title="Copy Selected Text (Ctrl+Shift+C)"
            >
              <Copy className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={() => termRef.current?.clear()}
              className="p-1 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded transition-colors"
              title="Clear Terminal Screen"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>

            {status === 'connected' || status === 'connecting' ? (
              <button
                type="button"
                onClick={handleDisconnect}
                className="flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium text-red-300 bg-red-500/15 hover:bg-red-500/25 border border-red-500/30 rounded transition-colors ml-1"
              >
                <Power className="w-3 h-3" />
                <span>Disconnect</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setStatus('idle')}
                className="flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium text-blue-300 bg-blue-500/15 hover:bg-blue-500/25 border border-blue-500/30 rounded transition-colors ml-1"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Reconnect</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* Credential Form (when idle) */}
      {status === 'idle' && (
        <div className="flex-1 overflow-y-auto p-6 flex items-center justify-center bg-[#0d1117]">
          <form
            onSubmit={handleConnect}
            className="w-full max-w-md bg-[#161b22] border border-neutral-800 rounded-2xl p-6 shadow-xl space-y-4"
          >
            <div className="flex items-center gap-2 text-sm font-semibold text-white pb-2 border-b border-neutral-800">
              <Lock className="w-4 h-4 text-emerald-400" />
              <span>
                {session.node?.name ? `Connect to ${session.node.name}` : 'New SSH Session'}
              </span>
            </div>

            <div className="grid grid-cols-3 gap-3">
              <div className="col-span-2">
                <label className="block text-xs font-medium text-neutral-400 mb-1">
                  Host / IP Address *
                </label>
                <input
                  type="text"
                  required
                  value={host}
                  onChange={(e) => setHost(e.target.value)}
                  placeholder="10.10.10.1"
                  className="w-full px-3 py-2 bg-[#0d1117] border border-neutral-700 rounded-lg text-sm text-white font-mono focus:outline-none focus:border-blue-500"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-neutral-400 mb-1">Port</label>
                <input
                  type="number"
                  min="1"
                  max="65535"
                  value={port}
                  onChange={(e) => setPort(e.target.value)}
                  className="w-full px-3 py-2 bg-[#0d1117] border border-neutral-700 rounded-lg text-sm text-white font-mono focus:outline-none focus:border-blue-500"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-neutral-400 mb-1">
                Username *
              </label>
              <input
                type="text"
                required
                autoFocus={isActive}
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="admin / cisco / root"
                className="w-full px-3 py-2 bg-[#0d1117] border border-neutral-700 rounded-lg text-sm text-white font-mono focus:outline-none focus:border-blue-500"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-neutral-400 mb-1">
                {showKeyInput ? 'Key Passphrase (Optional)' : 'Password'}
              </label>
              <div className="relative">
                <input
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••••••"
                  className="w-full px-3 py-2 pr-9 bg-[#0d1117] border border-neutral-700 rounded-lg text-sm text-white focus:outline-none focus:border-blue-500"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-neutral-500 hover:text-neutral-300"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            <div>
              <button
                type="button"
                onClick={() => setShowKeyInput((prev) => !prev)}
                className="inline-flex items-center gap-1.5 text-xs text-blue-400 hover:text-blue-300 font-medium"
              >
                <KeyRound className="w-3.5 h-3.5" />
                <span>{showKeyInput ? 'Use Password Only' : 'Authenticate with Private Key (PEM)'}</span>
              </button>

              {showKeyInput && (
                <textarea
                  rows={4}
                  value={privateKey}
                  onChange={(e) => setPrivateKey(e.target.value)}
                  placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                  className="mt-2 w-full px-3 py-2 bg-[#0d1117] border border-neutral-700 rounded-lg text-xs text-neutral-200 font-mono focus:outline-none focus:border-blue-500"
                />
              )}
            </div>

            <div className="pt-2 flex items-center justify-end">
              <button
                type="submit"
                className="px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 rounded-lg shadow-lg transition-colors flex items-center gap-1.5"
              >
                <TerminalIcon className="w-3.5 h-3.5" />
                <span>Connect SSH</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Active xterm.js Viewport */}
      <div
        className={
          status === 'idle'
            ? 'hidden'
            : 'flex-1 min-h-0 p-2.5 bg-[#0d1117] flex flex-col overflow-hidden'
        }
      >
        <div className="relative w-full h-full">
          <div ref={terminalContainerRef} className="w-full h-full" />

          {hostKeyPrompt && (
            <div className="absolute inset-0 z-10 flex items-center justify-center bg-black/60 p-4">
              <div className="w-full max-w-lg bg-[#161b22] border border-amber-500/40 rounded-2xl p-5 shadow-2xl space-y-3">
                <div className="flex items-center gap-2 text-sm font-semibold text-amber-300">
                  <ShieldCheck className="w-4 h-4" />
                  <span>Verify the host key of {hostKeyPrompt.host}:{hostKeyPrompt.port}</span>
                </div>
                <p className="text-xs text-neutral-300 leading-relaxed">
                  This is the first connection to this device. Compare the fingerprint with the device
                  (for example <span className="font-mono text-neutral-200">show crypto key mypubkey</span> or
                  <span className="font-mono text-neutral-200"> ssh-keygen -lf</span>). Once trusted, any later change
                  of this key will block the connection.
                </p>
                <div className="bg-[#0d1117] border border-neutral-800 rounded-lg px-3 py-2">
                  <div className="text-[10px] uppercase tracking-wide text-neutral-500">{hostKeyPrompt.keyType}</div>
                  <div className="font-mono text-xs text-neutral-100 break-all">{hostKeyPrompt.fingerprint}</div>
                </div>
                <div className="flex justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => answerHostKey(false)}
                    className="px-3 py-1.5 text-xs font-medium text-neutral-200 bg-neutral-800 hover:bg-neutral-700 rounded-lg"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={() => answerHostKey(true)}
                    className="px-3 py-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 rounded-lg"
                  >
                    Trust and connect
                  </button>
                </div>
              </div>
            </div>
          )}

          {hostKeyAlert && (
            <div className="absolute left-3 right-3 top-3 z-10 bg-red-950/95 border border-red-500/50 rounded-xl p-3 shadow-2xl">
              <div className="flex items-start gap-2">
                <ShieldAlert className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                <div className="text-xs text-red-100 space-y-1 min-w-0">
                  <div className="font-semibold">
                    Host key changed for {hostKeyAlert.host}:{hostKeyAlert.port}. Connection refused.
                  </div>
                  <div className="text-red-200/90">
                    This can mean someone is intercepting the connection. If the device was replaced or its SSH key
                    regenerated, an administrator can remove the old key under Web-SSH Security.
                  </div>
                  <div className="font-mono text-[11px] text-red-200/80 break-all">expected {hostKeyAlert.expected}</div>
                  <div className="font-mono text-[11px] text-red-200/80 break-all">received {hostKeyAlert.fingerprint}</div>
                </div>
                <button
                  type="button"
                  onClick={() => setHostKeyAlert(null)}
                  className="ml-auto p-0.5 text-red-300 hover:text-white"
                  title="Dismiss"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default function WebSshModal({
  sessions,
  activeSessionId,
  isMinimized,
  onSelectSession,
  onNewTab,
  onCloseSession,
  onCloseAll,
  onToggleMinimize,
  onToast
}) {
  const [isMaximized, setIsMaximized] = useState(false);
  const [sessionMeta, setSessionMeta] = useState({});

  const handleMetaChange = useCallback((sessionId, meta) => {
    setSessionMeta((prev) => ({
      ...prev,
      [sessionId]: { ...(prev[sessionId] || {}), ...meta }
    }));
  }, []);

  if (!sessions || sessions.length === 0) return null;

  const statusDotClass = (st) => {
    if (st === 'connected') return 'bg-emerald-400';
    if (st === 'connecting') return 'bg-amber-400 animate-ping';
    if (st === 'error') return 'bg-red-400';
    return 'bg-neutral-500';
  };

  return (
    <>
      {/* Minimized Floating Dock Bar (Keeps all WebSockets alive while inspecting map) */}
      {isMinimized && (
        <div className="fixed bottom-5 left-5 z-[135] flex items-center gap-1.5 bg-[#1f242c]/95 backdrop-blur-md border border-emerald-500/40 rounded-2xl px-3 py-2 shadow-2xl max-w-[calc(100vw-2.5rem)]">
          <button
            type="button"
            onClick={() => onToggleMinimize(false)}
            className="flex items-center gap-2 text-xs font-semibold text-emerald-300 hover:text-emerald-200 shrink-0"
            title="Restore SSH Terminal Window"
          >
            <TerminalIcon className="w-4 h-4 text-emerald-400" />
            <span>SSH ({sessions.length})</span>
          </button>

          <div className="h-4 w-px bg-neutral-700 mx-1 shrink-0" />

          <div className="flex items-center gap-1 overflow-x-auto">
            {sessions.map((s) => {
              const meta = sessionMeta[s.id] || {};
              const title = s.node?.name || meta.host || 'SSH Tab';
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => {
                    onSelectSession(s.id);
                    onToggleMinimize(false);
                  }}
                  className="flex items-center gap-1.5 px-2 py-1 rounded-lg bg-neutral-800/90 hover:bg-neutral-700 text-[11px] text-neutral-200 shrink-0 transition-colors"
                >
                  <span className={`w-2 h-2 rounded-full ${statusDotClass(meta.status)}`} />
                  <span className="max-w-[110px] truncate">{title}</span>
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={onCloseAll}
            className="p-1 text-neutral-400 hover:text-red-400 rounded-lg ml-1 shrink-0"
            title="Close All SSH Sessions"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Multi-Tab Terminal Modal (Kept mounted via CSS hidden when minimized) */}
      <div
        className={
          isMinimized
            ? 'hidden'
            : 'fixed inset-0 z-[140] bg-black/75 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5'
        }
      >
        <div
          className={`bg-[#161b22] border border-neutral-700/90 rounded-2xl shadow-2xl flex flex-col overflow-hidden transition-all ${
            isMaximized ? 'w-full h-full' : 'w-full max-w-5xl h-[80vh] min-h-[480px]'
          }`}
        >
          {/* Multi-Session Tab Bar + Window Controls */}
          <div className="px-2.5 pt-2 bg-[#1f242c] border-b border-neutral-800 flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-1 overflow-x-auto no-scrollbar flex-1 min-w-0">
              {sessions.map((s) => {
                const isTabActive = s.id === activeSessionId;
                const meta = sessionMeta[s.id] || {};
                const label = s.node?.name || meta.host || 'New SSH';
                return (
                  <div
                    key={s.id}
                    onClick={() => onSelectSession(s.id)}
                    className={`group flex items-center gap-2 px-3 py-2 rounded-t-xl text-xs font-medium cursor-pointer border-t border-x transition-colors shrink-0 ${
                      isTabActive
                        ? 'bg-[#161b22] text-white border-neutral-700/90'
                        : 'bg-[#161b22]/40 text-neutral-400 hover:text-neutral-200 hover:bg-[#161b22]/70 border-transparent'
                    }`}
                  >
                    <span className={`w-2 h-2 rounded-full shrink-0 ${statusDotClass(meta.status)}`} />
                    <span className="max-w-[140px] truncate">{label}</span>
                    {meta.host && s.node?.name && (
                      <span className="text-[10px] font-mono text-neutral-500 hidden md:inline">
                        ({meta.host})
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onCloseSession(s.id);
                      }}
                      className="p-0.5 rounded hover:bg-red-500/20 text-neutral-500 hover:text-red-300 transition-colors"
                      title="Close Tab"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                );
              })}

              <button
                type="button"
                onClick={onNewTab}
                className="p-1.5 mb-1 ml-1 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-lg transition-colors shrink-0"
                title="Open New SSH Tab"
              >
                <Plus className="w-4 h-4" />
              </button>
            </div>

            {/* Window Actions: Minimize, Maximize, Close All */}
            <div className="flex items-center gap-1 pb-1.5 shrink-0">
              <button
                type="button"
                onClick={() => onToggleMinimize(true)}
                className="p-1.5 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-lg transition-colors"
                title="Minimize to Bottom Dock (Keep Sessions Connected)"
              >
                <Minus className="w-4 h-4" />
              </button>

              <button
                type="button"
                onClick={() => setIsMaximized((prev) => !prev)}
                className="p-1.5 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-lg transition-colors"
                title={isMaximized ? 'Restore Window Size' : 'Maximize Terminal'}
              >
                {isMaximized ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
              </button>

              <button
                type="button"
                onClick={onCloseAll}
                className="p-1.5 text-neutral-400 hover:text-red-400 hover:bg-red-500/15 rounded-lg transition-colors"
                title="Close All SSH Tabs"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* All Session Panes Rendered Simultaneously */}
          {sessions.map((s) => (
            <SshSessionPane
              key={s.id}
              session={s}
              isActive={s.id === activeSessionId}
              isMaximized={isMaximized}
              onMetaChange={handleMetaChange}
              onToast={onToast}
            />
          ))}
        </div>
      </div>
    </>
  );
}
