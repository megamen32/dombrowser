# Mirror memory and transport

- rrweb history retains compact per-event buffers, gzip level 1 for events >=4096 bytes when compression is beneficial. The logical history budget remains 16 MB, with at most one 8 MB event of headroom while a replacement snapshot is pending. Overflow switches to pixel fallback rather than retaining unbounded history. Wire events remain ordinary rrweb objects.
- SSE backpressure waits clean up both drain and close listeners on every outcome.
- Mirror dedup compares metadata, event cursor/count and JPEG strings without serializing the complete event array.
- The standalone viewer tries a receive-only WebSocket at /view-api/ws and falls back to its existing SSE endpoint. The WebSocket token is sent in a subprotocol, not in the URL. Same-origin validation, expiry, session ownership and the shared stream cap apply. Client actions still use the authenticated HTTP RPC.
- DOM messages retain the existing JSON/gzip envelope. Binary messages contain a four-byte big-endian header length, UTF-8 JSON metadata, then concatenated JPEG bytes. Each pixel region carries jpeg_size. The client displays the images via Blob URLs and revokes superseded URLs.
- Reverse proxies must forward Upgrade and Connection for /view-api/ws. The checked-in client-first nginx config includes the route.

This change does not increase the session or stream caps, change the Chromium driver, or automatically transfer idle sessions to Scramjet. Those require separate capacity and state-preservation tests.

## Chromium lifecycle and automatic client-first return

Each engine launches a shared Chromium only when a server session needs it.
After the last context closes, the browser is closed after a 30-second grace
period. New admissions cancel the grace period or wait for an in-progress
shutdown before launching again. An intentional shutdown is not treated as a
browser crash. Ordinary MCP profile checkpointing and session limits remain.

For client-first handoffs, the adapter checks disconnected sessions every 15
seconds. A session idle for at least five minutes may return to Scramjet.
The server context closes only after the inverse handoff state has been
validated and prepared. The old client token is rotated. On reopening the
old control viewer, the authenticated hello endpoint returns the new local
viewer URL; watch-only capabilities do not receive it.

Automatic return is conservative: one tab, no connected viewers, no pending
actions or non-read requests, no open site WebSockets, no previous
cross-origin navigation, no subframes, no service workers, no IndexedDB or
sessionStorage, no active media, canvas, editable content or changed form
fields. Cookies/localStorage must fit the existing handoff contract.
Inspection failures and timeouts keep the server context alive. Arbitrary
in-memory JavaScript state cannot be detected or transferred; this operation
reloads the page. Sites that require such state should use manual return or
disable automatic return.

Environment variables:
- DOM_MIRROR_CHROME_IDLE_MS=30000: empty-browser grace period.
- DOM_MIRROR_CHROME_STARTUP_MS=30000: cold Chrome startup budget in milliseconds
  (1–45000), from process launch through the initial DevTools target. It does
  not change navigation or CDP command timeouts. On expiry the failed launch is
  stopped and the caller receives a Chrome startup error, not a session ID.
- CLIENT_FIRST_IDLE_RETURN_MS=300000: idle return delay; 0 disables automatic
  return.
- CLIENT_FIRST_SWEEP_MS=15000: adapter sweep interval.

Unsafe or active client-first sessions remain server-side until explicitly
closed, manually transferred or the existing client link lifetime (12 hours)
expires. At expiration the adapter closes the associated server context.
Existing hard capacity and systemd memory limits are not increased by this
change. Raising the limits for 100 simultaneous contexts requires a separate
load/admission-control rollout.
