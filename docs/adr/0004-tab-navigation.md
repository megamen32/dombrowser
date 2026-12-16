# ADR-0004 — One navigation model for every tab

**Date:** 2026-12-17

**Status:** Accepted

**Touches:** `engine/tab-strip.ts`, `engine/mode-picker.js`, `engine/widget.js`, `adapters/scramjet/viewer.js`, `adapters/airlock-client/embed.js`, `adapters/airlock-client/shell.html`, `go-engine/cmd/stage/local_tools.go`, `go-engine/cmd/stage/mcp.go`, `engine/tab-strip.test.mjs`, `adapters/airlock-client/embed.test.mjs`, `engine/mcp-catalog.mjs`, `go-engine/build-assets.mjs`, `go-engine/cmd/stage/workspace.go`, `go-engine/cmd/stage/catalog.go`

## Decision

[0001](0001-browser-controls.md) unified the strip but left navigation owned by
the website. Pressing Enter on the app silently switched tabs. A second bar,
a cosmetic URL override or per-application click handlers would keep that bug
in the next control we add.

The selected tab owns the address, history controls and commands. The strip
and navigation use the same tab records: identity, title, real URL, history
availability and executor. Pinning affects whether a tab can be closed, not
whether it can navigate. Only executors know how to load a document.

- The authenticated app supplies its actual page URL, not `/browser`, the
  dashboard URL, a viewer link or an invented scheme. Its document runs on the
  user's device regardless of the website's Local, DOM or Screen mode.
- Enter on the current URL and Reload refresh the selected page. Returning to
  an open tab by URL selects it without reloading. Other app-origin links go
  to the host; external URLs go to the website executor. Back, Forward and Home
  belong to the selected tab. Background updates cannot replace an edited URL.
- Keep app authentication in the host. Validate the sending window and origin
  on both ends. Never pass the app URL to a remote browser to simulate login.
  The cost is a small navigation contract for each host, not another browser.

DOMBrowser owns both tabs, including the app. The container serves ordinary
HTTP; the app tab's local executor loads `/app` in the authenticated origin.
The shared tab model drives the human controls **and DOMBrowser MCP**. List,
select, read, snapshot and input must address the same live document, using
the existing Local command exchange and BezBrowser core. Reopening the URL
in a second Chromium would read the login relay. Reading a hidden vendor tab
or a separate copy of the form is not an acceptable fallback. This replaces
0001's exclusion of the pinned document from agent tools.

The host builds `tools.json` from the pinned BezBrowser WebMCP registrations
and DOMBrowser's session and rendering capabilities. Go loads that asset at
startup, narrows it for the site or connection grant and uses the official
SDK for discovery, validation and calls. Do not copy the catalog into Go.
The same registration loop serves Connections: the catalog selects its
name-only listing and restricted open schema. Go resolves grants at call time.
Session refs and opaque tab IDs replace page selectors and numeric IDs at this
boundary. Only advertise capabilities the embedded executor can run; desktop
extension and daemon tools do not belong to an embedded browser context.

## Acceptance

In both original apps run the [signed-in dashboard check](https://github.com/megamen32/airlock-dombrowser/blob/main/deployment/yc44/check.py).
Compare the bar with the actual application document. Edit a draft, switch to
the website, return by URL and verify the draft. Press Enter again: observe
the application's own GET and refreshed form, the same website viewer and no
extra login. Repeat after a Local round trip. Test routing with
`node --test engine/tab-strip.test.mjs adapters/airlock-client/embed.test.mjs`.
`TestViewerCatalogDiscoveryAndCall` supplies a new page action and verifies
that the same Go server lists it and delivers its custom argument to the viewer.
