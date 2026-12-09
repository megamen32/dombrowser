# Go runtime and physical pool acceptance, 2026-12-09

## Result

| Check | Result |
| --- | --- |
| Sandboxed Go worker on server-44, K3s/containerd | Passed |
| Sandboxed Go worker on server-100, K3s/containerd | Blocked by the existing per-pod PID limit of 64 |
| Pool placement and session affinity across physical server-100 and server-44 | Passed with a native worker on 100 and a K3s worker on 44 |
| Three-host or all-K3s rollout | Not accepted; server-88 was excluded |

This is runtime and transport acceptance of the recorded candidates. It does not certify a newly built final release image.

## Nodes and exact artifacts

| Node | Address | Kernel | Kubernetes / runtime |
| --- | --- | --- | --- |
| roomhacker-server-100 | 192.168.2.100 | 6.8.0-149-generic | v1.35.9+k3s1 / containerd 2.2.7-k3s1 |
| server-44 | 192.168.2.5 | 6.8.0-124-generic | v1.35.9+k3s1 / containerd 2.2.7-k3s1 |

Both selected nodes reported Ready. No workload was scheduled to server-88.

- Container image: `docker.io/library/dombrowser:go-candidate-20261208`.
- Image config ID: `sha256:7fddda95dae5f2d1d15b69a6739707da962b2d00e1bc5fa1579ef2c9c2647d3a`.
- Imported OCI manifest: `sha256:88021ffc725501075b312b129863ac6729135bf1f417eb03b7510fa045f50951`, identical on both nodes.
- Native executable: `/home/roomhacker/dombrowser-go-stage/bin/dombrowser-go-compat-20261209`, SHA-256 `6cfb33b7cc23f9af45830f2da0ab9aafe12ad03fa314c338b7204631b869436b`.
- Native assets: `/home/roomhacker/dombrowser-go-stage/assets-media-readiness-v2-20261209`; browser `/usr/bin/google-chrome`.
- Unchanged `pool/gateway.mjs`: SHA-256 `3751ba9e928193a36d43da433d8a5c27da8e250369e8fd3efd13de1475e38d35`.

The container image predates the final readiness followups. The native executable is also a recorded candidate, not an assertion about later source revisions.

## K3s sandbox acceptance on server-44

The isolated namespace was `dombrowser-acceptance-20261209`. Pods were pinned by `nodeName`; credentials were synthetic and distinct for pool, MCP and engine access. The namespace had a four-pod, 5 GiB and five-CPU limit, plus a NetworkPolicy allowing only traffic within that namespace. The worker had a 2 GiB / two-CPU limit and one browser-session slot.

The worker ran as uid/gid 1000, with all capabilities dropped, no privilege escalation, RuntimeDefault AppArmor, and a read-only root filesystem. Private memory-backed volumes supplied `/tmp`, `/home/node` and `/dev/shm`. The service-account token was not mounted.

The exact seccomp profile hash was:

`e30c84ac6eca94c11ab7a478bf2f651d005158c7ed68bcab33cf91d24782b834`

A real startup first exposed the configured K3s kubelet root. On these nodes the profile must be installed at:

`/var/lib/rancher/k3s/kubelet/seccomp/dombrowser/chromium-amd64-e30c84ac6eca.json`

The standard `/var/lib/kubelet/seccomp` location was not used by this kubelet. The matching Localhost reference is `dombrowser/chromium-amd64-e30c84ac6eca.json`. The same bytes were installed in the actual K3s directory on 100 and 44.

Observed acceptance:

- `/proc/self/status`: uid 1000, effective capabilities zero, `NoNewPrivs: 1`, `Seccomp: 2`; writing under `/app` failed with EROFS.
- `chrome://sandbox`, opened with `--allow-chrome-scheme-url`: Layer 1 Sandbox = Namespace; PID namespaces, network namespaces, Seccomp-BPF and TSYNC = Yes.
- The nested user-namespace/mount-namespace probe still failed with EPERM.
- Unauthenticated worker status returned 401.
- Authenticated MCP opened the demo, returned the canonical DOM payload, typed and submitted `k3s-node44-m`, and read that value from the resulting page.
- The canonical viewer received a binary WebSocket frame of 8,886 bytes.
- Closing the session restored zero sessions and one available slot. A subsequent process readback found no remaining Chromium process.

## Why server-100 K3s is not ready

The worker container started, but Chromium could not create the required threads. Both the standalone sandbox diagnostic and an actual MCP `browser_open` failed with `pthread_create: Resource temporarily unavailable`.

The restrictive limit was on the pod's ancestor cgroup:

`k3sworkloads.slice/k3sworkloads-kubepods.slice/k3sworkloads-kubepods-burstable.slice/k3sworkloads-kubepods-burstable-pod6cc78b43_7d06_4326_9127_aacd992e089e.slice/pids.max = 64`

The container's own `pids.max` showed 154043, which did not reveal the tighter ancestor limit. The enclosing workload slice had a 1024-task limit. Neither limit was changed, and no manual cgroup exception was used.

Before an all-K3s rollout, select a Chromium-capable pod PID budget, account for the node-wide task budget, and repeat the real Go worker acceptance on 100. A successful seccomp profile does not remove this resource prerequisite.

## Physical two-host pool acceptance

The existing gateway ran on loopback port 18489 on server-100. Its workers were:

| Route | Physical host | Execution | Gateway connection |
| --- | --- | --- | --- |
| node100-m | roomhacker-server-100 | Bounded native Go test unit | 127.0.0.1:18487 |
| node44-m | server-44 | Pinned K3s/containerd pod | 127.0.0.1:18488, authenticated Kubernetes API port-forward |

The forward used the API on server-44. This proves placement and affinity across actual physical hosts; it does not certify direct cross-node CNI connectivity or NetworkPolicy enforcement.

The 6.18-second acceptance opened two sessions through the gateway and observed one session on each worker. A third open was refused with HTTP 503; an invalid MCP bearer was refused with 401.

Each session independently passed canonical DOM, a unique real form submission/readback (`physical-node100-m` and `physical-node44-m`), signed viewer hello, and a binary WebSocket frame from its owning worker. Frame sizes were 8,894 and 8,896 bytes. Both sessions closed, both capacities returned to one free slot, and later process readback found Chromium gone on both hosts.

## Evidence and cleanup

Evidence is retained on server-100 under:

`/home/roomhacker/dombrowser-go-stage/k3s-acceptance-20261209/`

The key files are `provenance.json`, `nodes.json`, `worker-placement.json`, `workloads.json`, `worker-probe.cjs`, `worker-44.log`, `node100-pid-limit.json`, `worker-100-mcp.log`, `physical-pool-probe.cjs`, `physical-pool-result.json`, and `cleanup.json`.

All acceptance units were stopped; ports 18487, 18488 and 18489 were confirmed closed. The test namespace and its workloads, policies and synthetic credentials were removed. The local synthetic credential files and native test profile directory were removed.

Namespace deletion encountered stale discovery for the cluster's virtual `metrics.k8s.io/v1beta1` API. After the controller reported all content removed and explicit reads confirmed the owned resources were empty, only this empty acceptance namespace was finalized. A subsequent API read returned NotFound. No APIService or cluster policy was modified; `namespace-finalization.json` records that cleanup.

The candidate image cache and named opt-in seccomp profile files remain staged on the two selected nodes. Production routes, other workloads, kubelet PID limits and the existing deployment manifests were unchanged. A final-release image smoke, direct CNI/policy checks, persistent-profile placement and three-host acceptance remain separate deployment gates.
