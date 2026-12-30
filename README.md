# DOMBrowser

An independent Chromium browser runtime for humans and AI agents, with an
interactive DOM mirror, native accessibility tree and browser actions.

## Development and release policy

Keep one working checkout on `main` and one active Go release. Do not accumulate
per-commit project copies in the home directory. Use temporary worktrees only
for isolated changes. After merge, verify publication, preserve unique data and
check for running consumers before removing them. Keep rollback artifacts in
managed release storage, separate from source and temporary build output.

Use test-driven development: reproduce the user-visible failure first, make the
smallest passing change, then refactor. Keep decisions in pure functions and
network, browser, clock and filesystem operations at the edges.

## Architecture

[Architecture decisions](docs/adr/AGENTS.md) · [One tab strip and settings menu](docs/adr/0001-browser-controls.md)

- **[connections/](connections/README.md)** — optional Rust OAuth issuer and
  host-authorized account catalog for a dedicated native browser worker.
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

### Agent tools

Besides the app-facing `browser_open` / `browser_snapshot` / `browser_action`,
the MCP lists model-only tools with one shape: `session_id` from
`browser_open`, and an element given as `ref` (from a snapshot) or `find`
(accessible-name text, optional `role`).

| Tool | Does |
|---|---|
| `browser_snapshot` | compact lines `e12 button "Search" = "value" [flags]`; `query`/`role` filter, `offset`/`limit` page |
| `browser_click` | ref/find or x,y; `button`, `double` |
| `browser_type` | fills (or `clear:false` appends); picks `<select>` options by value or label; `submit` presses Enter |
| `browser_key` | any key or chord (`Control+a`), optional ref/find to focus first, `repeat` |
| `browser_scroll` | page or area under ref: `down/up/left/right/top/bottom`, `pages`; ref alone scrolls into view |
| `browser_navigate` | `url` or `go: back/forward/reload` |
| `browser_read` | page or element text, `offset`/`max_chars` |
| `browser_screenshot` | JPEG of viewport, `full_page` or one element |
| `browser_wait` | until `text` appears, `gone` disappears or `url` matches |
| `browser_tabs` | `list/new/select/close/close_session` |
| `browser_eval` | JS expression or body (`return …`) in the page, JSON result |

Acting tools answer with the page header and only the lines that changed
(`observe: diff`), the first snapshot page after a navigation, or nothing
(`observe: none`). Refs survive frame churn; a ref of a removed element
fails with "Element is gone", never acts on another node.

All authenticated callers to a standalone instance are the same tenant. For
separate tenants run separate instances and profile directories. Never expose
this endpoint directly to the internet; remote MCP needs an appropriate
authenticated HTTPS boundary.

## Live viewer link

`browser_open` returns `viewer_url` (watch and take over) and `watch_url`
(read-only). Each is a per-session capability link (HMAC token in the URL
fragment, default lifetime 12 h, `DOM_MIRROR_VIEW_TTL_S`); it grants no MCP
access. Set `DOM_MIRROR_PUBLIC_URL` to the external HTTPS origin that forwards
`/view` and `/view-api/*` to this server (keep `/mcp` private), and
`DOM_MIRROR_FRAME_ANCESTORS` to allow embedding (default `'self'`).

## Network policy

`DOM_MIRROR_ALLOW_ADDRESSES` (comma-separated IPs/CIDRs) trusts extra
destinations the public-address check would refuse, e.g. a local SNI proxy
that the network resolver returns for some hosts.

Set `DOM_MIRROR_NETWORK_CONFIG` to the same absolute JSON path in the Go
and Local services. Example (defaults, no installation-specific addresses):

```json
{"allow":[],"deny":[],"dnsServers":[],"connectTimeoutMs":10000}
```

Replace the file atomically. Each new direct connection reads it; existing
tunnels and tabs keep running. `allow` replaces the legacy environment list
and applies to DNS answers only: a name may resolve to an address named
there even when it is private, e.g. an owner's site that resolves to a home
address on this host. The same address written directly in a URL is still
refused. `deny` wins over `allow`, including for literal URLs. Use IPs or
CIDRs for both. Empty `dnsServers` uses system DNS; otherwise supply resolver
IPs (port 53). With `dnsServers` set, the Go engine still answers names
from `/etc/hosts`. The timeout is for Go connection establishment and Local
CONNECT tunnels. Invalid files fail new direct connections. A separately
configured Local upstream proxy resolves names and enforces its own policy.

## Upstream egress

`DOM_MIRROR_UPSTREAM_PROXY=http://[user:pass@]host:port` sends public-mode
traffic through an HTTP CONNECT proxy (residential/mobile egress). Names are
then resolved by the upstream; literal private addresses are still refused.
See [docs/scramjet-mode.md](docs/scramjet-mode.md) for captcha strategy.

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

## Shared browser core (Go and Scramjet)

The viewer embeds [BezBrowser v1.0.1](https://github.com/megamen32/bezbrowser/tree/2a0bbde/packages/browser-core/v1).
To update it, review the digest in `scripts/vendor-browser-core.mjs`, then pass the upstream
`packages/browser-core/v1/bezbrowser.js` path to that script. Running without a path verifies the pin.
Build the split extension from the matching BezBrowser checkout with
`node scripts/context-extension.mjs /absolute/new-directory`. Set `DOMBROWSER_CONTEXT_EXTENSION`
on the Go service to that directory, without the legacy single-session extension. Rebuild and
ship the viewer HTML, Local HTML, and `/viewer.js` together. Roll back those assets, the worker
directory and the two service versions together. Keep the existing profile and journal paths.

With this driver, take a fresh snapshot after a page or control changes. Refs identify controls
in one document and tab. Snapshots omit field values, collect at most 5,000 controls before
host filtering, and indicate truncation. Use `ref` for Local. Native input supports a single
left click, type, single select, a single key or viewport scroll. A scroll with a ref brings
the target into view. Pass a unique `operation_id` for these actions and reuse it only for the
same command. An uncertain reply is not permission to repeat a write. Navigation and tabs
belong to the host. Local uses synthetic input and requires the owning viewer to be open.
During a Local socket or active media stream, switching views projects the original document.
An unsaved form can prevent a storage transfer; the current owner retains it.

Run `node test-fixtures/server-browser/browser_core_probe.mjs` at the repository root with
`CHROME_BIN`, `DOMBROWSER_TEST_BINARY`, `DOMBROWSER_TEST_ASSETS` and the extension path set.
It uses an isolated server, checks both MCP entry points, cursor coordinates and pixels,
six view changes, reconnect, late controls, receipts, keys, scrolling and tab lifecycle.

## Verification

Run `cd engine && npm test` with Chrome and the sandbox available (as an
unprivileged user; set `CHROME_BIN`). Tests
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

### Linux package artifact

After the unit and real-Chrome checks pass, the checks workflow stores a Linux
x86-64 archive and SHA-256 checksum as the `dombrowser-linux-amd64-<commit>`
artifact for 14 days. Download it from that `main` workflow run with
`gh run download`. Extract the archive into a fresh directory: `bin/dombrowser-go`, `adapters/`, `engine/`,
`static/`, `extension/` and `go-assets/` are at its root. The Node runtime
dependencies are included; the host supplies Node.js 22+ and Chrome.
`evidence/source` identifies the exact commit. No install or build step on
the target host is needed.

## Optional worker pool

DOMBrowser runs standalone by default. To distribute new sessions across private hosts (with or without Kubernetes/K3s), see [Optional worker pool](docs/worker-pool.md).

### Embed the standalone viewer in a desktop

Use the Local viewer's canonical entry from a deployment with its own
authorized launcher. Set `DOM_MIRROR_FRAME_ANCESTORS` to the exact permitted
desktop origin (and `'self'` if needed) on both the Local and mirror
responses. Keep the launcher behind the appropriate deployment boundary;
enabling framing does not authorize creating sessions. Do not copy the MCP
bearer or viewer capabilities into the desktop's config.

Add the desktop origin as `embed` and a distinct, tab-local UUID per window
as `instance` on the viewer URL. The viewer keeps its own tab strip and uses
the desktop's address and mode controls. Messages sent directly from the
designated parent carry `protocol: "dombrowser.embed.v1"` and the same
`instance`; the commands are `navigate` (`url`: an HTTP(S) URL), and `mode`
(`mode`: `local`, `dom` or `screen`). The reverse messages are `ready`,
`state` (`page` with real `url`, `title` and any `icon`, `mode`, `modes`,
`loading`), `focus`, `error` and `origin`. Check the source window and exact
origin before processing any message; `origin` announces the next trusted
viewer document before handoff. Only a previously authenticated viewer origin
may announce it. Commands do not cross into an arbitrary iframe or mint or
transfer credentials to the parent.

An embed does not grant MCP rights to a session that did not have them before:
the public Local launcher still creates a viewer-only session. MCP clients
must use their existing authorized session entry point.

### Page tools for an embedded desktop

`dombrowser.embed.v1` reports `tools: true` when the viewer provides the
page-tool channel. The named parent may send a `tool` message scoped to its
existing `instance`, with a UUID `id` and `name: browser_snapshot`. The
`tool-result` with that `id` returns a `value` with the snapshot ID and
numbered visible controls. `browser_click` and `browser_type` require that
snapshot ID in `snapshot` and a listed `target`; typing takes `text` and
never submits. Take a new snapshot after any attempted action. The receiver
uses the current viewer's tab and DOMBrowser's document/revision checks,
never credentials supplied by the parent. There is no JavaScript evaluation
or tab-selection tool on this channel. The parent must confirm writes;
`tool-cancel` with the in-flight ID discards its reply and aborts outstanding
transport, but cannot undo input already dispatched to the site.

without the signed-in, mapped owner described next, the Local launcher still
creates a viewer-only session. MCP clients must use their existing authorized
session entry point.

### Desktop window as the signed-in owner

A desktop that embeds the Local viewer can start a window as the owner's own
MCP session, so an agent with MCP access sees the window's page as an ordinary
tab. Configure the Local viewer with `DOM_OWNER_LOGIN_FILE` (the same JSON as
the Connections login file: a loopback `check`, the login `cookie` and
`subjects`, where each mapped subject is that user's durable browser profile)
and `DOM_GO_MCP_TOKEN_FILE` (the worker's MCP bearer). The deployment must
forward the login cookie to the viewer.

On `/view-api/launcher` the viewer verifies the cookie through `check`, opens
the owner's profile with the existing `browser_open` MCP tool and adopts that
session into Local; the reply is `owner_url` and the window continues there.
The desktop passes the window's first address as `url` on the viewer URL: the
owner's session starts on that page, because an empty page cannot move to
Local, and the host's first navigation to it is not repeated.
The capability stays inside the viewer document: it is never sent to the
desktop, its configuration or the parent page. Without a signed-in, mapped
user the window keeps its viewer-only session and no MCP client can see it.
Agent access in Local mode needs the worker's transfer journal
(`DOM_TRANSFER_JOURNAL_DIR`).
