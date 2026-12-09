# Chromium container sandbox on Linux amd64

`deploy/chromium-seccomp.json` is an opt-in static OCI seccomp profile for the Go worker. It preserves Chromium's namespace and renderer seccomp sandboxes while retaining a non-root container, dropped Linux capabilities and no privilege escalation. Native systemd deployment does not need this profile. The existing Kubernetes manifests are unchanged.

## Provenance and scope

The baseline is [Moby's default seccomp profile](https://github.com/moby/profiles/blob/9ee3204f0d0cfa19ca2c6a7b0fcf5a2b353954ae/seccomp/default.json), Git blob `9c0fcd1c2ab524e1044af172b003b8b5563388f5`. Its Apache-2.0 license is retained in `deploy/chromium-seccomp.LICENSE`. DOMBrowser modifications and the validation record are described here.

The profile resolves Moby's conditional rules for **Linux amd64, kernel 4.8 or newer, and no container capabilities**. It then adds the three Chromium rules below. The exported profile contains OCI `architectures` and syscall rules, with no Docker-specific `archMap`, `includes` or `excludes` fields. Passing a Docker profile with unresolved capability conditions directly to Kubernetes can silently discard those conditions; do not do that. This profile is not validated for another architecture or for privileged containers.

Default action remains `SCMP_ACT_ERRNO` with EPERM. The existing `clone3` ENOSYS rule remains in place so libc can use `clone`.

| Additional syscall rule | Restriction | Purpose |
| --- | --- | --- |
| `clone` | Argument 0 masked by `0x0e020000` must equal zero | Allows Chromium user, PID and network namespaces while keeping mount, UTS, IPC and cgroup namespace flags denied |
| `unshare` | Argument 0 masked by `0x8fffffff` must equal zero | Permits only user, PID and network namespace flags |
| `chroot` | Allowed by seccomp; normal kernel capability checks still apply | Lets the sandbox seal its filesystem after entering its own user namespace |

No `CAP_SYS_ADMIN`, `CAP_SYS_CHROOT` or other capability is added to the container. `chroot` remains unavailable in the original container user namespace when capabilities are dropped. `mount`, `setns`, `bpf`, module loading and privileged administrative calls remain denied.

## Docker acceptance

Build the selected release image first and replace the image tag below with that exact release. A read-only filesystem also needs writable, private temporary home storage for Chromium's crash handler. The example uses uid/gid 1000 from `go-pool.Dockerfile`.

```sh
docker run --rm --network none --read-only \
  --cap-drop ALL --security-opt no-new-privileges \
  --security-opt "seccomp=$(pwd)/deploy/chromium-seccomp.json" \
  --pids-limit 512 --memory 1g --shm-size 256m --ulimit core=0 \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=256m \
  --tmpfs /home/node:rw,noexec,nosuid,nodev,size=64m,uid=1000,gid=1000,mode=700 \
  --entrypoint /usr/bin/chromium dombrowser:RELEASE \
  --headless=new --disable-gpu --disable-dev-shm-usage \
  --no-first-run --no-default-browser-check \
  --user-data-dir=/tmp/chrome-probe --allow-chrome-scheme-url \
  --dump-dom chrome://sandbox
```

Require Namespace as the Layer 1 sandbox, PID and network namespaces enabled, and Seccomp-BPF/TSYNC enabled. No `--no-sandbox`, `--disable-setuid-sandbox`, unconfined seccomp or unconfined AppArmor is used. The setuid helper is unnecessary: Chromium uses the unprivileged user namespace sandbox.

Also run the real Go worker with the same container settings and fresh synthetic credentials. Verify MCP `browser_open` for the demo, a canonical DOM snapshot, page text readback and session close. A standalone `unshare` check alone does not establish that the browser works.

A negative boundary check must still fail with EPERM, including after creating a user namespace:

```sh
docker run --rm --network none --read-only \
  --cap-drop ALL --security-opt no-new-privileges \
  --security-opt "seccomp=$(pwd)/deploy/chromium-seccomp.json" \
  --pids-limit 128 --memory 256m \
  --entrypoint /usr/bin/unshare dombrowser:RELEASE \
  --user --map-root-user /usr/bin/unshare --mount true
```

## K3s deployment gate

The profile can be installed beneath each selected node's configured kubelet seccomp directory, for example as `dombrowser/chromium-amd64.json`. On the tested K3s nodes this directory is `/var/lib/rancher/k3s/kubelet/seccomp`, not `/var/lib/kubelet/seccomp`. Confirm the configured kubelet root before installing. Select it with a worker-only container security context:

```yaml
securityContext:
  allowPrivilegeEscalation: false
  capabilities:
    drop: [ALL]
  seccompProfile:
    type: Localhost
    localhostProfile: dombrowser/chromium-amd64.json
```

Retain the existing non-root pod settings, runtime AppArmor profile, limits and NetworkPolicy. Provision writable temporary and home directories if using a read-only root filesystem. Install the same profile bytes on every selected node before starting the pod. Use a digest-pinned image rebuilt from the release tree. Keep the original manifests on RuntimeDefault until this explicit profile has passed an isolated real-browser smoke on the chosen containerd runtime. This document and profile do not install files on nodes or change host security policy.

The profile resolves the demonstrated Docker seccomp denial. It does not certify three-node routing, persistent profile placement, NetworkPolicy enforcement or any Kubernetes rollout. Those remain separate acceptance checks.

## Validation record, 2026-12-09

On server-100, Ubuntu kernel `6.8.0-149-generic`, Docker `29.7.0`, runc `1.3.6`, using image `sha256:7fddda95dae5f2d1d15b69a6739707da962b2d00e1bc5fa1579ef2c9c2647d3a`:

- Host user namespaces worked for the service user; `unprivileged_userns_clone=1` and `apparmor_restrict_unprivileged_userns=0`. The same two sysctl values were read on server-44 through an existing read-only demo pod. No policy was changed.
- The default container seccomp profile rejected user namespace creation with EPERM. Keeping Docker's AppArmor profile and every other setting unchanged, adding only `unshare(CLONE_NEWUSER)` allowed the namespace diagnostic.
- Chromium required restricted namespace `clone`/`unshare`, then `chroot` inside the new user namespace. The final **static OCI** profile passed `chrome://sandbox`: Namespace, PID namespaces, network namespaces, Seccomp-BPF and TSYNC all enabled. Chromium reported that it was adequately sandboxed.
- The Go worker under that exact static profile opened the demo through authenticated MCP, returned canonical DOM and expected test-form text, and closed the session successfully. Credentials were generated inside the disposable container.
- The negative mount-namespace probe still returned EPERM after entering a user namespace. All probe containers were removed.

This validates the Linux amd64 sandbox profile and the candidate image on Docker. It does not replace acceptance of a freshly built final release.

## K3s and physical-host followup, 2026-12-09

The same static profile passed the real Go worker on server-44 with K3s v1.35.9+k3s1 and containerd 2.2.7-k3s1: namespace and renderer sandboxes, negative mount-namespace boundary, canonical DOM, real form readback, binary WebSocket and session cleanup. Non-root execution, zero capabilities, no privilege escalation, runtime AppArmor and a read-only root filesystem were retained.

Server-100 K3s has an existing per-pod ancestor `pids.max=64`; both diagnostic Chromium and real MCP open failed with thread-creation EAGAIN. That policy was not changed. Physical two-host pool placement and affinity instead passed with native Go on 100 and the sandboxed K3s worker on 44 through an authenticated API port-forward. This is not all-K3s or direct CNI acceptance. Server-88 was excluded.

See [the exact artifacts, results, deployment prerequisites and cleanup record](go-k3s-acceptance-20261209.md).
