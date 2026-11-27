# Airlock adapter (optional)

From the repository root, install engine dependencies with `npm ci --prefix engine`,
then generate the embedded viewer:

```sh
node adapters/airlock/viewer-src/viewer-bundle.mjs adapters/airlock/panel/web
cd adapters/airlock
go test ./...
```

Deploy this directory as a regular Airlock application. Set
`browser_engine_url` to the worker's private HTTPS address reachable from the
app, `browser_engine_ca_pem` to the corresponding public CA certificate, and
`browser_engine_token` to the instance's operator-managed service credential
using Airlock's configuration UI. These are deployment settings, never committed
files. The application derives owner identity from the authenticated Airlock
caller. No separate browser login or external MCP registration is required.

The standard Airlock WebUI Inspect protocol targets the replayed site DOM and
maps supported actions into the shared input queue. Pixel-only mode reports an
incomplete DOM view. Agent tools can still use the native AX tree.
