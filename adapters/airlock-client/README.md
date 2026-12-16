# DOMBrowser client for Airlock

Requires AgentSDK v0.15.0 (app runtime v5) and an installed DOMBrowser provider.
Import `github.com/megamen32/dombrowser/adapters/airlock-client` as `dombrowser`.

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
Use `RegisterWorkspace(app, resolve)` instead of `Register` to add both an
authenticated `/browser` iframe and the `read_site` tool beside an existing
app. Resolve the optional `site` parameter against the caller's own sites;
return a stable per-site `Connection` and an HTTPS home. Keep the original
 UI mounted in a fixed, opaque `inset:0` sibling with `data-workspace-app="Tasks"`
 above the full-size `/browser` iframe. The label becomes a pinned tab in the
 native strip. Use `data-workspace-fallback` on a direct link to `/browser`
 while loading or signing in. Use `target="_blank"` on this link. The client
 updates it for provider sign-in and reloads only `/browser` on return. If the
 app does not regain focus, select **Я вошёл, продолжить**. Leave
 the form's insets to the viewer: the site URL, settings and tabs stay usable
 on the pinned tab. Do not add a separate tab switcher or footer.
