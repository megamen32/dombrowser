# Client-first browser experiment

A deliberately isolated, loopback-only proof of concept using upstream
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

## Experimental deployed viewer

The separate client-first service uses Scramjet in the user's browser,
the existing engine public network policy, and a private Unix socket for
minting session links. It accepts actual HTTP(S) URLs, with bounded
ArrayBuffer transfers in Scramjet 2.1; WebSocket is not implemented.
No production MCP credentials are exposed and the existing DOMBrowser
service is unchanged. The link lives for 12 hours or until service restart.
The client and passive mirror use distinct origins. Handoff remains
disabled until the mirror certificate and live handoff acceptance pass.

To issue a link on the server:
    curl --unix-socket /run/dombrowser-client-first/control.sock \
      -H 'Content-Type: application/json' -d '{"url":"https://example.com/"}' \
      http://localhost/new

Live public test: run `node --test viewer-live.test.mjs` with the engine
network environment. Set CLIENT_FIRST_SKIP_HANDOFF=1 to test client mode
alone. The original loopback fixture remains the deterministic handoff test.

## Server handoff and mode icons

The canonical navigation bar offers separate Scramjet (lightning), DOM
(tree), and Screen (monitor) buttons. A local handoff stops new upstream
requests, drains existing writes, removes the local frame, and opens an
ephemeral server context with the current URL, matching cookies, and
active-origin localStorage. The server acknowledges on navigation commit;
the initial DOM snapshot is recorded as soon as the parser reaches
interactive. Screen is the automatic fallback until a DOM frame exists.
The selected server mode is highlighted only after a frame is presented.
A failed handoff recovers the local viewer only after the server confirms
client ownership; repeated successful handoff requests return the same
viewer URL.

The deployed viewer requires one active tab for handoff. DOM and Screen
can switch freely once transferred. Reverse transfer to Scramjet is not
implemented; its icon is disabled in the server viewer. No site POST is
replayed. Both HTTPS origins must have valid certificates.
