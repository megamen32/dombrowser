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
  this initial slice. No arbitrary URL fetches, no upstream headers, no
  redirects. Dedicated origin, nosniff, sandbox, no shared cache, CORS without
  credentials. CSS parser and srcset parser are pinned dependencies.
- Late image/stylesheet failures are retried when capture revision advances.
  More complex CSS dependencies, blob resources, external SVG sanitization,
  multi-frame replay, media, decoded-body size limits and visual fallback
  need further work before general rollout.

## Tests

`cd engine && node --test resources/resource-origin.test.mjs resources/visual.test.mjs resources/early-snapshot.test.mjs`

Visual fixture uses real Chromium and distinct upstream/CDN/viewer origins;
its font is DejaVu Sans (override DOM_MIRROR_TEST_FONT_FILE if needed).
It verifies cross-origin CSSOM denial, restored CSS/geometry/font/raster,
pixel comparison, mutation, and one upstream request per original asset.
The full npm suite includes these tests. The early-snapshot fixture checks that a stalled image cannot block rrweb startup at DOMContentLoaded.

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

As of 2026-12-07 the proposed assets.dombrowser.bezrabotnyi.com domain returns
HTTP 502 and does not present a matching TLS certificate. Production stays
unchanged; no unsupported workaround on the GPTAdmin origin is used.
