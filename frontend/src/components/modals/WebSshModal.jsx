import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Terminal as TerminalIcon,
  X,
  Maximize2,
  Minimize2,
  RotateCcw,
  Power,
  Trash2,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Lock
} from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';

function isTopoForgeToken(val) {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 2 || parts[0].length < 10 || parts[1].length < 10) return false;
  try {
    const b64 = parts[0].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(b64));
    return Boolean(payload && payload.id && payload.role && payload.exp);
  } catch {
    return false;
  }
}

function getSessionToken() {
  for (const store of [window.localStorage, window.sessionStorage]) {
    try {
      for (let i = 0; i < store.length; i++) {
        const key = store.key(i);
        const raw = key ? store.getItem(key) : null;
        if (!raw) continue;
        if (isTopoForgeToken(raw)) return raw.trim();
        try {
          const parsed = JSON.parse(raw);
          if (parsed && isTopoForgeToken(parsed.token)) return parsed.token.trim();
        } catch (_) {}
      }
    } catch (_) {}
  }
  return '';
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

export default function WebSshModal({ isOpen, node, onClose, onToast }) {
  const [host, setHost] = useState('');
  const [port, setPort] = useState('22');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [privateKey, setPrivateKey] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showKeyInput, setShowKeyInput] = useState(false);

  const [status, setStatus] = useState('idle'); // idle | connecting | connected | disconnected | error
  const [statusMessage, setStatusMessage] = useState('');
  const [isMaximized, setIsMaximized] = useState(false);

  const terminalContainerRef = useRef(null);
  const termRef = useRef(null);
  const fitAddonRef = useRef(null);
  const wsRef = useRef(null);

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

  useEffect(() => {
    if (!isOpen) {
      closeWebSocket();
      if (termRef.current) {
        termRef.current.dispose();
        termRef.current = null;
        fitAddonRef.current = null;
      }
      setStatus('idle');
      setStatusMessage('');
      setPassword('');
      setPrivateKey('');
      setShowKeyInput(false);
      setIsMaximized(false);
      return;
    }

    setHost(extractInitialHost(node));
    setPort('22');
    setStatus('idle');
    setStatusMessage('');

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
      syncTerminalSize();
    });
    resizeObserver.observe(terminalContainerRef.current);

    return () => {
      resizeObserver.disconnect();
      closeWebSocket();
      term.dispose();
      termRef.current = null;
      fitAddonRef.current = null;
    };
  }, [isOpen, node, closeWebSocket, syncTerminalSize, onToast]);

  useEffect(() => {
    if (!isOpen || status === 'idle') return;
    const timer = setTimeout(() => {
      syncTerminalSize();
      termRef.current?.focus();
    }, 60);
    return () => clearTimeout(timer);
  }, [isMaximized, isOpen, status, syncTerminalSize]);

  const handleConnect = (e) => {
    if (e) e.preventDefault();
    const cleanHost = host.trim().split('/')[0];
    const cleanUser = username.trim();
    if (!cleanHost || !cleanUser) {
      onToast?.('Host IP/hostname and username are required');
      return;
    }

    const token = getSessionToken();
    if (!token) {
      setStatus('error');
      setStatusMessage('Session expired. Please log in again.');
      return;
    }

    closeWebSocket();
    setStatus('connecting');
    setStatusMessage(`Connecting to ${cleanUser}@${cleanHost}:${port || 22}...`);

    requestAnimationFrame(() => {
      fitAddonRef.current?.fit();
      const cols = termRef.current?.cols || 100;
      const rows = termRef.current?.rows || 30;

      termRef.current?.writeln(
        `\x1b[36m[TopoForge Web-SSH]\x1b[0m Opening session to \x1b[1m${cleanUser}@${cleanHost}:${port || 22}\x1b[0m...`
      );

      const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${wsProto}//${window.location.host}/api/ssh-ws?token=${encodeURIComponent(token)}`;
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
        } else if (msg.type === 'status') {
          setStatus(msg.status);
          setStatusMessage(msg.message || '');
          if (msg.status === 'connected') {
            requestAnimationFrame(() => {
              syncTerminalSize();
              termRef.current?.focus();
            });
          } else if (msg.status === 'disconnected') {
            termRef.current?.writeln(`\r\n\x1b[33m[${msg.message || 'Session closed'}]\x1b[0m`);
          }
        } else if (msg.type === 'error') {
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
  };

  const handleDisconnect = () => {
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

  if (!isOpen) return null;

  const badgeStyles = {
    idle: 'bg-neutral-800 text-neutral-300 border-neutral-700',
    connecting: 'bg-amber-500/15 text-amber-300 border-amber-500/40',
    connected: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40',
    disconnected: 'bg-neutral-800 text-neutral-400 border-neutral-700',
    error: 'bg-red-500/15 text-red-300 border-red-500/40'
  };

  const badgeLabels = {
    idle: 'Ready',
    connecting: 'Connecting...',
    connected: 'Connected',
    disconnected: 'Disconnected',
    error: 'Error'
  };

  return (
    <div
      className="fixed inset-0 z-[140] bg-black/75 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && status !== 'connected') {
          onClose();
        }
      }}
    >
      <div
        className={`bg-[#161b22] border border-neutral-700/90 rounded-2xl shadow-2xl flex flex-col overflow-hidden transition-all ${
          isMaximized ? 'w-full h-full' : 'w-full max-w-4xl h-[78vh] min-h-[460px]'
        }`}
      >
        <div className="px-4 py-2.5 bg-[#1f242c] border-b border-neutral-800 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-7 h-7 rounded-lg bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center shrink-0">
              <TerminalIcon className="w-4 h-4 text-emerald-400" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-sm font-semibold text-white truncate">
                  {node?.name || 'SSH Terminal'}
                </span>
                <span
                  className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-medium border ${
                    badgeStyles[status]
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      status === 'connected'
                        ? 'bg-emerald-400 animate-pulse'
                        : status === 'connecting'
                        ? 'bg-amber-400 animate-ping'
                        : status === 'error'
                        ? 'bg-red-400'
                        : 'bg-neutral-500'
                    }`}
                  />
                  {badgeLabels[status]}
                </span>
              </div>
              {statusMessage && (
                <div className="text-[11px] text-neutral-400 truncate mt-0.5">{statusMessage}</div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {status !== 'idle' && (
              <>
                <button
                  type="button"
                  onClick={handleCopySelection}
                  className="p-1.5 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-lg transition-colors"
                  title="Copy Selected Text (Ctrl+Shift+C)"
                >
                  <Copy className="w-4 h-4" />
                </button>

                <button
                  type="button"
                  onClick={() => termRef.current?.clear()}
                  className="p-1.5 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-lg transition-colors"
                  title="Clear Terminal Screen"
                >
                  <Trash2 className="w-4 h-4" />
                </button>

                {status === 'connected' || status === 'connecting' ? (
                  <button
                    type="button"
                    onClick={handleDisconnect}
                    className="flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-red-300 bg-red-500/15 hover:bg-red-500/25 border border-red-500/30 rounded-lg transition-colors ml-1"
                    title="Disconnect SSH Session"
                  >
                    <Power className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">Disconnect</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setStatus('idle')}
                    className="flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-blue-300 bg-blue-500/15 hover:bg-blue-500/25 border border-blue-500/30 rounded-lg transition-colors ml-1"
                    title="Change Credentials or Reconnect"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">Reconnect</span>
                  </button>
                )}
              </>
            )}

            <button
              type="button"
              onClick={() => setIsMaximized((prev) => !prev)}
              className="p-1.5 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-lg transition-colors ml-1"
              title={isMaximized ? 'Restore Window Size' : 'Maximize Terminal'}
            >
              {isMaximized ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
            </button>

            <button
              type="button"
              onClick={onClose}
              className="p-1.5 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-lg transition-colors"
              title="Close Terminal"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {status === 'idle' && (
          <div className="flex-1 overflow-y-auto p-6 flex items-center justify-center bg-[#0d1117]">
            <form
              onSubmit={handleConnect}
              className="w-full max-w-md bg-[#161b22] border border-neutral-800 rounded-2xl p-6 shadow-xl space-y-4"
            >
              <div className="flex items-center gap-2 text-sm font-semibold text-white pb-2 border-b border-neutral-800">
                <Lock className="w-4 h-4 text-emerald-400" />
                <span>SSH Session Credentials</span>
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
                  autoFocus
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

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2 text-xs font-medium text-neutral-300 hover:text-white bg-neutral-800 hover:bg-neutral-700 rounded-lg transition-colors"
                >
                  Cancel
                </button>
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

        <div
          className={
            status === 'idle'
              ? 'hidden'
              : 'flex-1 min-h-0 p-2.5 bg-[#0d1117] flex flex-col overflow-hidden'
          }
        >
          <div ref={terminalContainerRef} className="w-full h-full" />
        </div>
      </div>
    </div>
  );
}
