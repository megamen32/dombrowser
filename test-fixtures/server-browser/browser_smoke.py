#!/usr/bin/env python3
"""Ordinary-browser fixture preflight. This does NOT accept DOMBrowser.

No browser installation or sandbox override is performed. Canvas/video pixel
reads below inspect the original fixture only, not a remote DOM/Screen viewer.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import threading
import time
from urllib.parse import urlsplit
from server import create_servers

ROOT = Path(__file__).resolve().parent
SNAPSHOT = '() => globalThis.__DOMBROWSER_FIXTURE__?.snapshot()'
PIXEL = """({id, x, y, video}) => {
  const source = document.getElementById(id);
  const canvas = video ? document.createElement('canvas') : source;
  if (video) {canvas.width = source.videoWidth; canvas.height = source.videoHeight;
    canvas.getContext('2d').drawImage(source, 0, 0);}
  const p = canvas.getContext('2d').getImageData(x, y, 2, 2).data;
  return [0, 1, 2].map(c => Math.round((p[c]+p[c+4]+p[c+8]+p[c+12])/4));
}"""


class Blocked(Exception):
    pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--browser', help='Existing Chromium/Chrome executable')
    parser.add_argument('--report', type=Path, default=ROOT / 'reports/fixture-browser-smoke.json')
    args = parser.parse_args()
    start = time.monotonic()
    report = {'profile': 'fixture-browser-smoke-v1', 'status': 'failed', 'cases': [],
              'dombrowserAcceptance': 'not_run', 'productionChanged': False,
              'chromiumSandbox': True, 'unexpectedHttpRequests': [], 'pageErrors': []}
    browser = context = playwright = page = None
    servers, threads, cleanup_errors = [], [], []
    phase = 'browser_availability'

    def passed(name, evidence):
        report['cases'].append({'name': name, 'status': 'passed', 'evidence': evidence})

    try:
        try:
            from playwright.sync_api import sync_playwright
        except ImportError as error:
            raise Blocked('Python Playwright is unavailable; no installation attempted') from error
        playwright = sync_playwright().start()
        candidate = args.browser or playwright.chromium.executable_path
        executable = Path(shutil.which(candidate) or candidate).expanduser().resolve()
        report['browserExecutable'] = str(executable)
        if not executable.is_file() or not os.access(executable, os.X_OK):
            raise Blocked('No executable browser at the selected path; supply --browser')
        state, servers = create_servers(ROOT / 'site', 0, 0)
        threads = [threading.Thread(target=s.serve_forever, daemon=True) for s in servers]
        for thread in threads:
            thread.start()
        report.update(runId=state.run_id, origins=state.origins)
        try:
            browser = playwright.chromium.launch(executable_path=str(executable),
                headless=True, chromium_sandbox=True, timeout=15000)
        except Exception as error:
            raise Blocked('Browser could not launch with its sandbox enabled: ' + str(error)[:1500]) from error
        report['browserVersion'] = browser.version
        context = browser.new_context(viewport={'width': 1200, 'height': 900}, service_workers='block')
        allowed = set(state.origins)

        def restrict(route):
            request = route.request
            url = urlsplit(request.url)
            if url.scheme in ('http', 'https') and f'{url.scheme}://{url.netloc}' not in allowed:
                report['unexpectedHttpRequests'].append({'method': request.method,
                    'host': url.hostname, 'path': url.path[:180]})
                route.abort('blockedbyclient')
            else:
                route.continue_()

        context.route('**/*', restrict)
        report['networkObservation'] = 'context HTTP(S), exact two origins; service workers blocked'
        page = context.new_page()
        page.on('pageerror', lambda error: report['pageErrors'].append(str(error)[:700]))
        page.set_default_timeout(6000)
        phase = 'three_documents_ready'
        page.goto(state.origins[0] + '/', wait_until='load', timeout=15000)
        page.wait_for_function("() => {const s=globalThis.__DOMBROWSER_FIXTURE__?.snapshot(); return s?.ready || s?.error;}", timeout=15000)
        initial = page.evaluate(SNAPSHOT)
        assert initial['ready'] and not initial['error'], initial
        outer = page.locator('#outer-frame').element_handle().content_frame()
        leaf = outer.locator('#inner-frame').element_handle().content_frame()
        documents = [page.evaluate(SNAPSHOT), outer.evaluate(SNAPSHOT), leaf.evaluate(SNAPSHOT)]
        assert [x['documentRole'] for x in documents] == ['main', 'frame-one', 'frame-two']
        assert [x['origin'] for x in documents] == [state.origins[0], state.origins[1], state.origins[0]]
        assert all(x['ready'] and x['runId'] == state.run_id for x in documents)
        passed(phase, {'bootIds': [x['bootId'] for x in documents], 'topology': 'A → B → A'})

        phase = 'forms_and_keyboard'
        page.locator('#text-input').fill('fixture-Ж7')
        page.locator('#text-input').press('End')
        page.locator('#text-input').press('Backspace')
        page.locator('#text-area').fill('First line\nSecond line')
        page.locator('#choice-select').select_option('beta')
        page.locator('#check-input').check()
        page.locator('#range-input').click()
        page.locator('#range-input').press('Home')
        page.locator('#range-input').press('ArrowRight')
        page.locator('#form-submit').click()
        form = page.evaluate(SNAPSHOT)
        assert form['form']['submitted'] == {'text': 'fixture-Ж', 'note': 'First line\nSecond line', 'choice': 'beta', 'checked': True, 'range': 1}
        assert form['form']['submissions'] == 1 and form['lastAction']['trusted']
        assert 'fixture-Ж' in page.locator('#form-result').inner_text()
        passed(phase, form['form'])

        phase = 'dynamic_dom_and_delayed_update'
        page.locator('#add-item').click()
        assert page.locator('#dynamic-list li').count() == 3
        page.locator('#dynamic-list button[data-item-id="3"]').click()
        assert page.evaluate(SNAPSHOT)['dynamic']['selected'] == 3
        page.locator('#remove-item').click()
        assert page.locator('#dynamic-list li').count() == 2
        page.locator('#toggle-details').click()
        assert page.locator('#dynamic-details').is_visible()
        page.locator('#schedule-update').click()
        page.wait_for_function("() => globalThis.__DOMBROWSER_FIXTURE__.snapshot().delayed.completed === 1")
        passed(phase, {'dynamic': page.evaluate(SNAPSHOT)['dynamic'], 'delayed': page.evaluate(SNAPSHOT)['delayed']})

        phase = 'canvas_pixels_and_animation'
        sample = lambda: page.evaluate(PIXEL, {'id': 'main-canvas', 'x': 60, 'y': 60, 'video': False})
        assert sample() == [211, 47, 47]
        page.locator('#canvas-step').click()
        assert sample() == [22, 163, 74]
        before = page.evaluate(SNAPSHOT)['canvas']['frameSeq']
        page.locator('#canvas-animate').click()
        page.wait_for_function('(n) => globalThis.__DOMBROWSER_FIXTURE__.snapshot().canvas.frameSeq >= n+3', arg=before)
        page.locator('#canvas-animate').click()
        canvas = page.evaluate(SNAPSHOT)['canvas']
        assert not canvas['animating'] and canvas['frameSeq'] > before
        assert sample() == [[211, 47, 47], [22, 163, 74], [37, 99, 235], [234, 179, 8]][canvas['phase']]
        passed(phase, {**canvas, 'sampleRGB': sample(), 'pixelReadScope': 'original fixture only'})

        phase = 'cross_origin_frame_input'
        outer.locator('#frame-one-input').fill('nested-Ж42')
        before = outer.evaluate(SNAPSHOT)['actionSequence']
        outer.locator('#frame-one-button').click()
        changed = outer.evaluate(SNAPSHOT)
        assert changed['actionSequence'] == before + 1 and changed['lastAction']['trusted']
        assert 'nested-Ж42' in outer.locator('#frame-one-result').inner_text()
        passed(phase, {'bootId': changed['bootId'], 'lastAction': changed['lastAction']})

        phase = 'nested_video_play_pause_and_seek_pixels'
        leaf.locator('#video-play').click()
        leaf.wait_for_function("() => {const v=document.querySelector('#nested-video'); return !v.paused && v.currentTime > .15 && v.readyState >= 2;}")
        progress = leaf.evaluate("() => {const v=document.querySelector('#nested-video'); return {currentTime:v.currentTime, decodedFrames:v.getVideoPlaybackQuality().totalVideoFrames};}")
        assert progress['decodedFrames'] > 0
        leaf.locator('#video-pause').click()
        leaf.wait_for_function("() => document.querySelector('#nested-video').paused")
        leaf.locator('#video-seek').click()
        leaf.wait_for_function("() => {const v=document.querySelector('#nested-video'); return v.paused && !v.seeking && Math.abs(v.currentTime-2.5)<.05 && v.readyState>=2;}")
        rgb = leaf.evaluate(PIXEL, {'id': 'nested-video', 'x': 24, 'y': 24, 'video': True})
        assert all(abs(a-b) <= 24 for a, b in zip(rgb, [22, 163, 74])), rgb
        assert leaf.evaluate(SNAPSHOT)['lastAction']['trusted']
        passed(phase, {'progress': progress, 'pausedSeekSeconds': 2.5, 'sampleRGB': rgb, 'pixelReadScope': 'original fixture only'})

        phase = 'scroll_resize_and_document_continuity'
        page.locator('#scroll-bottom').click()
        page.wait_for_function('() => scrollY > 500')
        scrolled = page.evaluate('() => scrollY')
        page.locator('#scroll-top').click()
        page.wait_for_function('() => scrollY === 0')
        page.set_viewport_size({'width': 860, 'height': 700})
        page.wait_for_function('() => globalThis.__DOMBROWSER_FIXTURE__.snapshot().viewport.width === 860')
        current = [page.evaluate(SNAPSHOT), outer.evaluate(SNAPSHOT), leaf.evaluate(SNAPSHOT)]
        assert [x['bootId'] for x in current] == [x['bootId'] for x in documents]
        assert page.locator('#text-input').input_value() == 'fixture-Ж'
        passed(phase, {'scrollYReached': scrolled, 'viewport': current[0]['viewport'], 'sameDocuments': True})

        phase = 'controlled_navigation'
        page.locator('#navigate-page-two').click()
        page.wait_for_url(state.origins[0] + '/page-two.html')
        page.wait_for_function("() => globalThis.__DOMBROWSER_FIXTURE__?.snapshot().ready === true")
        destination = page.evaluate(SNAPSHOT)
        assert destination['bootId'] != initial['bootId'] and destination['runId'] == state.run_id
        assert destination['documentRole'] == 'page-two'
        passed(phase, {'url': destination['url'], 'bootId': destination['bootId'], 'title': page.title()})
        phase = 'no_external_http_or_script_errors'
        assert not report['unexpectedHttpRequests'] and not report['pageErrors']
        passed(phase, {'unexpectedHttpRequests': 0, 'pageErrors': 0})
        report['status'] = 'passed'
    except Blocked as error:
        report.update(status='blocked', blocker=str(error))
    except Exception as error:
        report['cases'].append({'name': phase, 'status': 'failed', 'error': f'{type(error).__name__}: {error}'[:1800]})
    finally:
        for name, resource in [('browser', browser), ('playwright', playwright)]:
            if resource:
                try:
                    resource.close() if name == 'browser' else resource.stop()
                except Exception as error:
                    cleanup_errors.append(name + ': ' + str(error)[:300])
        for server in servers:
            server.shutdown(); server.server_close()
        for thread in threads:
            thread.join(timeout=2)
        report.update(ownedBrowserStarted=browser is not None, ownedBrowserClosed=not browser or not browser.is_connected(),
                      ownedServersStopped=all(not t.is_alive() for t in threads), cleanupErrors=cleanup_errors)
    if cleanup_errors or not report['ownedServersStopped'] or not report['ownedBrowserClosed']:
        report['status'] = 'failed'
    report['seconds'] = round(time.monotonic() - start, 3)
    report['fixtureFiles'] = {str(p.relative_to(ROOT / 'site')): hashlib.sha256(p.read_bytes()).hexdigest()
                             for p in sorted((ROOT / 'site').rglob('*')) if p.is_file()}
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({'status': report['status'], 'report': str(args.report), 'dombrowserAcceptance': 'not_run'}))
    return {'passed': 0, 'failed': 1, 'blocked': 2}[report['status']]


if __name__ == '__main__':
    raise SystemExit(main())
