# Optional Go deployment

Go replaces the server browser engine while the existing JavaScript viewer, Scramjet host and pool gateway stay in use. Neither Docker nor K3s is a runtime dependency. The existing `deploy/pool.Dockerfile`, `deploy/k3s/pool.yaml` and standalone Node commands keep their current behavior. This guide describes an explicit alternate deployment; it does not switch any running service.

## Build one release

Build the binary and viewer assets from the same checkout and locked dependencies:

```sh
npm ci --prefix engine --omit=dev
npm ci --prefix adapters/scramjet --omit=dev
node go-engine/build-assets.mjs /opt/dombrowser/go-assets
(cd go-engine && go build -trimpath -o /opt/dombrowser/bin/dombrowser-go ./cmd/stage)
```

Ship `tools.json` from this build with the viewer. The MCP server reads it on
startup. Route POST `/view-api/workspace` to the Go service alongside `hello`,
`rpc` and `events`; allow the viewer's 15-second command poll to finish.

The example installation root is `/opt/dombrowser`; it must contain this checkout's `engine`, `adapters/scramjet` and `pool` directories. Generate assets before switching a service. Run `node adapters/scramjet/build-cookie-bridge.mjs --check` to verify the committed cookie runtime against its pinned upstream dependency. The assets include the original viewer and MCP App, resource rewriter, frame/media helpers and the shared version-two storage codec. The Scramjet host verifies the exact four upstream asset hashes before applying its compatibility transforms; a different npm build requires review, not a best-effort patch. The Go worker needs Chromium and these files at runtime, but it does not start Node. The optional client host and gateway are still Node processes.

Alternatively, build the opt-in combined image:

```sh
docker build -f deploy/go-pool.Dockerfile -t dombrowser:go-pool .
```

This image defaults to the Go worker; explicit Node commands still run the original gateway or Scramjet host from the same release. It runs as uid 1000, uses `dumb-init`, and includes Debian Chromium. It does not enable the anonymous preview launcher. Use a release-specific tag or digest for deployment and distribute the same image to every selected node.

## Credentials and origins

Keep three independent private credentials, each at least 32 characters:

| Credential | Setting | Components |
| --- | --- | --- |
| MCP bearer | `DOM_MIRROR_SECRET_FILE` or `--mcp-token-file` | Go MCP workers and gateway |
| Pool probe | `DOM_POOL_SECRET_FILE` | Pool workers and gateway |
| Client engine | `DOM_GO_ENGINE_TOKEN_FILE` or Go `--client-token-file` | Go workers, Scramjet host and gateway |

Generate fresh random values, store them in readable private files, and distribute them over the trusted administrative channel. Do not copy a capability from a viewer URL into a credential file. The Engine credential is sent only to the private `/internal/client/*` API and is never added to public viewer or asset requests.

Configure four public HTTPS origins: MCP/viewer, active Scramjet, inert mirror, and passive assets. The gateway settings are `DOM_POOL_MCP_ORIGIN`, `DOM_POOL_CLIENT_ORIGIN`, `DOM_POOL_MIRROR_ORIGIN`, and `DOM_POOL_RESOURCE_ORIGIN`. The workers use the corresponding `DOM_MIRROR_PUBLIC_URL`, `CLIENT_FIRST_ORIGIN`, `CLIENT_FIRST_MIRROR_ORIGIN`, and `DOM_MIRROR_RESOURCE_ORIGIN`. Forward the original Host and Origin, WebSocket upgrade, and unbuffered SSE. Keep `/internal/pool/*`, `/internal/client/*` and the mint socket private. Worker HTTP is intended for a trusted private network; it is not transport encryption.

## One host, without a gateway

For one host, bind the Go worker to loopback and point the existing Scramjet host directly to it:

```sh
# Go worker environment
DOM_MIRROR_SECRET_FILE=/etc/dombrowser/mcp.secret
DOM_GO_ENGINE_TOKEN_FILE=/etc/dombrowser/engine.secret
DOM_MIRROR_PUBLIC_URL=https://mcp-browser.example.com
DOM_MIRROR_RESOURCE_ORIGIN=https://assets-browser.example.com
DOM_MIRROR_PROFILE_DIR=/var/lib/dombrowser/profiles
DOM_MIRROR_FRAME_DOM=1
DOM_MIRROR_NATIVE_MEDIA=1
```

Export those settings and start the binary with the explicit paths in `deploy/go-worker.service`, or adapt that optional systemd unit. The unit is a template for an existing non-root `dombrowser` service user, not an installer. Its environment file is `/etc/dombrowser/go-worker.env`; provide private writable profile storage and credentials owned by that service user. The default listen address is `127.0.0.1:37863`.

For the existing `node adapters/scramjet/viewer-server.mjs`, add:

```sh
DOM_GO_ENGINE_URL=http://127.0.0.1:37863
DOM_GO_ENGINE_TOKEN_FILE=/etc/dombrowser/engine.secret
CLIENT_FIRST_HANDOFF=1
CLIENT_FIRST_ORIGIN=https://browser.example.com
CLIENT_FIRST_MIRROR_ORIGIN=https://mirror-browser.example.com
DOM_MIRROR_RESOURCE_ORIGIN=https://assets-browser.example.com
```

Omitting `DOM_GO_ENGINE_URL` preserves the existing JavaScript browser backend. A local Scramjet link allocates no server Chromium. DAV1 prepares an inert Go context, confirms exact source retirement and then activates that copy. The source backup stays until live activation is confirmed. A return rotates the local capability and stages complete storage restoration. The Go context closes only after the actual local browser restores and acknowledges the prepared revision; the shared Chromium can then stop after its configured empty interval.


### Provision the native CST1 data journal

CST1 adds a durable commit point for supported storage. Before that point, a failed transfer retains the original live source. After it, recovery uses acknowledged journal snapshots and may create a new JavaScript realm. DAV1 remains the underlying inert-copy protocol. The gateway's open-operation journal contains routing metadata; the native CST1 journal contains the storage snapshots themselves.

Give each Go worker its own private, persistent directory outside the release. Initialize it explicitly as that worker's service user before starting the configured worker:

```sh
/opt/dombrowser/bin/dombrowser-go --init-transfer-journal=/var/lib/dombrowser-go/transfers
```

Then configure the worker:

```sh
DOM_TRANSFER_JOURNAL_DIR=/var/lib/dombrowser-go/transfers
```

The equivalent runtime flag is `--transfer-journal-dir`. The optional systemd template reserves `/var/lib/dombrowser-go` with private ownership; ensure that parent exists with the service user's ownership before the explicit initialization command. The initialization mode exits before loading assets, starting Chromium or opening a listener. Ordinary service startup opens existing state and does not recreate missing, damaged or locked journals.

Use a filesystem that supports atomic rename, fsync and advisory locking. Keep the directory at 0700 and its data at 0600. These files can contain login cookies and site data, so use the same access and backup protections as browser profiles. Never mount one writable journal into independent active workers or copy it to a replacement while the original worker may still act.

The native worker advertises `committedStorageTransferVersion:1` and its journal identity only when the configured store is healthy. The client negotiates that capability explicitly. Loss of the journal does not authorize resetting operation IDs, activating a baseline or replaying an action on another worker. Retain the native journal and gateway affinity journal across release replacement.

The bundled K3s example still needs an operator-selected persistent volume and stable identity for each native worker before CST1 can be enabled there. Its ephemeral pod/profile layout is insufficient for this data-recovery contract. Do not point CST1 at `emptyDir` or an image directory. Provisioning those volumes and validating recovery after a pod replacement are separate cluster work; the standalone systemd deployment can use CST1 without K3s.


## Three private hosts, without K3s

Use the existing Node gateway and a static worker list. Cross-host Engine traffic requires operator-provided HTTPS termination with certificates verified by the calling Node process. Provide one stable TLS origin per Go worker and per Node front, plus a private TLS origin for the gateway; the example does not install those listeners or a PKI. Bind each underlying HTTP listener to loopback on its own host and preserve the original Host/Origin, authorization, WebSocket upgrade and response streaming through the corresponding TLS terminator. These addresses are examples, not discovered host addresses:

| Host | Go listen address | Unique Go route ID |
| --- | --- | --- |
| server-100 | `127.0.0.1:37863` behind its private TLS origin | `node100-m` |
| server-44 | `127.0.0.1:37863` behind its private TLS origin | `node44-m` |
| server-88 | `127.0.0.1:37863` behind its private TLS origin | `node88-m` |

On each Go worker, set `DOM_MIRROR_ROUTE_ID` to its table entry, configure the three credential files and public origins above, and pass the corresponding `--listen`. For the systemd template, use `DOM_GO_LISTEN` in its environment file. A non-loopback Go listener requires the authenticated pool configuration.

Run at least one original client host, for example on server-100 at loopback port 37865 behind its own private TLS origin. Give it its own route ID `node100-c`, `DOM_POOL_SECRET_FILE`, `DOM_MIRROR_BIND=127.0.0.1`, `PORT=37865`, and the usual client origins. Set `DOM_GO_ENGINE_URL` to the gateway's verified private HTTPS origin. A same-host adapter may use the gateway's literal loopback HTTP address.

Example gateway environment:

```sh
DOM_POOL_WORKERS='[{"kind":"mcp","url":"https://mcp-100.pool.internal"},{"kind":"mcp","url":"https://mcp-44.pool.internal"},{"kind":"mcp","url":"https://mcp-88.pool.internal"},{"kind":"client","url":"https://front-100.pool.internal"}]'
DOM_POOL_SECRET_FILE=/etc/dombrowser/pool.secret
DOM_MIRROR_SECRET_FILE=/etc/dombrowser/mcp.secret
DOM_GO_ENGINE_TOKEN_FILE=/etc/dombrowser/engine.secret
DOM_POOL_MCP_ORIGIN=https://mcp-browser.example.com
DOM_POOL_CLIENT_ORIGIN=https://browser.example.com
DOM_POOL_MIRROR_ORIGIN=https://mirror-browser.example.com
DOM_POOL_RESOURCE_ORIGIN=https://assets-browser.example.com
DOM_POOL_BIND=127.0.0.1
DOM_POOL_SOCKET=/run/dombrowser-pool/control.sock
DOM_POOL_OPEN_OPERATIONS_DIR=/var/lib/dombrowser-pool/open-operations
PORT=37866
```

Run `node pool/gateway.mjs` only after the configured private TLS origins work and retain their exact worker identity; the remote client host uses `DOM_GO_ENGINE_URL=https://gateway.pool.internal`. These names are placeholders for operator-provided listeners, not bundled endpoints. Configure a trusted CA through normal Node trust settings when using private certificates; never disable certificate or hostname verification. The Go-enabled gateway rejects remote cleartext upstreams before sending credentials, including authenticated status probes, and does not use HTTP DNS discovery. HTTP is retained only for `127.0.0.1`, `localhost` and `[::1]` within the same host. Firewall private TLS listeners and backend HTTP ports; keep `/internal/client/*` and `/internal/pool/*` off public ingress. A public reverse proxy reaches only the gateway's allowlisted public routes.

The front link stays on its original client host. Each server handoff is placed among eligible Go workers using current capacity. The Go session's route prefix keeps commands, binary WebSocket, resources and return operations on that worker. After return, the next handoff can select another worker. A worker failure never causes an action to be replayed elsewhere. See [the pool contract](worker-pool.md#go-workers-and-placement-at-server-handoff-opt-in).


### Initialize the private recovery journal once

The Go adapter gateway requires `DOM_POOL_OPEN_OPERATIONS_DIR`. On a fresh systemd installation, create the parent before the first service start: `StateDirectory=` is created only when systemd starts the unit. The template assumes an existing `dombrowser` user and group; use the actual service account and release path if different. Provision the parent with privilege, then initialize the child as that unprivileged user:

```sh
sudo install -d -o dombrowser -g dombrowser -m 0700 /var/lib/dombrowser-pool
sudo -u dombrowser node /opt/dombrowser/pool/open-operations.mjs init /var/lib/dombrowser-pool/open-operations
```

These are first-install commands. An existing correctly owned parent needs no reprovisioning; do not use ownership changes or initialization as automatic repair for a live journal.

Run this as an explicit provisioning step before opening the service to handoffs. It is not a startup hook. Do not add it to `ExecStartPre`, an init container, or crash recovery. Missing, corrupt or locked state must stop DAV1 traffic. Keep the existing journal through ordinary restart and release replacement; restore a verified journal or coordinate a drain before replacing lost state.

The journal uses private files, atomic rename, fsync and kernel `flock`; the runtime image includes `util-linux`. It stores operation routing/binding hashes and published session IDs, not browser storage or credentials. One gateway owns each journal. Bounded timestamped operations retain their original worker process and fixed twelve-hour deadline across gateway restart. A worker restart at the same address does not inherit the original operation, and unknown or expired session bindings do not fall back to another process.

For the optional Go K3s overlay, provision the separate `dombrowser-open-operations` PVC before starting the gateway. Its filesystem must preserve the private child modes and UID 1000 ownership across unmount, remount and node movement, as well as support atomic rename, fsync and flock. The gateway retains `fsGroup: 1000` so its existing root-owned 0440 credential Secret remains readable. The Go overlay adds `fsGroupChangePolicy: OnRootMismatch` to avoid recursively widening journal permissions when the PVC root already has the expected group, group access and setgid bit. Do not chmod that mount root to 0700: it is the `open-operations` child that must be private.

Use a separate, explicit one-off operator pod with the same release image, UID/GID 1000, `fsGroup: 1000` and `fsGroupChangePolicy: OnRootMismatch`. Let the selected storage configuration establish the expected mount-root permissions before creating the child; initialize the journal once as UID 1000. Delete the pod, remount the same claim with the same security context, and validate both the original journal bytes and private ownership/modes before permitting the gateway Deployment. Run this read-only journal check from `/app` in the remounted validation pod; it reads existing state and releases its temporary kernel lease without initializing or rewriting the journal:

```sh
node --input-type=module -e 'import {createOpenOperations} from "./pool/open-operations.mjs"; const journal=createOpenOperations({directory:"/var/lib/dombrowser-pool/open-operations"}); try { await journal.ready(); } finally { await journal.close(); }'
```

The check must pass, the journal hash must match the pre-unmount hash, and `stat` must still show UID 1000 with a 0700 child and 0600 journal. Test the actual storage driver and mount options: [Kubernetes documents](https://kubernetes.io/docs/tasks/configure-pod-container/security-context/#delegating-volume-permission-and-ownership-change-to-csi-driver) that CSI `VOLUME_MOUNT_GROUP` delegation bypasses `fsGroupChangePolicy`. A driver that changes private child modes is unsupported until its preserving configuration is verified. Do not weaken the journal permission check or repair permissions automatically on startup. Remove the validation pod before starting the single Recreate gateway. Neither pod is an init container or restart hook. The original Node-only overlay needs no recovery journal.


## K3s overlay, explicitly optional

The original Node example remains at `deploy/k3s`. The alternate `deploy/k3s-go` Kustomize overlay reuses its namespace, headless Services, Node gateway, Node client hosts, limits and NetworkPolicy. It changes the MCP worker command to Go, enables the private Engine API, and points client hosts at the gateway for deferred placement.

Render both locally to review the difference:

```sh
kubectl kustomize deploy/k3s
kubectl kustomize deploy/k3s-go
```

Before applying anything, configure the actual public origins, resource limits and image reference, distribute the image to each approved node, and create the third secret entry. The Go overlay also requires an operator-created `dombrowser-private-upstreams` ConfigMap: `DOM_GO_ENGINE_URL` must be a verified private HTTPS origin for the gateway, and `DOM_POOL_WORKERS` must contain the static, stable HTTPS origin for every Go worker and Node front. Their TLS terminators, certificate trust and private routing are prerequisites supplied by the operator; no TLS server or certificate authority is created by these manifests. Both keys are mandatory, with no HTTP fallback, so missing configuration stops the pods. Provide any private CA mount and normal Node trust configuration explicitly. The following are operator rollout commands, not installation side effects:

```sh
kubectl create namespace dombrowser
kubectl -n dombrowser create secret generic dombrowser-credentials \
  --from-file=pool=/secure/pool.secret \
  --from-file=mcp=/secure/mcp.secret \
  --from-file=engine=/secure/engine.secret
kubectl -n dombrowser create configmap dombrowser-private-upstreams \
  --from-literal=DOM_GO_ENGINE_URL=https://YOUR_PRIVATE_GATEWAY_TLS_ORIGIN \
  --from-file=DOM_POOL_WORKERS=/secure/go-pool-upstreams.json
kubectl label node YOUR_APPROVED_NODE dombrowser-worker=true
kubectl apply -k deploy/k3s-go
```

For an existing deployment, update the existing Secret through your normal secret-management process instead of recreating it. Label only the intended nodes. A local Docker image is not automatically available to K3s/containerd: publish a versioned registry image or import it on each approved node. Configure TLS ingress separately for the four public origins and block the internal routes there.

The sample runs one Go worker and one client host on each labelled node. The client host uses the Go backend and does not start its own Chromium. Kubernetes schedules pods and enforces their limits; the gateway chooses a worker for a new browser session. The Go overlay removes inherited HTTP DNS discovery and uses the required static verified TLS upstream list; each origin must identify one stable worker, not a load-balanced replacement process. The original Node-only overlay retains its separate headless-DNS behavior. No Kubernetes SDK, API token, custom scheduler, Redis or database is introduced.

The manifest retains non-root processes, dropped capabilities, `RuntimeDefault` seccomp and no privilege escalation. Verify that real sandboxed Chromium starts under the chosen container runtime. If that runtime blocks Chromium's namespace sandbox, use a reviewed runtime configuration before rollout; do not disable the browser sandbox. Verify that the cluster enforces the included NetworkPolicy.

## Release and rollback gates

1. Build the binary and assets from the exact release tree. Run the existing Go, Node, canonical viewer, Scramjet handoff and two-worker acceptance gates listed in [the Go README](../go-engine/README.md).
2. In the actual runtime, exercise a real page, DOM replay/input, binary WebSocket and return with generated test credentials. A green TCP/health probe alone does not establish that Chromium can start.
3. For a distributed rollout, validate private routing on the selected hosts, fresh placement, affinity on worker loss, and resource admission with the actual limits. A single-host native Go release does not depend on a three-host rollout, K3s or a 100-user load claim; those have separate acceptance gates.
4. Drain existing sessions before changing route IDs or switching the release. Preserve the previous binary, assets, configuration and compatible profile backup for rollback. Live BrowserContexts cannot be migrated.
5. Switch only the explicitly selected services after these gates pass. Keep the old Node entry point available while validating the Go release. Rich version-two profiles are not readable by an older Node/Go release; retain a compatible pre-upgrade backup and account for later profile writes before rolling back. Never replace newer user state merely to make an older binary start.

Named MCP profiles require `DOM_POOL_PROFILE_ROUTE` pinned to a stable worker and private persistent storage. The sample K3s pod IDs and profile directories are ephemeral; it does not provide durable profiles or transparent failover. Do not share a writable profile directory across active workers. Unknown or unrepresentable state is rejected instead of silently truncated, and return to Scramjet is limited to state its client transport can preserve. A disconnected viewer does not force-return a dirty page, live socket or active write.

The supplied configuration is opt in and has been locally rendered. Applying it, validating container sandbox compatibility, testing a real three-node K3s cluster and measuring 100-user capacity are distinct operations; they must not be inferred from a manifest render or a two-worker test.

## Validation record (2026-12-08)

Both Kustomize variants rendered locally with nine objects, preserving the Node base and enabling Go only in the overlay. The optional image built successfully, including the explicit chromium-sandbox package. An isolated container verified the private credential boundary and disabled preview, then attempted a real Chromium session with uid 1000, dropped capabilities, no-new-privileges and the default runtime security profile. The host refused namespace creation (Operation not permitted); the setuid fallback was also prevented by no-new-privileges. The test container and synthetic credential were removed.

Container browser execution is therefore not validated under that runtime configuration. No sandbox was disabled and no host policy was changed. A reviewed runtime profile that supports Chromium's namespace sandbox, followed by the same real-browser smoke, is required before a Docker/K3s rollout. The image is a packaging candidate from the working tree; rebuild it from the final verified release.


## Container sandbox follow-up

The default-runtime namespace denial recorded above was isolated and reproduced on 2026-12-09. The versioned [Chromium seccomp profile](chromium-container-sandbox.md) permits only the additional operations needed for Chromium's own namespace sandbox. It has passed real Docker Chromium and Go MCP acceptance with a non-root user, dropped capabilities, no privilege escalation and the runtime AppArmor profile. Use the documented runtime checks and node-local installation process; do not infer Kubernetes rollout or three-host acceptance from this Docker result.
