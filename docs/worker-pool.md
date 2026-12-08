# Optional browser worker pool

The default is still standalone: no gateway, no Kubernetes, no additional service, no new credential. Existing IDs and limits stay unchanged unless the worker/admission environment is set.

## Modes

- Standalone: run the existing engine and client-first services as before. Optionally enable local admission alone with DOM_MIRROR_ADMISSION=1.
- Static pool: run independent MCP and/or client-first workers on trusted private hosts. Start the optional Node gateway. No cluster needed.
- Kubernetes/K3s: use the same workers and gateway. The gateway resolves the individual worker Pod IPs from headless Service DNS. No Kubernetes API, service account token, custom controller, Redis, or database.

The gateway routes new MCP browser opens to the worker with most available browser slots. Client-first links are assigned at mint time, with remaining client link capacity and browser headroom considered. Once assigned, a client-first link, its local transport, server handoff, and return stay on that worker. Automatic redistribution of an existing client-first link is not implemented. New links can select a different worker. Each worker keeps its own shared Chromium, caches and sessions. MCP and client-first are separate roles and, if both are deployed on one node, may each run one Chromium. Neither worker migrates live BrowserContexts. If a worker disappears, existing sessions fail closed (503); actions are never retried on another worker. Reopening a new ephemeral session can choose another node.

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

Persistent MCP profiles are intentionally not load-balanced. Set DOM_POOL_PROFILE_ROUTE to one stable MCP worker with private persistent profile storage; without it, named profile opens are rejected. Keep that worker ID stable across its restarts and do not assign it to another host unless profile storage has been migrated. Default ephemeral sessions require no registry persistence. Existing standalone IDs are not pool-routable: activate only after draining them.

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
