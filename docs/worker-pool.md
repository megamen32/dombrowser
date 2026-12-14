# Optional browser worker pool

## Dedicated Go worker with BezBrowser (opt-in)

For a dedicated owner, also set `DOMBROWSER_BEZBROWSER_CONFIG` to the private `config/server.json` of that owner's loopback BezBrowser server. Never share this backend or worker across owners: `browser_status` is server-wide. Use a distinct worker bearer per owner. The server and extension device keys must match.

Open an ephemeral public URL via DOMBrowser `browser_open`. For BezBrowser use a second MCP client posting to the same `/mcp` with the same bearer and `X-DOMBrowser-Session` set to the returned `session_id`. Initialize and list tools on that connection. Keep the header off native DOMBrowser calls including `browser_close`. A closed, foreign, named-site or persistent session cannot select this route. The worker forwards the backend catalog without copying tool implementations. Only enable the route after provisioning a reachable extension bridge; a loopback-only bootstrap is not reachable through the production public proxy.

For automatic updates set `DOMBROWSER_BEZBROWSER_EXTENSION=/absolute/worker-prefix/current/extension`. Use the BezBrowser installer to activate releases under that prefix. Each Chromium launch resolves `current` again and validates the selected release. A missing or invalid release fails closed. Keep old release directories until their sessions drain. A rollback is picked up on the next launch too. This follows the installer, not unreviewed Git commits.

Set `DOM_MIRROR_MAX_SESSIONS=1`, point `DOMBROWSER_BEZBROWSER_EXTENSION` at an absolute unpacked BezBrowser release directory and pass an extension-capable Chrome for Testing executable to `-chrome`. Provision `bootstrap.json` privately with the matching device key and a reachable `wss://` bridge on port 443. Loopback WebSocket is only for the isolated fixture proxy. The public proxy still rejects private addresses. Use one separate BezBrowser backend and credentials per owner; do not expose a shared backend's tool catalog or profiles to tenants.

Each session uses a fresh default profile and stops Chrome on close. Scale by adding workers. Verify a single connected profile with BezBrowser `browser_status` and match its tab before assigning the backend's authenticated `/mcp` to that owner. Extension startup alone does not establish connectivity. The existing DOMBrowser gateway does not perform this assignment. Drain before switching the extension directory and matching BezBrowser server release; the next launch loads the new code without rebuilding Go.

For isolated QA, set `BEZBROWSER_ROOT` to a separate installed BezBrowser checkout, `BEZBROWSER_CHROME` to Chrome for Testing and `REWRITE_BUNDLE` to generated `rewrite.js`. Run `node test-fixtures/server-browser/bezbrowser-worker.mjs` from the repository root. This checks site WebMCP invocation, Go readback, profile replacement and broken extension handling.

The default is still standalone: no gateway, no Kubernetes, no additional service, no new credential. Existing IDs and limits stay unchanged unless the worker/admission environment is set.

## Modes

- Standalone: run the existing engine and client-first services as before. Optionally enable local admission alone with DOM_MIRROR_ADMISSION=1.
- Static pool: run independent MCP and/or client-first workers on trusted private hosts. Start the optional Node gateway. No cluster needed.
- Kubernetes/K3s: use the same workers and gateway. The original Node-only mode resolves individual worker Pod IPs from headless Service DNS. Go-enabled pools require static verified TLS origins for their remote fronts and workers. No Kubernetes API, service account token, custom controller, Redis, or database.

In the default Node-worker mode, the gateway routes new MCP browser opens to the worker with most available browser slots. Client-first links are assigned at mint time, with remaining client link capacity and browser headroom considered. Once assigned, a client-first link, its local transport, server handoff, and return stay on that worker. Automatic redistribution of an existing client-first link is not implemented. New links can select a different worker. Each worker keeps its own shared Chromium, caches and sessions. MCP and client-first are separate roles and, if both are deployed on one node, may each run one Chromium. Neither worker migrates live BrowserContexts. If a worker disappears, existing sessions fail closed (503); actions are never retried on another worker. Reopening a new ephemeral session can choose another node.

## Setup without Kubernetes

Configure each worker with its own globally unique lowercase route ID (letters, digits, hyphens; at most 63 chars), e.g. node100-m, node100-c. Use separate private pool and MCP credentials (at least 32 characters). All MCP workers and gateway share the MCP credential. All pool workers and gateway share the distinct pool credential. Use private IPs reachable only by the gateway (firewall/VPN), or a TLS reverse proxy for static worker HTTPS origins. The pool credential is not encryption. Never expose worker ports or internal pool routes on the public Internet. The gateway exposes only allowlisted routes and each worker independently checks capability signatures or the MCP credential. The routing prefix is not authentication.

MCP workers (existing engine/server.mjs):
- DOM_MIRROR_ROUTE_ID=node100-m
- DOM_POOL_SECRET_FILE=/etc/dombrowser/pool.secret
- DOM_MIRROR_SECRET_FILE=/etc/dombrowser/mcp.secret
- DOM_MIRROR_BIND=10.10.0.100 (or another private interface)
- PORT=37863
- DOM_MIRROR_PUBLIC_URL=https://mcp-browser.example.com
- DOM_MIRROR_RESOURCE_ORIGIN=https://assets-browser.example.com

Client-first workers (existing adapters/scramjet/viewer-server.mjs):
- DOM_MIRROR_ROUTE_ID=node100-c
- DOM_POOL_SECRET_FILE=/etc/dombrowser/pool.secret
- DOM_MIRROR_BIND=10.10.0.100
- PORT=37865
- CLIENT_FIRST_ORIGIN=https://browser.example.com
- CLIENT_FIRST_MIRROR_ORIGIN=https://mirror-browser.example.com
- DOM_MIRROR_RESOURCE_ORIGIN=https://assets-browser.example.com
- CLIENT_FIRST_HANDOFF=1

Gateway environment (example; substitute your actual trusted worker addresses and distinct origins):
```sh
DOM_POOL_WORKERS='[{"kind":"mcp","url":"http://10.10.0.100:37863"},{"kind":"mcp","url":"http://10.10.0.44:37863"},{"kind":"client","url":"http://10.10.0.88:37865"}]'
DOM_POOL_MCP_ORIGIN=https://mcp-browser.example.com
DOM_POOL_CLIENT_ORIGIN=https://browser.example.com
DOM_POOL_MIRROR_ORIGIN=https://mirror-browser.example.com
DOM_POOL_RESOURCE_ORIGIN=https://assets-browser.example.com
DOM_POOL_SECRET_FILE=/etc/dombrowser/pool.secret
DOM_MIRROR_SECRET_FILE=/etc/dombrowser/mcp.secret
DOM_POOL_BIND=127.0.0.1
DOM_POOL_SOCKET=/run/dombrowser-pool/control.sock
PORT=37866
```
Export the settings and run node pool/gateway.mjs, or adapt deploy/pool-gateway.service. Point four HTTPS virtual hosts at the gateway. Keep the original Host and Origin; forward Upgrade and Connection for /view-api/ws, disable proxy buffering for SSE, use >= 60s upstream timeouts, disable access logging for resource capabilities. Preserve the separate active Scramjet and inert mirror origins. Do not proxy /internal/pool/* or the Unix mint socket. Mint with node pool/mint.mjs URL as the gateway user.

Persistent MCP profiles are intentionally not load-balanced. Set DOM_POOL_PROFILE_ROUTE to one stable MCP worker with private persistent profile storage; without it, named profile opens are rejected. Keep that worker ID stable across its restarts and do not assign it to another host unless profile storage has been migrated. Default Node/MCP ephemeral sessions require no registry persistence; DAV1 Go handoffs use the durable journal described below. Existing standalone IDs are not pool-routable: activate only after draining them.

## Go workers and placement at server handoff (opt in)

For the optional image, service template and K3s overlay, see [Go deployment](go-deployment.md). The original Node deployment remains available.

The existing gateway also accepts Go workers. Build the Go command in `go-engine/cmd/stage`, generate the existing JavaScript viewer assets with `go-engine/build-assets.mjs`, and run each worker with its own `DOM_MIRROR_ROUTE_ID` and the existing `DOM_POOL_SECRET_FILE`. Pass the MCP credential with `--mcp-token-file`, generated assets with `--canonical-assets`, the public asset origin with `--resource-origin`, and `--public-web` when public browsing is required. `DOM_MIRROR_PUBLIC_URL` determines absolute MCP viewer links. The default executable still binds to loopback; a private non-loopback listen address requires an explicit pool identity. Session and passive-resource capabilities carry the same route prefix used by the original gateway.

To place Chromium only when a local Scramjet session needs it, configure a third, separate private credential:

- Go workers: `--client-token-file=/secure/dombrowser/engine.key` (or `DOM_GO_ENGINE_TOKEN_FILE`).
- Gateway: `DOM_GO_ENGINE_TOKEN_FILE=/secure/dombrowser/engine.key`.
- Existing Scramjet adapter: `DOM_GO_ENGINE_URL=https://YOUR_PRIVATE_GATEWAY_TLS_ORIGIN` and `DOM_GO_ENGINE_TOKEN_FILE=/secure/dombrowser/engine.key`. This is an operator-provided verified TLS endpoint, not a listener created by the example. Same-host `http://127.0.0.1:37866` is also supported.

Use the same adapter credential on these components, and keep it distinct from both the pool probe credential and the public MCP credential. Both adapter-to-gateway and gateway-to-worker hops carry capabilities and supported browser state. When the Engine API is configured, remote Node fronts and Go workers must use verified HTTPS; literal loopback HTTP (`127.0.0.1`, `localhost`, `[::1]`) remains available for same-host connections. Supply stable per-worker HTTPS origins in `DOM_POOL_WORKERS` and remove `DOM_POOL_MCP_DNS`/`DOM_POOL_CLIENT_DNS`; their HTTP discovery is refused in Go mode before authenticated probing. Preserve certificate and hostname validation, original Host/Origin and worker affinity through an operator-managed private TLS terminator. See the [Go deployment prerequisites](go-deployment.md#three-private-hosts-without-k3s). The earlier plaintext examples describe the separate Node-only mode and are not valid Go-pool upstreams. Register each original Node front as `kind: "client"` with its own `DOM_MIRROR_ROUTE_ID` and the shared pool probe credential. The front needs no MCP credential. The gateway's worker list still contains `kind: "mcp"` for Go workers; authenticated status includes `clientHandoff: true` only when their adapter API is enabled. Legacy JavaScript MCP workers and Go workers without that capability are excluded from server-handoff placement. The adapter can also point directly to one Go worker for standalone deployment, without a gateway or K3s.

The local Scramjet link and its transport remain on their original front worker. No Chromium is allocated when the link is minted. On `/internal/client/open`, the gateway reserves available browser capacity and chooses an eligible Go worker. The adapter signs the original front route into an optional viewer-token field. Public mirror hello and return requests use that authenticated hint to reach the original Node front, which owns local state and return conversion. The gateway verifies the hint with the existing adapter-derived viewer key; the front verifies it again. Viewer RPC, binary WebSocket and passive assets keep the Go browser or asset route, so front-to-gateway proxying cannot loop. Internal return preparation, commit and retry stay pinned to that Go worker. A successful return closes the context before the client resumes; the next server handoff can select another worker using its current capacity. This redistributes new placements without migrating a live BrowserContext. A lost commit response can retry the same return ticket on the same worker. An unavailable assigned worker returns an error; the gateway never replays commands on a different worker.

The authenticated adapter API is opt in, accepts only the existing bounded operations (`capacity`, `open`, `open-status`, `abort-open`, `activate`, `activation-status`, `abort-prepared`, `status`, `prepare-return`, `commit-return`, `cancel-return`, `renew-return`, `expire`), and forwards at most 8 MiB per request. Keep `/internal/client/*` private at the public reverse proxy as well as `/internal/pool/*`; the local adapter reaches the gateway's private origin directly. Public viewer/resource forwarding never attaches the adapter credential. Capacity is advisory and aggregated from fresh worker status; each Go worker still performs its own local admission check.

Go worker status separates generic `availableSlots` from optional `mcpAvailableSlots`. The latter includes the single MCP owner's remaining allowance and explicitly reports zero when exhausted. The gateway places a new MCP session using the smaller of those two values; client-first handoffs use generic capacity, so a full MCP owner does not consume unrelated client allowances. Workers that omit `mcpAvailableSlots` retain the existing selection behavior. `CLIENT_FIRST_MAX_SESSIONS` separately limits minted local links on each Node front worker; increasing that limit alone does not allocate Chromium contexts.

The Go browser proxy budgets twelve shared request or CONNECT slots per configured session, with a minimum of 64 and a hard ceiling of 4096. The default 16-session worker has 192 slots shared across users, not reserved quotas. Each live HTTPS tunnel keeps one slot until it closes. The authenticated metrics endpoint exposes `publicProxy` counters `limit`, `active`, `tunnels` and `rejected` so connection saturation can be distinguished from RAM or session admission. `DOM_MIRROR_MAX_STREAMS` separately bounds simultaneous viewer WebSocket/SSE streams and must match the intended viewer load.

Go preserves private profile permissions and owner/site hashing. Ordinary snapshots that can be represented losslessly stay in the Node-compatible version-one layout. A supported IndexedDB schema, a partitioned origin, or partitioned-cookie metadata requires a version-two profile and a compatible reader; retain a compatible backup before rolling back to a reader that only supports version one. Supported cookies, localStorage, IndexedDB, tabs and active-tab state are restored using the pinned storage codec, including supported rich values and partition metadata. Unknown formats or unrepresentable state produce an explicit error and preserve the previous file. Returns use the version-two storage protocol and its supported rich state, including representable IndexedDB and partitioned cookies. See [transparent storage transfer](transparent-storage-transfer.md) for the exact protocol and refusal boundaries; this is not arbitrary JavaScript heap migration. A profile changed outside the active session is not overwritten. Registered public-site aliases enforce exact origins on navigation, requests, redirects and passive-resource fetching; private or custom-port registrations are explicitly rejected by this worker. These restrictions must be considered before moving an existing profile or private-site deployment from JavaScript.

Acceptance checks for this optional path:

```sh
node --test pool/pool.test.mjs pool/go-handoff.test.mjs pool/go-front-routing.test.mjs pool/open-operations.test.mjs pool/open-recovery.test.mjs
STAGE_BINARY=/absolute/path/to/go-worker CANONICAL_ASSETS=/absolute/path/to/assets PUBLIC_WEB_TEST=1 node --test go-engine/test-pool.mjs
```

The latter starts two isolated Go workers with generated test credentials, exercises deferred placement and return through the original Node front and public gateway mirror origin, checks signed front routing, the original DOM/binary WebSocket/resource contracts and asset revocation, stops one test worker, and verifies that old affinity fails while a new handoff can use the survivor. It does not activate a production pool or K3s.

Native-resource checks use the same generated JavaScript viewer and real MP4/WAV fixtures. `TestOriginalWidgetNativeMediaLive` verifies ready/play/pause/seek/rate/volume and JPEG fallback, including seek decoding while a ready acknowledgment is delayed. `TestOriginalWidgetCapturedAssetRetryLive` verifies recovery after a failed `/p/` request when CDP captures the one-shot source response later, without refetching the expired upstream URL. `TestFrameGraphicsStayVisibleUntilNativeReady` keeps iframe graphics visible until native readiness is confirmed. The focused resource/media race gate covers background capture, bounded cache/transform buffers, range streaming, cancellation and capability revocation. These tests run from `go-engine` with `CHROME_BIN`, `RRWEB_BUNDLE` and `CANONICAL_ASSETS` set; the resource/media selection is `go test -race -run '^(TestResource|TestNativeMedia)' .`.


### Durable deferred activation and recovery

The Go handoff path uses DAV1. The updated front records a timestamped operation ID before the first network call. The native copy remains inert until the real Local iframe has been removed and the separate activation request succeeds. A prepared copy is never a successful switch. Front routes include `/recover-handoff`, `/activate-handoff` and `/renew-return` in addition to the existing seal, abort and return endpoints.

Set `DOM_POOL_OPEN_OPERATIONS_DIR=/var/lib/dombrowser-pool/open-operations` on a gateway with the Engine API enabled. On a fresh host, create the parent before starting the service; systemd has not created its `StateDirectory` yet. The template assumes an existing `dombrowser` user and group. Adjust the account and release path for your installation, provision the parent with privilege, then initialize the child as the unprivileged gateway user:

```sh
sudo install -d -o dombrowser -g dombrowser -m 0700 /var/lib/dombrowser-pool
sudo -u dombrowser node /opt/dombrowser/pool/open-operations.mjs init /var/lib/dombrowser-pool/open-operations
```

Skip parent provisioning when it already has the correct owner and mode. Never apply these first-install commands as automatic repair for an existing journal.

This is an explicit provisioning command. It refuses to overwrite an existing journal. Do not put it in `ExecStartPre`, an init container, a restart loop, or an automatic repair action. Ordinary startup opens the existing journal and fails closed if it is missing, corrupt, inaccessible or already owned by another gateway. Recover a lost journal from a verified backup or finish a coordinated drain before explicitly provisioning a replacement; replacing it is not native cleanup.

The directory and journal must belong to the gateway user and have private permissions (0700 and 0600). The filesystem must support atomic rename, fsync and POSIX advisory locks. The gateway holds a kernel `flock` through a bounded helper process; a process crash closes its pipe and releases the lock. Only one gateway writes a journal. The optional systemd unit supplies a private persistent StateDirectory; the Go K3s overlay uses a PVC and a single Recreate gateway. Neither initializes the journal automatically. The image includes `util-linux` for `flock`.

Before the first native open or unknown-operation abort is dispatched, the journal durably records the operation's original worker route, endpoint, process incarnation and owner-binding hash. An open also records the digest of its exact request bytes. An abort that arrives before any open has no open bytes to hash, so its digest is `null`; the first matching late open fills that digest without changing the owner or original worker. This is a valid abort-first record, not incomplete journal state. It contains routing metadata, not cookies, IndexedDB, page state or credentials. A published session capability is linked to that same record before the receipt reaches the front. Concurrent retries, gateway restart and capacity changes retain the original assignment. Unknown aborts are also bound before dispatch, so a late open reaches the same native tombstone.

Authenticated Go status exposes a random `instanceId` for each process start. Recovery checks that identity and sends `X-DOMBrowser-Worker-Instance`; the native API rejects a mismatched process before mutating an operation or cancellation record. A missing worker, a replacement at the same address, an unavailable journal, or a missing/expired session binding returns an error. It never becomes a successful cancellation or an allocation on another worker. Normal MCP routing and the original Node-only pool remain unchanged. A configured DAV1 pool requires DAV1 private opens and refuses unbound private session calls; direct legacy calls to a standalone Go worker remain available.

Pool operation IDs have the form `op-<Unix milliseconds>-<UUID>`. Recovery ends exactly twelve hours after that original timestamp. Native and gateway deadlines agree, retries cannot extend them, expired IDs cannot allocate again, and the persisted clock high-water mark prevents pruning plus clock rollback from making an old ID fresh. Future-dated and malformed IDs are rejected; keep client and host clocks correct. The journal holds at most 16,384 live operation records and prunes expired records only after recording the high-water mark. Exhaustion returns an error while the caller retains its source and recovery record.



### CST1 snapshot recovery and worker identity

When CST1 is negotiated, the native worker also owns a private durable data journal. Its stable journal identity is distinct from the per-process `instanceId`. The gateway keeps the original route, endpoint, owner binding and journal identity for the committed operation. A restart can recover durable transfer state only through that same verified journal; it does not recover the previous JavaScript realm or justify replay on a different worker.

CST1 private commit, finalize, status, activation, acknowledgment and precommit-abort routes preserve that affinity. A precommit abort is a durable state transition so that a late commit request cannot resurrect a canceled operation. Generic DAV1 activation cannot bypass a CST1 baseline fence.

Precommit admission and expiration remain bounded. Once committed, a transfer's saved snapshots and routing lineage must not disappear merely because the original twelve-hour open-operation window has elapsed. Exhaustion rejects new preparation while retaining existing committed data. Cleanup requires the explicit completed-transfer acknowledgment and its verified final identity.

Provision `DOM_TRANSFER_JOURNAL_DIR` separately for each native worker as described in [Go deployment](go-deployment.md#provision-the-native-cst1-data-journal). The gateway journal is still required for pooled routing; it cannot substitute for the native snapshot journal.

## Admission

Pool workers automatically enable local admission. Standalone workers enable it only with DOM_MIRROR_ADMISSION=1. The check is synchronous at allocation, using MemAvailable, the tightest visible cgroup memory headroom, reserve margins, pending opens and per-worker/per-owner caps. The gateway is advisory; the worker's local check is authoritative. If admission refuses, the client-first adapter remains local. This is a conservative estimate, not a guarantee against memory spikes in running websites or other services. Shared host budgets across independent processes are not centrally reserved; use container/systemd memory limits and headroom. There is no live eviction of active sessions.

Defaults: DOM_MIRROR_CONTEXT_MIB=256, DOM_MIRROR_HOST_RESERVE_MIB=2048, DOM_MIRROR_CGROUP_RESERVE_MIB=512, DOM_MIRROR_MAX_SESSIONS=16, DOM_MIRROR_MAX_SESSIONS_PER_OWNER=5, DOM_MIRROR_MAX_STREAMS=16, CLIENT_FIRST_MAX_SESSIONS=4. Tune after measuring actual workloads. On three nodes, choose budgets that protect co-located services rather than setting 100 on each worker. The existing idle handoff and empty Chromium shutdown remain enabled.

## K3s (opt in)

deploy/k3s/pool.yaml is an example, not applied by installing DOMBrowser. Change origins and resource limits, build and distribute the image, label only approved nodes with dombrowser-worker=true, and create the namespace and the two secret files as a Kubernetes Secret. The sample deploys one MCP and one client-first worker per labelled node; remove an unused role if only one is required. Gateway uses headless Services and normal DNS lookup. It has no Kubernetes API permissions. NetworkPolicy allows worker ingress from gateway only; ensure the cluster actually enforces it. The example uses private cluster HTTP; use a trusted network and avoid cross-host plaintext outside it. No Ingress is installed automatically; configure TLS ingress for the four public hosts and WebSocket upgrade as above.

Example preparation (operator must explicitly run these):
```sh
docker build -f deploy/pool.Dockerfile -t dombrowser:pool .
# Push/import the image to the container runtime of EACH approved node.
kubectl create namespace dombrowser
kubectl -n dombrowser create secret generic dombrowser-credentials --from-file=pool=/secure/pool.secret --from-file=mcp=/secure/mcp.secret
# Edit pool.yaml origins and limits before applying.
kubectl label node YOUR_NODE dombrowser-worker=true
kubectl apply -f deploy/k3s/pool.yaml
```
Use a registry image reference for multi-host deployment, or import with k3s ctr images import on each node. Mint a client link through the private Unix socket:
```sh
kubectl -n dombrowser exec deployment/dombrowser-gateway -- node pool/mint.mjs https://example.com/
```
The sample uses non-root Chromium and retains chromiumSandbox:true. Verify Chrome can start under your runtime's user-namespace and seccomp configuration. Do not disable Chromium sandboxing to make a deployment start. If RuntimeDefault blocks the required user namespace, configure a vetted runtime-specific sandbox profile before deploying. The sample has ephemeral worker identities/profile data, and no persistent profile route by default. It is not a live migration or HA guarantee.

## Tests

node --test engine/admission.test.mjs pool/pool.test.mjs
node --test pool/live-pool.test.mjs (real Chromium, installed npm dependencies, local test workers)
