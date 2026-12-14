"""Minimal fake network device over SSH (paramiko server) for driver tests.

Serves a prompt and canned command outputs. `legacy=True` restricts the server to
diffie-hellman-group1-sha1 + ssh-rsa, like IOS 12.2 on a Catalyst 2960G/3750E.
"""
from __future__ import annotations

import socket
import threading

import paramiko

USERNAME, PASSWORD = "netops", "lab-pass"


class _Server(paramiko.ServerInterface):
    def check_auth_password(self, username, password):
        return paramiko.AUTH_SUCCESSFUL if (username, password) == (USERNAME, PASSWORD) else paramiko.AUTH_FAILED

    def get_allowed_auths(self, username):
        return "password"

    def check_channel_request(self, kind, chanid):
        return paramiko.OPEN_SUCCEEDED if kind == "session" else paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED

    def check_channel_pty_request(self, *a, **k):
        return True

    def check_channel_shell_request(self, channel):
        return True


class FakeDevice:
    def __init__(self, prompt: str, outputs: dict[str, str] | None = None, legacy: bool = False, port: int = 0, bind: str = "127.0.0.1"):
        self.prompt = prompt
        self.outputs = outputs or {}
        self.legacy = legacy
        self.host_key = paramiko.RSAKey.generate(2048)
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind((bind, port))
        self.sock.listen(5)
        self.port = self.sock.getsockname()[1]
        self.negotiated_kex: list[str] = []
        self._stop = False
        threading.Thread(target=self._accept_loop, daemon=True).start()

    def _accept_loop(self):
        while not self._stop:
            try:
                client, _ = self.sock.accept()
            except OSError:
                return
            threading.Thread(target=self._handle, args=(client,), daemon=True).start()

    def _handle(self, client):
        t = paramiko.Transport(client)
        if self.legacy:
            opts = t.get_security_options()
            opts.kex = ("diffie-hellman-group1-sha1",)
            opts.key_types = ("ssh-rsa",)
        t.add_server_key(self.host_key)
        try:
            t.start_server(server=_Server())
        except Exception:
            return
        chan = t.accept(20)
        if chan is None:
            return
        self.negotiated_kex.append(t.kex_engine.__class__.__name__ if t.kex_engine else "?")
        chan.send(f"\r\n{self.prompt}")
        buf = ""
        try:
            while True:
                data = chan.recv(1024)
                if not data:
                    break
                buf += data.decode(errors="ignore")
                while "\n" in buf or "\r" in buf:
                    idx = min(i for i in (buf.find("\n"), buf.find("\r")) if i >= 0)
                    line, buf = buf[:idx].strip(), buf[idx + 1:].lstrip("\r\n")
                    out = self.outputs.get(line, "")
                    chan.send(f"{line}\r\n{out}{chr(13) + chr(10) if out else ''}{self.prompt}")
        except Exception:
            pass
        finally:
            for closer in (chan.close, t.close):
                try:
                    closer()
                except Exception:  # client already gone
                    pass

    def close(self):
        self._stop = True
        self.sock.close()
