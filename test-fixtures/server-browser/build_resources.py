#!/usr/bin/env python3
"""Build an exact in-memory .invalid response map for the isolated Go preview.

No listener, DNS override, private URL exception, or external request is used.
Run the ordinary HTTP/browser baseline separately; this map exercises DOMBrowser.
"""
import argparse
import base64
import hashlib
import json
import mimetypes
from pathlib import Path
import uuid


def build(root, run_id):
    origins = ['https://demo.invalid', 'https://frames.invalid']
    resources = {}
    csp = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
           "img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; "
           "frame-src " + ' '.join(origins) + "; frame-ancestors " + ' '.join(origins) +
           "; object-src 'none'; base-uri 'none'; form-action 'self'")
    for origin, role in zip(origins, ['primary', 'secondary']):
        def add(path, data, mime):
            resources[origin + path] = {'body': base64.b64encode(data).decode(),
                'contentType': mime, 'contentSecurityPolicy': csp}

        for path in sorted(root.rglob('*')):
            if not path.is_file() or path.suffix not in ('.html', '.css', '.js', '.webm', '.mp4', '.json'):
                continue
            content_type = mimetypes.guess_type(path.name)[0] or 'application/octet-stream'
            if path.suffix == '.js':
                content_type = 'text/javascript'
            if content_type.startswith('text/'):
                content_type += '; charset=utf-8'
            add('/' + path.relative_to(root).as_posix(), path.read_bytes(), content_type)
        config = {'version': 1, 'runId': run_id, 'primaryOrigin': origins[0],
                  'secondaryOrigin': origins[1], 'role': role}
        add('/fixture-config.js', ('globalThis.FIXTURE_CONFIG = Object.freeze(' +
            json.dumps(config) + ');\n').encode(), 'text/javascript; charset=utf-8')
        add('/', (root / 'index.html').read_bytes(), 'text/html; charset=utf-8')
        add('/fixture', (root / 'index.html').read_bytes(), 'text/html; charset=utf-8')
    return resources


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path(__file__).parent / 'site')
    parser.add_argument('--run-id', default=uuid.uuid4().hex)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    if not args.run_id or len(args.run_id) > 100:
        raise SystemExit('run id must contain 1 to 100 characters')
    resources = build(args.root, args.run_id)
    payload = (json.dumps(resources, sort_keys=True, separators=(',', ':')) + '\n').encode()
    with args.output.open('xb') as output:
        output.write(payload)
    print(json.dumps({'runId': args.run_id, 'resources': len(resources),
        'url': 'https://demo.invalid/fixture', 'frameOrigin': 'https://frames.invalid',
        'bytes': len(payload), 'sha256': hashlib.sha256(payload).hexdigest(),
        'manifest': str(args.output), 'boundary': 'fixture-definition-only'}))


if __name__ == '__main__':
    main()
