# DOMBrowser Go engine (migration WIP)

Chromedp v0.24.6, the same version used by the server-100 comparison. The
Go preview starts one sandboxed Chrome process tree and isolates each
browser session in its own BrowserContext. It does not replace production.

## Preview

Install the Node engine's pinned rrweb 2.2.2 assets once (the Go runtime
does not require a Node process). Run as a non-root user:

```sh
cd go-engine
CHROME_BIN=/usr/bin/google-chrome RRWEB_BUNDLE=../engine/node_modules/rrweb/dist/rrweb.umd.min.cjs go test -v ./...
go vet ./...
go build -o /tmp/dombrowser-go ./cmd/stage
/tmp/dombrowser-go --listen=127.0.0.1:18479 --public-web
```

Open localhost:18479 or use an authenticated HTTPS tunnel. There are at
most 3 sessions / 3 explicit tabs each, 10-minute idle expiration, bounded
rrweb history and an unexpected-target guard. Demo fixtures support DOM
replay and JPEG; ordinary public HTTP(S) pages support JPEG and AX/native
actions with `--public-web`. The two session modes are isolated; switching
requires explicitly replacing the context.

The Go proxy validates every resolved IP, pins the dial to a validated
literal address, rejects nonpublic/special-use addresses and mixed DNS
answers, and does not follow redirects itself. Only ports 80/443 are
allowed; TLS CONNECT preserves the browser's normal HTTPS stack. No
operator allowlist or upstream egress overrides are enabled. Plaintext
ws:// upgrades are not supported; wss:// uses the HTTPS tunnel.

## Viewer transport

Receive-only WebSocket `/api/ws`, protocol `dombrowser-v1`, validates the
browser session cookie and same-origin handshake. JPEG uses the existing
viewer framing (4-byte big-endian metadata size, JSON header, raw JPEG).
DOM uses bounded incremental rrweb JSON. Slow viewers are disconnected;
there is no unbounded output queue. HTTP polling is the preview fallback.

## MCP

Optional `--mcp-token-file=/absolute/private/file` enables authenticated
Streamable HTTP `/mcp` using the official Go MCP SDK. Use a unique random
credential of at least 32 characters in a mode-0600 file; do not reuse
production credentials. The preview MCP owner is separate from web
viewer cookie sessions. It exposes the same 13 tool names, with a
documented subset of the production arguments. Unsupported operations
are rejected rather than silently simulated.

Live tests cover MCP tools/list, bearer authentication, browser_open,
AX-based native form actions, read, JPEG, JavaScript evaluation,
navigation, waiting and tabs; WebSocket authentication, Origin and real
DOM/JPEG frames; proxy address policy, mixed DNS, pinned routing and
redirect handling. Set PUBLIC_WEB_TEST=1 for the opt-in external-page
Chrome smoke test (not routine monitoring).

## Remaining production migration gates

- Public-page rrweb resource/frame rewriting and isolated replay (public
  preview intentionally uses JPEG instead).
- Full MCP App resource, exact input/output schemas, all viewer and
  agent options, profile/handoff/state contracts and production auth.
- Full resource cache, media and service-worker behavior, popup handling
  and browser crash recovery.
- Equivalent load and latency benchmarks, production integration tests
  and release admission. No production switch before acceptance.
