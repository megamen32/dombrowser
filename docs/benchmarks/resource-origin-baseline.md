# Resource Origin measurements (server 100, 2026-12-07)

## Baseline, a578eba
Real Pikabu: 12,670 recorded DOM nodes, 79 inline stylesheets / 82,772
bytes, external main stylesheet CSSOM SecurityError, 51 image elements,
zero embedded image payloads. Normal Chromium used Roboto/Open Sans.

## Resource slice, isolated
Real Pikabu capture: cross-origin main CSS 706,371 bytes, 24 captured
responses, 23 unique blobs / 1,562,321 bytes; 11 of 15 rewritten image
references in the recorded full snapshot ready. No capture failures in that
sample. Existing hybrid fallback prevented delivery in that particular run.
Subsequent real-site run had no usable full snapshot; do not treat capture
metrics as a verified end-to-end live preview.

Deterministic two-origin fixture: exact measured geometry and font, 0
pixels exceeding RGB difference threshold 20 at 420x240, CSS, import, TTF
and raster all fetched from upstream exactly once. Dynamic image mutation
also replayed. 4 initial contract tests RED, then GREEN.

Full baseline npm test: 12/17 passed, five failures.
Candidate before adding visual fixture to npm test: 16/21 passed, same
five test names (native frame AX, hybrid stale ref, live viewer AX,
owner profile, and two-owner AX actions). Visual fixture passed separately.
No production deployment or real ChatGPT CSP validation performed.

Additional RED/GREEN regression: rrweb defaults to waiting for full load.
On the real Pikabu page, readyState remained interactive and takeFullSnapshot
failed with "please take full snapshot after start recording". A fixture
with a stalled image reproduced the defect. recordAfter: DOMContentLoaded
passes that test. The next live Pikabu navigation timed out at the existing
16-second timeout; the real-site visual gate is still open.

## Public HTTPS canary acceptance (2026-12-07)

- Dedicated TLS origin: assets.dombrowser.bezrabotnyi.com; valid Let's Encrypt
  certificate, Nginx resource-only route, separate engine on port 37864.
  Root, MCP, viewer and control paths return 404; POST to /r/ returns 405.
- Real bundled MCP Apps UI in a loopback host with restricted CSP: fixture
  CSS, image and font all load, each upstream request occurs exactly once,
  and resource capability is revoked after close.
- Real Pikabu smoke through the public HTTPS origin: 8,618 reconstructed
  elements, external stylesheet applied, 15 raster responses and 3 WOFF2
  responses succeeded (three loaded Roboto faces). Both visible image
  elements loaded; 13 of 48 total image elements had loaded mirrored images
  at the measurement point. The viewer remained in DOM mode.
  13 requests returned 503 (pending/unavailable resources); SVG and media
  remain unsupported in this slice. No claim of whole-page pixel equality.
- Font response inspection showed Pikabu serves WOFF2 as
  application/octet-stream. Added RED/GREEN capture regression with a
  strict font-request and binary-header check. All 8 resource-origin
  tests pass. Prior unrelated AX/profile failures are not resolved here.
- Real-site smoke revoked the CSS capability after closing the session.
  One preceding navigation attempt timed out at the existing 16s limit.
- This is a real site with the real MCP Apps bundle, but the host used for
  the test is a local CSP harness, not the actual ChatGPT client.
  The production engine and its existing connector are unchanged.

## Resource Proxy v2 canary (2026-12-07)

- Session-token /p route: unit fixtures cover lazy CSS/redirect, query and
  fragment rewriting, same-session cookies, captured cache reuse, separate
  tokens, large media (20 MiB), HEAD/206/416, cancellation, revocation,
  and reuse of public browser network restrictions.
- Real MCP Apps bundle, restricted local host: resource and display-overlay
  regression tests pass with v2 enabled.
- Public HTTPS live Pikabu smoke: a first run did not load the CSS
  (network/browser resource errors). A retry with additional diagnostic
  probes passed: 8,718 reconstructed elements, external CSS, 28 image
  responses, one Roboto face, two of three visible images loaded at the
  sampling instant, 30 successful resource responses, DOM mode, token
  revocation on close. This is not a whole-page visual equality assertion.
- Real ChatGPT host and native media state synchronization remain
  separate acceptance checks.

## Native direct media (2026-12-07)

The real MCP Apps bundle in a local CSP host with media-src enabled decoded
a generated H.264/AAC MP4 through the session Resource Proxy. The viewer
acknowledged decoded data and the video pixel overlay disappeared. The
original DOM play button started native playback; viewer media element
pause, seek, speed and volume changes reached the original document.
The existing 20 MiB Range/206/416 and cancellation tests remained green.
External SVG loaded as an image (not executable site content).
The deterministic fixture changes media properties programmatically to
exercise the events used by native controls; it is not a test of every
native control's pointer or keyboard hit area. Actual host CSP support
must be verified separately. No MSE/WebRTC/canvas transport added.

## UI action latency (2026-12-07)

The canonical viewer opts into a lightweight UI acknowledgement instead of
collecting AX after each action. Agent consumers retain the full summary.
The lazy Resource Proxy v2 also removes the capture-idle wait from DOM
snapshot delivery; v1 retains that wait. Existing input ordering is preserved.

On the server-100 demo fixture (six clicks per mode), p50 was 82.7 ms
with the full summary and 61.7 ms with the receipt; payloads were 2407
and 226 bytes. A deterministic 350 ms delay injected into AX collection
did not affect the receipt (32 ms, zero AX calls). These are local engine
measurements, not the end-to-end ChatGPT transport. The 14-test resource
suite initially passed 13/14 with a Playwright screenshot timeout; the
visual test passed separately on retry with zero pixel difference.
