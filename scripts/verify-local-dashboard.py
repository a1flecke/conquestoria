#!/usr/bin/env python3
"""Permanent web dashboard for Conquestoria local verification (#2166).

Usage:
  python3 -B scripts/verify-local-dashboard.py [--host 127.0.0.1] [--port 4783] [--open]
  python3 -B scripts/verify-local-dashboard.py --snapshot [--window 24h] [--slice kind]
"""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ipaddress
import json
from pathlib import Path
import re
import secrets
import socket
import subprocess
import sys
from urllib.parse import parse_qs, urlparse
import webbrowser

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from dashboard.data import (
    ADMISSION_ROOT,
    SLICES,
    WINDOWS,
    cleanup_abandoned_marker,
    collect_snapshot,
    read_durable_log,
    stop_authorized_pid,
)

UI_HTML_PATH = SCRIPTS_DIR / 'dashboard' / 'ui.html'


def make_handler(*, token, repo_root=None, admission_root=ADMISSION_ROOT, lease_scope_dir=None):
    html_bytes = UI_HTML_PATH.read_text(encoding='utf-8').replace('__CSRF_TOKEN__', token).encode('utf-8')

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return

        def _send_json(self, payload, status=200):
            body = json.dumps(payload).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            parsed = urlparse(self.path)
            if parsed.path in ('/', '/index.html'):
                self.send_response(200)
                self.send_header('Content-Type', 'text/html; charset=utf-8')
                self.send_header('Cache-Control', 'no-store')
                self.send_header('Content-Length', str(len(html_bytes)))
                self.end_headers()
                self.wfile.write(html_bytes)
                return
            if parsed.path == '/api/state':
                qs = parse_qs(parsed.query)
                window = qs.get('window', ['24h'])[0]
                slice_by = qs.get('slice', ['kind'])[0]
                data = collect_snapshot(
                    repo_root=repo_root,
                    admission_root=admission_root,
                    lease_scope_dir=lease_scope_dir,
                    window=window,
                    slice_by=slice_by,
                )
                self._send_json(data)
                return
            if parsed.path == '/api/log':
                qs = parse_qs(parsed.query)
                worktree = qs.get('worktree', [''])[0]
                scope = qs.get('scope', [''])[0]
                lines = int(qs.get('lines', ['200'])[0] or 200)
                res = read_durable_log(worktree, scope, lines=lines, repo_root=repo_root)
                self._send_json(res, status=200 if res['ok'] else 400)
                return
            self._send_json({'ok': False, 'error': 'Not found'}, status=404)

        def do_POST(self):
            if self.headers.get('X-Dashboard-Token') != token:
                self._send_json({'ok': False, 'error': 'Missing or invalid dashboard token.'}, status=403)
                return
            length = int(self.headers.get('Content-Length', '0') or 0)
            raw = self.rfile.read(min(length, 65536))
            try:
                body = json.loads(raw.decode('utf-8') or '{}')
            except json.JSONDecodeError:
                self._send_json({'ok': False, 'error': 'Invalid JSON payload.'}, status=400)
                return
            parsed = urlparse(self.path)
            if parsed.path == '/api/stop':
                pid = body.get('pid')
                if not isinstance(pid, int) or pid <= 1:
                    self._send_json({'ok': False, 'error': 'Invalid PID.'}, status=400)
                    return
                res = stop_authorized_pid(
                    pid,
                    force=bool(body.get('force', False)),
                    repo_root=repo_root,
                    admission_root=admission_root,
                    lease_scope_dir=lease_scope_dir,
                )
                self._send_json(res, status=200 if res['ok'] else 403)
                return
            if parsed.path == '/api/cleanup-abandoned':
                res = cleanup_abandoned_marker(
                    str(body.get('worktree', '')),
                    str(body.get('scope', '')),
                    repo_root=repo_root,
                )
                self._send_json(res, status=200 if res['ok'] else 400)
                return
            self._send_json({'ok': False, 'error': 'Not found'}, status=404)

    return Handler


def detect_tailscale_ip():
    """Return the host's Tailscale CGNAT IPv4 (100.64.0.0/10) from ifconfig, or None."""
    cgnat = ipaddress.ip_network('100.64.0.0/10')
    try:
        out = subprocess.check_output(['ifconfig'], text=True, stderr=subprocess.DEVNULL, timeout=3)
    except (OSError, subprocess.SubprocessError):
        return None
    in_tunnel = False
    fallback = None
    for line in out.splitlines():
        if line and not line[0].isspace():
            iface = line.split(':', 1)[0]
            in_tunnel = iface.startswith(('utun', 'tailscale'))
            continue
        m = re.search(r'\binet\s+(100\.\d+\.\d+\.\d+)\b', line)
        if not m:
            continue
        try:
            addr = ipaddress.ip_address(m.group(1))
        except ValueError:
            continue
        if addr in cgnat:
            if in_tunnel:
                return str(addr)
            if fallback is None:
                fallback = str(addr)
    return fallback


def detect_tailscale_magic_dns():
    """Return the host's Tailscale MagicDNS FQDN (*.ts.net) without calling tailscale CLI, or None."""
    ts_domain = None
    try:
        dns_out = subprocess.check_output(['scutil', '--dns'], text=True, stderr=subprocess.DEVNULL, timeout=3)
        m = re.search(r'\b(?:search domain\[\d+\]|domain)\s*:\s*([a-zA-Z0-9-]+\.ts\.net)\.?\b', dns_out)
        if m:
            ts_domain = m.group(1).lower()
    except (OSError, subprocess.SubprocessError):
        pass

    if not ts_domain:
        try:
            resolv = Path('/etc/resolv.conf').read_text(encoding='utf-8')
            m = re.search(r'\b([a-zA-Z0-9-]+\.ts\.net)\b', resolv)
            if m:
                ts_domain = m.group(1).lower()
        except OSError:
            pass

    if not ts_domain:
        return None

    host_label = None
    try:
        raw = subprocess.check_output(['scutil', '--get', 'LocalHostName'], text=True, stderr=subprocess.DEVNULL, timeout=3).strip()
        if raw:
            host_label = raw.lower()
    except (OSError, subprocess.SubprocessError):
        pass
    if not host_label:
        host_label = socket.gethostname().split('.', 1)[0].lower()

    if not host_label:
        return None

    candidate = f'{host_label}.{ts_domain}'
    cgnat = ipaddress.ip_network('100.64.0.0/10')
    try:
        resolved = ipaddress.ip_address(socket.gethostbyname(candidate))
        if resolved in cgnat:
            return candidate
    except (OSError, ValueError):
        pass
    return None


def detect_tailscale_host():
    """Prefer Tailscale MagicDNS (*.ts.net); fall back to Tailscale 100.64.0.0/10 IP."""
    return detect_tailscale_magic_dns() or detect_tailscale_ip()


def create_server(*, host='127.0.0.1', port=4783, token=None, repo_root=None,
                  admission_root=ADMISSION_ROOT, lease_scope_dir=None):
    csrf = token or secrets.token_urlsafe(24)
    handler = make_handler(
        token=csrf,
        repo_root=repo_root,
        admission_root=admission_root,
        lease_scope_dir=lease_scope_dir,
    )
    server = ThreadingHTTPServer((host, port), handler)
    return server, csrf


def main(argv=None):
    import signal
    import threading

    parser = argparse.ArgumentParser(description='Conquestoria Local Verification Monitor')
    parser.add_argument('--host', default='127.0.0.1', help='Bind host (use 0.0.0.0 for Tailscale access)')
    parser.add_argument('--port', type=int, default=4783)
    parser.add_argument('--open', dest='open_browser', action='store_true')
    parser.add_argument('--snapshot', action='store_true')
    parser.add_argument('--window', choices=tuple(WINDOWS), default='24h')
    parser.add_argument('--slice', dest='slice_by', choices=SLICES, default='kind')
    parsed = parser.parse_args(argv)

    if parsed.snapshot:
        print(json.dumps(collect_snapshot(window=parsed.window, slice_by=parsed.slice_by), indent=2))
        return 0

    server, _ = create_server(host=parsed.host, port=parsed.port)
    actual_port = server.server_address[1]
    if parsed.host in ('0.0.0.0', '::'):
        local_url = f'http://127.0.0.1:{actual_port}'
        ts_host = detect_tailscale_host()
        extra = f' | Tailscale: http://{ts_host}:{actual_port}' if ts_host else ''
        print(f'Conquestoria Verification Monitor running at {local_url}{extra} (Ctrl-C to stop)', flush=True)
    else:
        local_url = f'http://{parsed.host}:{actual_port}'
        print(f'Conquestoria Verification Monitor running at {local_url} (Ctrl-C to stop)', flush=True)

    def _handle_term(_signum, _frame):
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _handle_term)

    if parsed.open_browser:
        webbrowser.open(local_url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == '__main__':
    sys.exit(main())
