#!/usr/bin/env python3
"""Two-origin, dependency-free HTTP fixture. Never a production launcher."""
from __future__ import annotations

import argparse
from collections import deque
from functools import partial
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
from pathlib import Path
import re
import signal
import threading
import time
from urllib.parse import unquote, urlsplit
import uuid


class State:
    def __init__(self, root: Path):
        self.root = root.resolve()
        self.run_id = uuid.uuid4().hex
        self.origins: list[str] = []
        self.allowed_hosts: set[str] = set()
        self.requests = deque(maxlen=400)
        self.lock = threading.Lock()
        self.started = time.monotonic()

    def record(self, method: str, path: str, status: int, role: str):
        if path.startswith('/__fixture/'):
            return
        with self.lock:
            self.requests.append({'method': method, 'path': path[:180],
                                  'status': status, 'originRole': role})


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    server_version = 'DOMBrowserFixture/1'

    def __init__(self, *args, state: State, role: str, **kwargs):
        self.state, self.role = state, role
        super().__init__(*args, **kwargs)

    def log_message(self, *_args):
        pass

    def reply(self, status: int, data: bytes = b'', content_type='application/json',
              extra: dict | None = None):
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('Cross-Origin-Resource-Policy', 'cross-origin')
        self.send_header('Content-Security-Policy',
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
            "img-src 'self' data: blob:; media-src 'self' blob:; "
            "connect-src 'self'; frame-src " + ' '.join(self.state.origins) +
            "; frame-ancestors " + ' '.join(self.state.origins) +
            "; object-src 'none'; base-uri 'none'; form-action 'self'")
        for key, value in (extra or {}).items():
            self.send_header(key, str(value))
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(data)
        self.state.record(self.command, urlsplit(self.path).path, status, self.role)

    def object(self, status: int, value, extra=None):
        self.reply(status, json.dumps(value, ensure_ascii=False).encode(), extra=extra)

    def trusted_host(self):
        return self.headers.get('Host', '').lower() in self.state.allowed_hosts

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        if not self.trusted_host():
            return self.object(421, {'error': 'unexpected fixture Host'})
        raw_path = urlsplit(self.path).path
        if raw_path == '/__fixture/health':
            return self.object(200, {'fixtureVersion': 1, 'runId': self.state.run_id,
                'primaryOrigin': self.state.origins[0],
                'secondaryOrigin': self.state.origins[1], 'role': self.role})
        if raw_path == '/__fixture/requests':
            with self.state.lock:
                entries = list(self.state.requests)
            return self.object(200, {'runId': self.state.run_id, 'requests': entries,
                                    'capacity': 400})
        if raw_path == '/fixture-config.js':
            config = {'version': 1, 'runId': self.state.run_id,
                      'primaryOrigin': self.state.origins[0],
                      'secondaryOrigin': self.state.origins[1], 'role': self.role}
            data = ('globalThis.FIXTURE_CONFIG = Object.freeze(' +
                    json.dumps(config) + ');\n').encode()
            return self.reply(200, data, 'text/javascript; charset=utf-8')
        if raw_path == '/__fixture/failure':
            return self.object(503, {'error': 'intentional fixture failure'})
        decoded = unquote(raw_path)
        if '\x00' in decoded or '\\' in decoded:
            return self.object(400, {'error': 'invalid fixture path'})
        parts = decoded.split('/')
        if '..' in parts:
            return self.object(403, {'error': 'path outside fixture'})
        relative = decoded.lstrip('/') or 'index.html'
        path = (self.state.root / relative).resolve()
        if not path.is_relative_to(self.state.root) or not path.is_file():
            return self.object(404, {'error': 'fixture file not found'})
        data = path.read_bytes()
        content_type = mimetypes.guess_type(path.name)[0] or 'application/octet-stream'
        if content_type.startswith('text/') or path.suffix in ('.js', '.mjs'):
            content_type = ('text/javascript' if path.suffix in ('.js', '.mjs')
                            else content_type) + '; charset=utf-8'
        extra = {'Accept-Ranges': 'bytes',
                 'ETag': '"' + hashlib.sha256(data).hexdigest() + '"'}
        byte_range = self.headers.get('Range')
        if byte_range:
            match = re.fullmatch(r'bytes=(\d*)-(\d*)', byte_range.strip())
            if not match or not any(match.groups()) or not data:
                return self.reply(416, b'', extra={'Content-Range': f'bytes */{len(data)}'})
            first, last = match.groups()
            if first:
                start = int(first)
                stop = min(int(last), len(data) - 1) if last else len(data) - 1
            else:
                length = int(last)
                start, stop = max(0, len(data) - length), len(data) - 1
                if length == 0:
                    start = len(data)
            if start >= len(data) or stop < start:
                return self.reply(416, b'', extra={'Content-Range': f'bytes */{len(data)}'})
            extra['Content-Range'] = f'bytes {start}-{stop}/{len(data)}'
            return self.reply(206, data[start:stop + 1], content_type, extra)
        return self.reply(200, data, content_type, extra)

    def do_POST(self):
        if not self.trusted_host():
            return self.object(421, {'error': 'unexpected fixture Host'})
        if urlsplit(self.path).path != '/__fixture/echo':
            return self.object(404, {'error': 'unknown fixture action'})
        if self.headers.get('Origin') not in self.state.origins:
            return self.object(403, {'error': 'unexpected fixture Origin'})
        try:
            length = int(self.headers.get('Content-Length', '-1'))
            if length < 0 or length > 16384:
                raise ValueError()
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict):
                raise ValueError()
        except (ValueError, json.JSONDecodeError):
            return self.object(400, {'error': 'invalid fixture JSON'})
        return self.object(200, {'echo': body, 'runId': self.state.run_id,
                                'role': self.role})


def create_servers(root: Path, primary_port=0, secondary_port=0):
    state = State(root)
    servers = []
    for role, port in [('primary', primary_port), ('secondary', secondary_port)]:
        server = ThreadingHTTPServer(('127.0.0.1', port),
            partial(Handler, state=state, role=role))
        server.daemon_threads = True
        servers.append(server)
    # Different host names create different sites without external DNS.
    state.origins = [f'http://127.0.0.1:{servers[0].server_port}',
                     f'http://localhost:{servers[1].server_port}']
    state.allowed_hosts = {urlsplit(origin).netloc for origin in state.origins}
    state.allowed_hosts.update({f'127.0.0.1:{servers[1].server_port}',
                                f'localhost:{servers[0].server_port}'})
    return state, servers


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, default=4173)
    parser.add_argument('--frame-port', type=int, default=4174)
    parser.add_argument('--root', type=Path, default=Path(__file__).parent / 'site')
    args = parser.parse_args()
    state, servers = create_servers(args.root, args.port, args.frame_port)
    stop = threading.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())
    threads = [threading.Thread(target=server.serve_forever, daemon=True)
               for server in servers]
    for thread in threads:
        thread.start()
    print(json.dumps({'fixtureVersion': 1, 'runId': state.run_id,
        'url': state.origins[0] + '/', 'frameOrigin': state.origins[1],
        'bind': 'loopback-only', 'externalDependencies': []}), flush=True)
    try:
        stop.wait()
    finally:
        for server in servers:
            server.shutdown()
            server.server_close()
        for thread in threads:
            thread.join(timeout=2)


if __name__ == '__main__':
    main()
