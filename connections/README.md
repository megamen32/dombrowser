# DOMBrowser Connections: native worker pilot

One host, one trusted public OAuth client and one private profile directory per
worker. The host owns authentication and approval. The Rust library uses
`oauth-as` 1.2.0 for authorization code + PKCE S256, resource binding, refresh
rotation and revocation. Restarting the issuer preserves active grants, tokens,
rotations and revocations. Only unexchanged codes require starting sign-in again.
Browser profiles have their own storage. This is the first part
of the [Connections design](../docs/dombrowser-connections.md).

## Host contract

Fetch the **configured** HTTPS client metadata document into `client.json`.
`host.json` names the exact client ID, the canonical HTTPS origin (no trailing
slash), and the initial access contexts. Start with `grants: []` if the host
pushes its catalog after startup. For example:

```json
{
  "origin": "https://browser.example",
  "client": "https://host.example/oauth/client-metadata.json",
  "grants": [{"subject": "host:alice:work", "connections": [
    {"id": "sales", "profile": "alice-sales", "home": "https://trends.google.com/"},
    {"id": "research", "profile": "alice-research", "home": "https://trends.google.com/"}
  ]}]
}
```

`profile` is the durable storage key. Repeating it in two contexts deliberately
shares that account. Use independent keys for independent logins. The host must
resolve `subject` from its authenticated caller and active access context.

* Route **GET `/connections/authorize` to the authenticated host**. After
  approval the host POSTs the original OAuth query to `/host/approve?<query>`
  on the private Unix socket, with the approved subject as a JSON string. Relay
  the resulting 303 Location to the browser. In-process Axum hosts can instead
  insert the matching `Grant` request extension on the private authorize route.
  Discovery alone does not authenticate a human. The worker does not serve a
  login page or accept a caller identity from HTTP.
* PUT the complete current grant array to `/host/grants` over that socket on
  changes. Persist the source of truth in the host. Invalid updates leave the
  old catalog intact. Changed and removed grants invalidate access on the next
  MCP request, viewer action or stream iteration. Re-adding a grant requires
  fresh authorization. No website account is logged out or deleted.
* Route `/connections/mcp`, `/connections/token`, `/connections/revoke`, the two
  `/.well-known/oauth-*` metadata paths and the existing native `/view`,
  `/view-api/` and `/p/` routes to the dedicated Go worker. Only the host and
  worker may reach the private socket. Use a distinct origin for each worker
  with its own viewer. Configure `DOM_MIRROR_PUBLIC_URL` for absolute links.

The user MCP exposes `browser_connections` (names only) and `browser_open`
with one optional `connection` argument. Omit it only for a single choice.
Browser operations use the returned `session_id`; access is checked against
the current grant. Viewer links are bound to the opening access token. Open
again after renewal to obtain fresh links to the same profile. The pilot
uses native browser sessions, separate from the legacy and Local workers.

## Issuer state and rollout

Run `dombrowser-connections HOST.json CLIENT.json PRIVATE_SOCKET STATE_DIR`.
The socket parent and state directory must already exist with mode `0700`.
The user unit creates both, using `RuntimeDirectory` for the socket and
`StateDirectory` for durable data. Keep the state directory on local storage.
One issuer holds its exclusive lock; the worker needs only the socket.
`issuer.json` contains sensitive OAuth credentials. Keep it and its staging
file `issuer.next` out of source control, logs and release bundles.

The first launch seeds the catalog from `host.json`. Later launches restore
the last successful `/host/grants` update, including an empty catalog. Changes
to the origin, pinned client, client document or bootstrap grants stop startup
instead of overwriting existing state. Use `/host/grants` for normal changes.
For a deliberate issuer replacement, stop the old issuer, provision a fresh
state directory, apply the current host catalog and reauthorize. Never restore
an older snapshot over newer revocations. Upgrading from the in-memory pilot
requires one fresh authorization. The library's `private_router` remains
ephemeral; use `router_with_state` with a directory for persistent hosts.

## Run and check

From the repository root with engine dependencies and sandboxed Chrome:

```sh
cargo +stable test --locked --manifest-path connections/Cargo.toml
cargo +stable build --locked --manifest-path connections/Cargo.toml
DOMBROWSER_TEST_ISSUER="$PWD/connections/target/debug/dombrowser-connections" bash scripts/check-browser.sh
```

The browser test uses a fresh catalog, profiles, issuer and worker. Its default
home is a public IANA page; set `CONNECTIONS_TEST_HOME` to another reachable
HTTPS page with the same final origin if needed. Run the fixture directly with
`node test-fixtures/server-browser/connections.mjs ISSUER STAGE ASSETS [CLIENT.json]`
to use a real public client document with synthetic approvals.

The two `deploy/dombrowser-connections*.service` user units run the pilot on
loopback. Install `host.json` and `client.json` in `~/.config/dombrowser-connections/`.
Under `~/.local/share/dombrowser/connections/current/` install the release
binaries in `bin/`, `engine/{fixture.html,next.html,sites.json}`, the engine's
`rrweb/dist/rrweb.umd.min.cjs` as `engine/rrweb.umd.min.cjs`, and the output of
`node go-engine/build-assets.mjs` in `go-assets/`. Start the worker unit;
it pulls in the issuer. A host must implement the approval route above before
offering interactive setup to users.
