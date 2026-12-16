# DOMBrowser client for Airlock

Requires AgentSDK v0.15.0 (app runtime v5).
Import `github.com/megamen32/dombrowser/adapters/airlock-client` as `dombrowser`.

## In-app browser (v0.4.0)

Call `RegisterWorkspace(app, resolve)` to add a private `/browser` frame and
the `read_site` tool. Bind the existing DOMBrowser **MCP server** to the
`dombrowser` slot. Copy `00001_browser.sql` into the app's `db/migrations/`
using the next migration number. Each app owns its account names and random
profile assignments. When upgrading an existing deployment, migrate only
its own mappings by person and original site slot before the first launch.
No additional Airlock application or browser login is required.

Resolve the optional `site` against the human's authorized sites on every
request. Return an HTTPS home and a stable site key in `OpenInput.Connection`.
Keep the original form mounted in a fixed, opaque `inset:0` sibling marked
`data-workspace-app="Tasks"` above a full-size `<iframe src="/browser">`.
The form may include a hidden retry button with `data-workspace-fallback`.
The viewer supplies its insets, tabs, address, gear and local Connections
dialog. Never log the rendered viewer HTML. Rebuild database accessors with
`sqlc generate` from this module after changing `accounts.sql`.

## Optional application provider for tool consumers

```go
// In newAgent, register once and inject this client into your handlers.
browser := dombrowser.Register(app)

// In a tool or route, keep the Airlock request context.
tab, err := browser.Open(ctx, dombrowser.OpenInput{
    URL: "https://www.iana.org/", Connection: "work", Resume: true,
})
if err != nil { return err }
page, err := browser.Snapshot(ctx, dombrowser.ReadInput{Handle: tab.Handle})
```

Deploy the consumer first. In Airlock settings, an administrator of both apps
selects the installed DOMBrowser deployment for the `dombrowser` slot with user
access. Run `air resources bindings --target production --json` and check
`appDependency.ready` before calling it. Use the same provider for subsequent
consumers. Registration neither installs an app nor grants access. Do not
register the underlying engine or supply profile keys or user IDs.

On the tested v0.15.0 stack, inline `deploy --bind` rejects application
selections and the stock CLI does not expose `--provider-runtime` in its
public flag list. Use Settings. A provider source or image change can require
reassessment even if the tool signatures are identical. Check every consumer
after a provider upgrade and review the new deployment before accepting it.

Connections belong to the verified initiating human and consuming app. Use a
different connection name for a second account. The human opens `tab.ViewerURL`
with their Airlock account and needs access to the provider UI. Offer a direct
link for first sign-in: Airlock's login frame expects the dashboard as its
immediate parent, so a nested iframe alone cannot start login. Calls without
a human initiator are refused. Re-read after an uncertain click; never replay
it automatically. The client contains no browser process or credentials.
