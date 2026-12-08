# DOMBrowser Go engine (migration WIP)

Chromedp v0.24.6, the same version used by the server-100 comparison. This
module is deliberately disconnected from production and has no network
listener. It starts one Chrome process tree, creates isolated browser
contexts, supports tabs, native input, AX and JPEG snapshots, and disposes
sessions. The fixture-only request interceptor rejects every other request;
the existing public/registered-origin proxy and authorization remain in
the Node engine. No new public service or deployment is introduced.

Run the real browser smoke test as a non-root user:
```sh
cd go-engine
CHROME_BIN=/usr/bin/google-chrome go test -v ./...
```

Migration gates before any replacement:
- reproduce the Node network policy (DNS pinning, redirect checks, private
  address blocking, allowed origins, WebSockets and service workers);
- preserve owner/profile authorization, storage and handoff contract;
- rrweb binding/init scripts, frame recording, resource captures and
  backpressure; support existing API, MCP and viewer without changes;
- handle popups and target lifecycle, deadlines and browser crashes;
- compare identical workloads, verify all existing integration tests and
  stage a real consumer scenario. No production switch before acceptance.

This is a first vertical slice, not a Playwright compatibility layer.
