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

The viewer bundles the shared BezBrowser WebMCP driver. When the dashboard
allows `tools` on the iframe, compatible Chrome versions can inspect and act
on the replayed DOM even if the SDK only advertises location and auth recovery.
This does not enable Local mode or transfer the dashboard login to other sites.
To check typing and clicking against a real Chromium fixture, after generating
the viewer run from `adapters/airlock`:

```sh
DOM_BROWSER_TEST_ENGINE="$(realpath ../../engine)" \
AIRLOCK_WEBUI_DIR="$(go list -m -f '{{.Dir}}' github.com/airlockrun/agentsdk)/assets" \
node viewer-src/inspect-test.mjs
```
