# DOMBrowser Go engine (migration WIP)

Chromedp v0.24.6, the same version used by the server-100 comparison. This
module is deliberately disconnected from production; the optional preview
HTTP listener binds only to loopback. It starts one Chrome process tree, creates isolated browser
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

## Loopback preview

Uses the existing Node engine's pinned rrweb 2.2.2 bundle and fixture files.
The preview has a new Go-only server, a small interactive viewer, isolated
cookie-scoped sessions, 3 sessions / 3 tabs, 10-minute idle expiration,
bounded rrweb history, DOM delta polling and binary JPEG polling.
It is intentionally not a production frontend replacement.

```sh
cd go-engine
CHROME_BIN=/usr/bin/google-chrome RRWEB_BUNDLE=../engine/node_modules/rrweb/dist/rrweb.umd.min.cjs go test -v ./...
go run ./cmd/stage --listen=127.0.0.1:18479
```

Open localhost:18479 or use an authenticated HTTPS tunnel. Only the two
local demo.invalid fixtures are allowed. The preview has no arbitrary
navigation, user-provided JavaScript, or production profile data. Popup
tabs are not supported. Full production network policy, MCP contract,
browser handoff, resource/frame rewriting and WebSocket transport remain
migration gates.
