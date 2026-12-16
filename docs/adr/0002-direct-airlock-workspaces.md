# ADR-0002 — Embed the engine directly in each Airlock app

**Status:** Accepted

**Date:** 2026-12-16

**Touches:**

- `adapters/airlock-client/workspace.go`
- `adapters/airlock-client/workspace.html`
- `adapters/airlock-client/engine.go`
- `adapters/airlock-client/00001_browser.sql`
- `adapters/airlock-client/accounts.sql`
- `adapters/airlock-client/embed.js`
- `adapters/airlock-client/workspace_test.go`
- `docs/airlock-integration-spec.md`

## Decision

Each app renders DOMBrowser directly in its own authenticated UI, as Lexis
Voice does. Bind the existing engine through Airlock's MCP resource settings.
Keep the browser controls from [ADR-0001](0001-browser-controls.md). Each app
owns its profile assignments; scope them to the authenticated person, the
resolved site and the chosen account. `read_site` uses the same profile.
Preserve existing assignments when upgrading. The engine is shared; a second
application, a second login and a private copy of Chromium are unnecessary.

## Why

Nesting a second Airlock app worked for server calls but failed at first
entry: the dashboard authenticates its direct app frame, not the inner app.
Opening the provider first hid this failure. Docker connectivity cannot supply
the human identity. Use the existing authorized resource binding instead of
network discovery, a host change or copying credentials. The trade-off is one
binding and a small profile table per app. The standalone DOMBrowser app and
the optional native provider API remain independently usable.

## Acceptance

In a new Chrome profile sign in only to Airlock. Open each original app and
check its website address, settings, tab switching and retained draft. Fail on
any provider login, extra window or missing viewer. Check that the apps use
different profiles even for the same person and account name. Check the real
`read_site` result as well as the UI. See the [dashboard regression](https://github.com/megamen32/airlock-dombrowser/blob/main/deployment/yc44/check.py).
