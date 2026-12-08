# Mirror memory and transport

- rrweb history retains compact per-event buffers, gzip level 1 for events >=4096 bytes when compression is beneficial. The logical history budget remains 16 MB, with at most one 8 MB event of headroom while a replacement snapshot is pending. Overflow switches to pixel fallback rather than retaining unbounded history. Wire events remain ordinary rrweb objects.
- SSE backpressure waits clean up both drain and close listeners on every outcome.
- Mirror dedup compares metadata, event cursor/count and JPEG strings without serializing the complete event array.
- The standalone viewer tries a receive-only WebSocket at /view-api/ws and falls back to its existing SSE endpoint. The WebSocket token is sent in a subprotocol, not in the URL. Same-origin validation, expiry, session ownership and the shared stream cap apply. Client actions still use the authenticated HTTP RPC.
- DOM messages retain the existing JSON/gzip envelope. Binary messages contain a four-byte big-endian header length, UTF-8 JSON metadata, then concatenated JPEG bytes. Each pixel region carries jpeg_size. The client displays the images via Blob URLs and revokes superseded URLs.
- Reverse proxies must forward Upgrade and Connection for /view-api/ws. The checked-in client-first nginx config includes the route.

This change does not increase the session or stream caps, change the Chromium driver, or automatically transfer idle sessions to Scramjet. Those require separate capacity and state-preservation tests.
