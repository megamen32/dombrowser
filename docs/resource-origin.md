# Resource Origin, first implementation slice

## Architecture

Chromium is the only executor of site JavaScript. Playwright's page response
events capture already-fetched stylesheet, raster-image and font responses.
The viewer receives rrweb full snapshots and incremental mutations whose
asset URLs refer to opaque capabilities at a dedicated HTTP(S) resource origin.
The endpoint serves only captured bytes and rewrites CSS references, including
imports, fonts, image-set and custom-property URL values. No URL-fetch endpoint
or extra origin requests to upstream sites are provided.

## Feature flag

The feature is off by default. Set DOM_MIRROR_RESOURCE_ORIGIN to a dedicated
HTTPS origin with a valid certificate; HTTP is accepted only for loopback QA.
Publish only /r/<capability> to the existing engine listener. Do not expose
MCP, RPC, health, profile, or view endpoints through the resource-only domain.
Do not log the capability path. Keep the Nginx/CDN shared cache disabled.
Example (replace the hostname and loopback port with verified values):

```nginx
location ^~ /r/ {
    access_log off;
    error_log /dev/null crit;
    proxy_pass http://127.0.0.1:37863;
    proxy_set_header Cookie "";
    proxy_set_header Authorization "";
    proxy_cache off;
}
location / { return 404; }
```

The MCP Apps resourceDomains and legacy widgetCSP metadata allow only the
configured origin. Standalone viewer CSP is narrowed when enabled.
Airlock worker understands the same capability route, but its external ingress
and host CSP are not provisioned or verified by this slice.

## Safety and memory

- Random 192-bit capabilities, scoped to a browser session/tab. They are bearer
  capabilities; do not copy them into logs, analytics or public links.
- SHA-256 deduplication of immutable bytes; mutable URL aliases revalidate
  via ETag. Per-session 32 MiB, global 128 MiB, resource 8 MiB, bounded
  entries and bounded capture concurrency. No disk cache or SQLite.
- Close a tab/session to revoke capabilities and release bytes. Existing
  session lifetime/reaper bounds storage. No blind eviction of active assets;
  over-budget resources are rejected. LRU/TTL and immutable version handles
  remain future work.
- Only allowlisted passive MIME types, never JavaScript/HTML/JSON or SVG in
  this initial slice. WOFF/WOFF2 delivered as application/octet-stream is
  accepted only for an actual font request with a checked binary header. No arbitrary URL fetches, no upstream headers, no
  redirects. Dedicated origin, nosniff, sandbox, no shared cache, CORS without
  credentials. CSS parser and srcset parser are pinned dependencies.
- Late image/stylesheet failures are retried when capture revision advances.
  More complex CSS dependencies, blob resources, external SVG sanitization,
  multi-frame replay, media, decoded-body size limits and visual fallback
  need further work before general rollout.

## Tests

`cd engine && npm run test:resource-origin`

Visual fixture uses real Chromium and distinct upstream/CDN/viewer origins;
its font is DejaVu Sans (override DOM_MIRROR_TEST_FONT_FILE if needed).
It verifies cross-origin CSSOM denial, restored CSS/geometry/font/raster,
pixel comparison, mutation, and one upstream request per original asset.
The full npm suite includes these tests. The early-snapshot fixture checks that a stalled image cannot block rrweb startup at DOMContentLoaded. The MCP widget fixture runs the real bundled UI, forwards its JSON-RPC messages, enforces an origin-only CSP, and verifies stylesheet/image/font delivery and revocation without direct viewer requests to the original site.

## Release gate

Before enabling on production:
1. Provision and verify a dedicated HTTPS host and resource-only ingress.
2. Run the four-resource CSS/image/font/SVG probe in the actual ChatGPT host.
3. Prove a real site remains in DOM mode in that host; compare visual geometry
   and resources, not just tool responses.
4. Verify Airlock and standalone, bound RAM and egress, close-session cleanup,
   pending/dependency behavior, hostile CSS and oversized response handling.
5. Repair the existing AX/profile test failures and confirm the full suite.
6. Merge the reviewed change, enable the flag, verify real production and
   roll back by removing the flag if needed.

## Server-100 canary

The dedicated origin is https://assets.dombrowser.bezrabotnyi.com, with a
Let's Encrypt DNS-01 certificate. The isolated engine listens on 127.0.0.1:37864;
production remains on 37863. Nginx serves only /r/ on the new origin. Unknown
capabilities, MCP/view/control endpoints return 404, and POST returns 405.
The checked-in deploy templates describe this exact layout.

The DNS-01 hook uses the existing SpaceWeb provider integration; DNS queries
use an absolute fully qualified challenge name (provider record names remain
relative to the zone). Install the dedicated hook under
/usr/local/libexec/dombrowser-acme-dns01 before issuance/renewal.

An opt-in acceptance smoke is available as `npm run test:resource-live`.
The ephemeral mode (`DOM_MIRROR_SMOKE_EPHEMERAL=1`) creates its own temporary
test credential and engine on the canary port; stop only the canary service
before running it, and restart that service in a trap. The production engine
must stay active. The smoke mounts the real MCP Apps bundle in a loopback
host with restricted CSP, opens Pikabu, checks DOM mode, stylesheet/image
and Roboto loading, and verifies that the asset URL is revoked on close.
This exercises public HTTPS delivery but is not a substitute for checking
the actual ChatGPT host. Do not enable the production flag solely on this
fixture. The SVG and broader AX/profile work remain separate.

## Resource Proxy v2 (session-token mode)

Set `DOM_MIRROR_RESOURCE_PROXY_V2=1` together with the existing
`DOM_MIRROR_RESOURCE_ORIGIN`. The viewer receives
`/p/<session-token>/<base64url-original-url>` links. The token is created once
per browser session and revoked when that session closes. The old /r/ endpoint
remains available for the legacy mode.

The proxy reuses captured responses where possible. Cache misses are retrieved
on demand; public browsing goes through the existing public browser proxy
using Undici ProxyAgent, and registered sites retain their configured
origin allowlist. Cookie selection is made using the original browser context
for each target/redirect. This slice does not reproduce arbitrary application
Authorization headers or the full Chromium network stack.

CSS is rewritten using the final upstream URL. Raster images, fonts, SVG
images and audio/video HTTP resources can stream. Ordinary cacheable small
responses use the existing bounded byte cache. HTTP Range, HEAD, 206, 304
and 416 are preserved; media is not accumulated in that cache. Closing the
viewer request or browser session aborts the corresponding upstream stream.
Native video state synchronization, MSE, and recursive cross-origin frame
DOM are separate stages.

Canary: route /p/ to the isolated engine on 37864, leaving /r/ on 37863.
Disable proxy buffering on /p/ and keep the existing resource-only TLS origin.
Rollback: unset the v2 flag and return the /p/ route to the canary or remove it.

Tests: `cd engine && npm run test:resource-proxy`.
Live canary: the existing ephemeral smoke with
`DOM_MIRROR_RESOURCE_PROXY_V2=1`.

## Native media (direct HTTP(S) sources)

Set `DOM_MIRROR_NATIVE_MEDIA=1` with the existing Resource Proxy v2 flag.
The viewer decodes direct HTTP(S) video and audio from the same /p/ route;
it uses rrweb's existing media state and mutations instead of a new stream
protocol. It acknowledges decoded data and sends playback/seek/rate/volume
changes through the existing browser_action channel. Original media remains
authoritative. A generation-bound acknowledgement removes the JPEG crop only
for the matching current source; a new source, reset, or failed local load
falls back to pixels. MSE/blob, srcObject, protected media and arbitrary
embedded player protocols are outside this initial direct-media slice.

SVG images and WebVTT tracks use the same passive-resource proxy.
Test: `cd engine && npm run test:native-media`. The small MP4 fixture is
synthetically generated with FFmpeg testsrc2 and a sine tone; there is no
FFmpeg runtime dependency. The integrated test checks decode, zero video
overlays after readiness, the original play control, viewer pause/seek/rate/
volume operations, absence of replay feedback loops, and an external SVG.
