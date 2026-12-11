#!/usr/bin/env python3
"""Verify fixture files, local HTTP origins/ranges and decoded bundled media.

This is fixture preflight, not DOMBrowser rendering acceptance.
"""
from __future__ import annotations
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import threading
import time
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import build_opener, ProxyHandler, Request
from html.parser import HTMLParser
from server import create_servers

ROOT = Path(__file__).parent


class AssetParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.urls = []

    def handle_starttag(self, tag, attrs):
        for key, value in attrs:
            if key in ('src', 'href', 'poster') and value:
                self.urls.append(value)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--report', type=Path, default=ROOT / 'reports' / 'fixture-preflight.json')
    args = parser.parse_args()
    start = time.monotonic()
    state, servers = create_servers(ROOT / 'site')
    threads = [threading.Thread(target=s.serve_forever, daemon=True) for s in servers]
    for thread in threads:
        thread.start()
    opener = build_opener(ProxyHandler({}))
    cases = []

    def get(path, origin=0, headers=None, method='GET', body=None):
        request = Request(state.origins[origin] + path, headers=headers or {},
                          method=method, data=body)
        try:
            response = opener.open(request, timeout=4)
        except HTTPError as error:
            response = error
        with response:
            return response.status, dict(response.headers), response.read()

    def check(name, run):
        try:
            result = run()
            cases.append({'name': name, 'status': 'passed', 'evidence': result})
        except Exception as error:
            cases.append({'name': name, 'status': 'failed',
                          'error': f'{type(error).__name__}: {error}'[:700]})

    def origins():
        configs = []
        for i in range(2):
            status, _, raw = get('/fixture-config.js', i)
            assert status == 200
            text = raw.decode()
            match = re.fullmatch(r'globalThis\.FIXTURE_CONFIG = Object\.freeze\((.*)\);\n', text)
            assert match
            config = json.loads(match[1])
            assert config['primaryOrigin'] == state.origins[0]
            assert config['secondaryOrigin'] == state.origins[1]
            assert config['runId'] == state.run_id
            assert config['role'] == ('primary' if i == 0 else 'secondary')
            configs.append(config)
        assert urlsplit(state.origins[0]).hostname != urlsplit(state.origins[1]).hostname
        return {'origins': state.origins, 'roles': [x['role'] for x in configs]}

    def pages():
        evidence = []
        for name in ('index.html', 'frame-one.html', 'frame-two.html', 'page-two.html'):
            for origin in range(2):
                status, headers, raw = get('/' + name, origin)
                assert status == 200 and len(raw) > 200, (name, status)
                assert headers['Content-Type'].startswith('text/html')
                assets = AssetParser()
                assets.feed(raw.decode())
                for url in assets.urls:
                    assert not url.startswith(('http:', 'https:', '//')), (name, url)
                evidence.append({'file': name, 'role': origin, 'bytes': len(raw)})
        return evidence

    def scripts():
        node = shutil.which('node')
        assert node, 'node unavailable for JavaScript syntax checking'
        files = sorted((ROOT / 'site').glob('*.js'))
        assert len(files) >= 5
        for path in files:
            result = subprocess.run([node, '--input-type=module', '--check'],
                                    input=path.read_text(), capture_output=True,
                                    text=True, timeout=8)
            assert result.returncode == 0, (path.name, result.stderr[:500])
            status, headers, raw = get('/' + path.name)
            assert status == 200 and raw == path.read_bytes()
            assert headers['Content-Type'].startswith('text/javascript')
        return [p.name for p in files]

    def media():
        manifest = json.loads((ROOT / 'site/media/manifest.json').read_text())
        ffmpeg = shutil.which('ffmpeg')
        assert ffmpeg, 'ffmpeg unavailable for actual media decode'
        checks = []
        for entry in manifest['files']:
            path = ROOT / 'site' / entry['path']
            data = path.read_bytes()
            assert hashlib.sha256(data).hexdigest() == entry['sha256']
            status, headers, raw = get('/' + entry['path'], headers={'Range': 'bytes=17-80'})
            assert status == 206 and raw == data[17:81]
            assert headers['Content-Range'] == f'bytes 17-80/{len(data)}'
            status, headers, raw = get('/' + entry['path'], method='HEAD')
            assert status == 200 and raw == b'' and int(headers['Content-Length']) == len(data)
            status, _, raw = get('/' + entry['path'], headers={'Range': 'bytes=-31'})
            assert status == 206 and raw == data[-31:]
            status, _, _ = get('/' + entry['path'], headers={'Range': f'bytes={len(data)}-'})
            assert status == 416
            phases = []
            for phase in manifest['phases']:
                result = subprocess.run([ffmpeg, '-hide_banner', '-loglevel', 'error',
                    '-ss', str(phase['time']), '-i', str(path), '-frames:v', '1',
                    '-vf', 'crop=2:2:24:24,format=rgb24', '-threads', '1',
                    '-f', 'rawvideo', 'pipe:1'], capture_output=True, timeout=10)
                assert result.returncode == 0 and len(result.stdout) == 12, result.stderr[:200]
                rgb = [round(sum(result.stdout[c::3]) / 4) for c in range(3)]
                assert all(abs(a - b) <= 24 for a, b in zip(rgb, phase['rgb'])), rgb
                phases.append({'time': phase['time'], 'name': phase['name'], 'decodedRGB': rgb})
            checks.append({'file': entry['path'], 'sha256': entry['sha256'],
                           'rangeAndHead': True, 'decodedPhases': phases})
        return checks

    def controlled_responses():
        status, _, _ = get('/__fixture/failure')
        assert status == 503
        status, _, raw = get('/__fixture/echo', headers={
            'Origin': state.origins[0], 'Content-Type': 'application/json'},
            method='POST', body=json.dumps({'text': 'DOM → Screen → DOM'}).encode())
        assert status == 200 and json.loads(raw)['echo']['text'] == 'DOM → Screen → DOM'
        status, _, _ = get('/%2e%2e/server.py')
        assert status == 403
        return {'intentionalFailure': 503, 'localEcho': True, 'outsidePathRejected': True}

    try:
        for name, run in [('two_local_origins', origins), ('four_local_documents', pages),
                          ('served_javascript_syntax', scripts), ('video_decode_and_seek_ranges', media),
                          ('controlled_http_responses', controlled_responses)]:
            check(name, run)
    finally:
        for server in servers:
            server.shutdown()
            server.server_close()
        for thread in threads:
            thread.join(timeout=2)
    stopped = all(not thread.is_alive() for thread in threads)
    cases.append({'name': 'owned_servers_cleanup', 'status': 'passed' if stopped else 'failed',
                  'evidence': {'ownedServersStopped': stopped}})
    status = 'passed' if all(c['status'] == 'passed' for c in cases) else 'failed'
    report = {'profile': 'fixture-http-media-preflight-v1', 'status': status,
        'seconds': round(time.monotonic() - start, 3), 'cases': cases,
        'fixtureFiles': {str(p.relative_to(ROOT / 'site')): hashlib.sha256(p.read_bytes()).hexdigest()
                         for p in sorted((ROOT / 'site').rglob('*')) if p.is_file()},
        'realBrowserSmoke': 'not_run_by_this_command', 'dombrowserAcceptance': 'not_run',
        'productionChanged': False, 'ownedServersStopped': stopped}
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({'profile': report['profile'], 'status': status, 'seconds': report['seconds'],
        'cases': [{'name': c['name'], 'status': c['status'], **({'error': c['error']} if 'error' in c else {})}
                  for c in cases], 'report': str(args.report),
        'dombrowserAcceptance': 'not_run', 'ownedServersStopped': report['ownedServersStopped']}))
    raise SystemExit(0 if status == 'passed' else 1)


if __name__ == '__main__':
    main()
