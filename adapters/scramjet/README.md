# Client-first browser

## Original loopback fixture

The original deliberately isolated, loopback-only proof of concept using upstream
Scramjet 2.1.0 and its 0.1.0 controller. Not a new production service.

The local Chrome runs the synthetic site's own JavaScript through Scramjet.
The fixture transport supports only the test origin, GET/HEAD/POST and
bounded synthetic bodies. It does not offer a public forwarding endpoint,
WebSocket transport, or a second network policy for real browsing.

The test verifies:

1. A local button updates DOM and localStorage with zero transport calls.
2. A real POST executes exactly once and sets an HttpOnly cookie.
3. The current URL, cookie jar and active-origin localStorage are exported,
   then the client iframe is removed and its transport stops accepting work.
4. Existing DOMBrowser opens a fresh isolated profile with this storage
   state through its ordinary profile API. The URL, cookie and localStorage
   are restored. No mutation is replayed.

Run from a checkout with Chrome installed:

    (cd engine && npm ci)
    (cd adapters/scramjet && npm ci && npm test)

CHROME_BIN may point to the test Chromium executable.
No production credentials, browser profile or external site are used.

The experiment does not implement a public client-first viewer, generic
site/egress integration, full browser storage transfer, simultaneous
execution, or ChatGPT host integration. Arbitrary JS heap and pending
requests are not transferable. Client-first mode must be tested on the
intended host before rollout. Reuse the engine's existing network policy
and session boundaries when designing that next integration.

Scramjet and its controller are upstream AGPL-3.0-only dependencies.
Keep the experiment isolated; do not bundle it into the core engine.

## Standalone viewer

The separate client-first service uses Scramjet in the user's browser,
the existing engine public network policy, and a private Unix socket for
minting session links. It accepts actual HTTP(S) URLs, with bounded
ArrayBuffer transfers in Scramjet 2.1; WebSocket is not implemented.
No production MCP credentials are exposed and the existing DOMBrowser
service is unchanged. The link lives for 12 hours or until service restart.
The client and passive mirror use distinct origins. Rollout requires valid
certificates and acceptance of the exact candidate on the actual browser path;
the loopback fixture is not production acceptance.

To issue a link on the server:
    curl --unix-socket /run/dombrowser-client-first/control.sock \
      -H 'Content-Type: application/json' -d '{"url":"https://example.com/"}' \
      http://localhost/new

Live public test: run `node --test viewer-live.test.mjs` with the engine
network environment. Set CLIENT_FIRST_SKIP_HANDOFF=1 to test client mode
alone. The original loopback fixture remains the deterministic handoff test.

## Server handoff and mode icons

The canonical navigation bar offers Local (Scramjet), DOM, and Screen through
its view-mode control. A Local handoff stops new upstream work and drains
outstanding responses while keeping the original iframe attached. DAV1 prepares
and verifies an inert Go copy containing the complete supported cookie jar,
version-two localStorage/IndexedDB, and separately negotiated SS1 tab storage.
Its first application navigation is deferred until the Local owner repeats the
final synchronous seal, removes the source iframe and records retirement.

The persistent Local backup remains until native activation is confirmed. An
uncertain activation retains the exact native operation instead of creating a
second navigation or aborting a possibly running destination. Only an explicitly
confirmed abort of an undispatched copy may restore the attached Local source.
Screen is the automatic fallback until a DOM frame exists; the selected server
mode is highlighted only after a frame is presented. Repeated successful
requests recover the same operation and viewer URL.

The deployed viewer requires one tab for handoff in either direction.
DOM and Screen share the same server executor. Choosing Scramjet prepares the
complete storage snapshot and issues a rotated local capability while keeping
the Go context alive. Scramjet restores a fresh storage namespace, verifies the
restored databases and cookie jar, and acknowledges the exact prepared revision.
Only then may Go recheck drift and close its context. A local restoration failure
returns to the existing server session. Lost replies reuse the same prepared
snapshot and receipt. There is no confirmation dialog or partial-data option.
Both HTTPS origins must have valid certificates.

IndexedDB transfer includes schemas, indexes, structured-clone values and
key-generator state. Cookies include HttpOnly, CHIPS partitions and distinct
host-only/domain identities. Physical IndexedDB/localStorage names are isolated
per capability, origin and native-equivalent partition. Every fetched response,
including a pending GET, must finish its cookie persistence before the source
snapshot is collected. See [the complete transfer contract](../../docs/transparent-storage-transfer.md).

The handoff reloads the page. SS1 transfers the supported namespace of one
physical tab, including verified historical scopes; it is not persistent
profile storage. Arbitrary JavaScript heap, CacheStorage, complete worker state,
active requests and arbitrary unsaved page-only state are not serialized.
No site POST is replayed by the handoff mechanism. Unsupported or uncertain
state preserves the source executor and never triggers a data-discard dialog.
A preserved-source refusal is not a successful switch. In particular, Local
terminal callbacks remain a boundary; transferring cookies and databases does
not serialize the entire browser.

## WebMCP (shared BezBrowser adapter)

With native WebMCP enabled in Chrome, the authenticated standalone
Scramjet and server DOM viewers register seven browser tools from the
BezBrowser tool catalog: browser_tabs, browser_snapshot, browser_navigate,
browser_click, browser_type, browser_scroll and browser_key.

The pinned, generated `engine/vendor/bezbrowser-webmcp.js` comes from
megamen32/bezbrowser commit b452311c61e35744eebeb6454679f9029b880eef.
The generator selects compatible tools from the extension's tab registry and
the viewer tab schema. Only declarations and the Local executor enter the page.
From that checkout, regenerate the body after the provenance comment with
`node --input-type=module -e 'import {buildPageBundle} from "./src/webmcp-page.mjs";process.stdout.write(buildPageBundle())'`.
Update the header and pin together. The bundle embeds the extension's
`extension/action-core.js`: input planning, disabled/read-only target checks
and snapshot counts. Selector actions reject controls disabled by a fieldset.
CDP coordinate clicks and direct insertion into the focused control bypass selector checks.
Local clicks are left-only and synthetic; local typing accepts up to 4096 UTF-16
units and synthetic Enter does not confirm submission. The existing Chrome-extension
executor retains its CDP path; the webpage driver uses DOM events locally
and existing browser_action receipts in server DOM mode. Tools are scoped
to the authenticated viewer. Select the active tab and DOM mode for
element operations; the page snapshot is a bounded DOM summary, not an AX
tree. Chrome profiles, raw CDP, arbitrary JS evaluation and screenshots
are not part of this page adapter. Chrome without WebMCP continues to
work normally. Embedded upstream iframes do not get the tools permission
delegation. Site-provided WebMCP tool discovery is a separate consumer
feature, not implemented by this adapter.

Chrome 152 acceptance uses --enable-features=WebMCPTesting
(`chrome://flags/#enable-webmcp-testing` for local manual testing).
Run `SCRAMJET_LOCAL_ACTIONS_ONLY=1 node --test webmcp.test.mjs` for native
Local actions without a server handoff backend.
Run `npm run test:webmcp` to verify actual native registration and
invocation on a loopback fixture in both executors.

### Browser chrome preferences

The shared floating controls fade to 8% opacity after ten seconds of UI inactivity. Hover, movement, focus and input wake them; open settings and mode transfers remain visible. The hide control collapses the chrome into a draggable bottom-right button. Tab visibility and automatic fading can be toggled independently in settings. Preferences and normalized button position are stored locally and carried during authenticated handoffs. Server navigation uses CDP history availability. Scramjet uses the Navigation API where available, otherwise a bounded journal of observed URLs; arbitrary site-managed history is not fully represented by that fallback.

### Client environment

A Scramjet-to-server handoff carries the actual client user-agent, language list and time zone. The server validates these preferences and applies them to the newly created browser context before navigation; the resource proxy uses the same session-specific language and UA. Existing MCP sessions without a client environment retain their defaults. This does not replicate the complete client browser fingerprint or migrate the client browser binary.
