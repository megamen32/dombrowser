# DOMBrowser

An independent Chromium browser runtime for humans and AI agents, with an
interactive DOM mirror, native accessibility tree and browser actions.

## Architecture

- **engine/** — Playwright/Chromium, CDP accessibility, rrweb DOM event stream,
  graphical fallback, input synchronization, tabs, persistent per-owner profiles,
  and public-network request validation.
- **engine/server.mjs** — optional MCP Apps / Streamable HTTP adapter. It is
  authenticated, loopback-only and single-tenant; the server decides owner identity.
- **engine/airlock-server.mjs** — private HTTPS RPC and native SSE transport for
  trusted application adapters. No MCP hop.
- **adapters/airlock/** — optional Airlock application, using Airlock identity and
  standard WebUI Inspect. The viewer is built from the same engine source.

There is no dependency on another administration platform.

## Standalone MCP

Prerequisites: Node.js 22+, installed Chrome/Chromium, a normal unprivileged user
with a working Chromium sandbox, and a private state directory. Set `CHROME_BIN`
if Chrome is not at `/usr/bin/google-chrome`.

```sh
cd engine
npm ci
install -d -m 700 "$HOME/.local/state/dombrowser/profiles"
export DOM_MIRROR_PROFILE_DIR="$HOME/.local/state/dombrowser/profiles"
# Configure DOM_MIRROR_SECRET_FILE to point to a dedicated local file containing
# an operator-generated high-entropy service token (at least 32 characters).
# Keep the token file private and outside the checkout.
npm start
```

The MCP endpoint is `http://127.0.0.1:37863/mcp` (Bearer authentication;
`PORT` overrides the port). Supply that same token in your MCP client's
authorization settings. An MCP Apps-capable host displays the interactive
browser resource. Use `browser_open` (service `demo` for the local fixture),
`browser_snapshot` and `browser_action`.

All authenticated callers to a standalone instance are the same tenant. For
separate tenants run separate instances and profile directories. Never expose
this endpoint directly to the internet; remote MCP needs an appropriate
authenticated HTTPS boundary.

## Native HTTPS + SSE worker

Run `node engine/airlock-server.mjs` as an unprivileged service. Configure
`DOM_BROWSER_CREDENTIALS` to a private directory containing the operator's
`engine.token`, TLS `engine.key` and `engine.crt`. Bind to a private address
using `DOM_BROWSER_BIND` (default loopback), and optionally
`DOM_BROWSER_PORT` (default 37865). Configure a private
`DOM_MIRROR_PROFILE_DIR`. The service authenticates the trusted application
and validates the caller-derived owner on each request. Do not expose it
to untrusted clients. Do not run independent processes against the same
profile directory.

Routes: authenticated `GET /health`, `POST /rpc` and `POST /events`
(SSE). See [Airlock adapter instructions](adapters/airlock/README.md).

## Verification

Run `cd engine && npm test` with Chrome and the sandbox available. Tests
cover native actions, AX frames, persistent profiles and public URL policy.
The additional widget and Airlock Inspect integration tests need their
respective isolated server/SDK assets. Do not point tests at a personal
production browser or profile.

## Status

Extracted from an earlier integrated browser prototype. This is the independent
source tree, not a copy of deployment credentials, user data or infrastructure.
Production deployments must explicitly migrate to it. Third-party components
retain their original licenses. A project-wide license for newly published code
has not yet been selected.
