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

Bind the `dombrowser` app slot to the exact installed deployment in Airlock
settings, or use `air deploy --bind app:dombrowser=PROVIDER_RUNTIME_UUID`
with the normal deployment options. Registration does not install an app or
grant access. Use one provider deployment for all consumers. Do not register
the underlying engine or pass profile keys or user IDs from the consumer.

Connections belong to the verified initiating human and consuming app. Use a
different connection name for a second account. The human opens `tab.ViewerURL`
with their Airlock account and needs access to the provider UI. Calls without
a human initiator are refused. Re-read after an uncertain click; never replay
it automatically. The client contains no browser process or credentials.
