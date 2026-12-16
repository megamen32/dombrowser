# ADR-0001 — One browser tab strip and settings menu

**Status:** Superseded by [0004](0004-tab-navigation.md) for navigation. The shared strip and settings decision stands.

**Date:** 2026-12-16

**Touches:**

- `engine/widget.js`
- `engine/mode-picker.js`
- `engine/viewer-style.css`
- `engine/tab-strip.test.mjs`
- `adapters/airlock-client/workspace.go`
- `adapters/airlock-client/workspace.html`
- `adapters/airlock-client/engine.go`
- `adapters/airlock-client/embed.js`
- `adapters/airlock-client/embed.test.mjs`
- `adapters/airlock-client/README.md`
- `docs/airlock-integration-spec.md`

## Context

Google Trends and Jira originally switched between the app and the website
using radio buttons above the browser. The browser drew its own tabs below
them, and the provider put a Connections link below the address bar. This
preserved drafts, but users had to choose between two rows of tabs. The extra
footer also took space from the website on narrow screens. The earlier smoke
test clicked the radio labels, so it passed even with duplicate controls.

## Decision

DOMBrowser owns the single visible tab strip and browser settings. An embedded
application supplies its original, non-closable tab via `data-workspace-app`:
«Аналитика» in Google Trends and «Задачи» in Jira. Website tabs use the same
list, selection and keyboard navigation. New tabs and closing website tabs
remain browser actions. An app may still have its own domain filters and views.

Open **Настройки → Подключения** from the existing gear when the host provides
connection management. Embedded apps own the Connections dialog inside
their private browser frame; the standalone provider uses `/connections`.
Do not add a persistent footer or an app-level
switcher. Standalone DOMBrowser does not depend on Airlock.

## Consequences and alternatives

Keep the form and viewer mounted. Switching changes visibility rather than
reloading either document. The pinned app is a UI entry, not a remote Chromium
tab or a WebMCP target. This keeps the authenticated form on its own origin;
opening the form inside remote Chromium would require a separate login.

The host and viewer coordinate selection and the space for the tab strip,
address bar and settings menu across frames. Keep the website address and
settings usable on the pinned form. Navigating from it selects the site.
Only the designated frames exchange UI messages; the host retains identity
and connection management. The form must remain usable while the browser is
starting or unavailable. The [integration contract](../airlock-integration-spec.md)
describes the embedding path.

## Verification

- Run `node --test engine/tab-strip.test.mjs` from this repository. A pinned
  app must survive tab updates and Delete, including under single-site policy.
- Run the provider's [dashboard check](https://github.com/megamen32/airlock-dombrowser/blob/main/deployment/yc44/check.py)
  on both original apps. Verify one row, one selected tab, a working Connections
  dialog from the gear, no footer, and the same draft and viewer after switching
  back. Check the address and gear on both tabs, and on the direct Lexis
  Voice viewer. Check the strip at narrow and desktop widths.
