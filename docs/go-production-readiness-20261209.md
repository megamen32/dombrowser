# Initial Go production checkpoint, 2026-12-09

## Current deployment

**Observed at 09:15:43 Europe/Moscow:** production is running source commit `46dc35531ff89dc1a02d0cdd58d582e50abc5932` from `/home/roomhacker/dombrowser-release-46dc355-go`. Both production units are active/running. The live Go executable matches the release manifest:

`SHA-256 6cfb33b7cc23f9af45830f2da0ab9aafe12ad03fa314c338b7204631b869436b`

This is the historical operational snapshot of the initial Go deployment. The later followup working-tree Go gate is recorded separately below. Remaining followup gates and exact-revision installation/live acceptance are outside this snapshot; a later deployment needs its own receipt.

| Component | Production process |
| --- | --- |
| Browser/session engine | `dombrowser.service`, Go executable `bin/dombrowser-go`, Chromium/chromedp, loopback `127.0.0.1:37863` |
| Original client interface and Scramjet adapter | `dombrowser-client-first.service`, Node `viewer-server.mjs` from the same release |
| Browser rendering | Chromium; the existing JavaScript interface and recorder remain part of the application |

The migration replaces the server browser/session engine with Go. The Scramjet frontend adapter continues to run on Node.

### Public entry points

| Purpose | Link |
| --- | --- |
| User interface | https://dombrowser.bezrabotnyi.com |
| Server mirror origin; opened through a session link | https://mirror.dombrowser.bezrabotnyi.com |
| Passive resource origin | https://assets.dombrowser.bezrabotnyi.com |
| Registered production MCP, OAuth through GPTAdmin | https://mcp.bezrabotnyi.com/server/dombrowser/mcp |

The production MCP registration reported ready with 13 tools. The public UI/origins match the effective service environment and route configuration.

### Corrected credentials and operational receipt

Both units load `engine.token` from `/etc/dombrowser/go-engine.token`. Their effective `DOM_GO_ENGINE_TOKEN_FILE` values were verified in the running process environments:

- Engine: `/run/credentials/dombrowser.service/engine.token`.
- Scramjet adapter: `/run/credentials/dombrowser-client-first.service/engine.token`.

The adapter's engine URL is `http://127.0.0.1:37863`. No credential values are included in this document or the receipt.

The guarded read-only snapshot is:

`/var/backups/dombrowser/go-20261209-46dc355/corrected-installed-20261209.json`

It records source/binary identity, both active units, effective credential paths, eight service/config hashes, and **zero Chrome-family processes in both production service cgroups** at capture. Unit identities, config hashes and binary hash were checked again before the exclusive receipt write.

The original `installed.json` is retained as historical evidence. It captured the adapter before the credential-path correction and is not the authoritative current service-state receipt.

## Acceptance evidence and its scope

| Evidence | Result and boundary |
| --- | --- |
| Final followup working-tree Go gate | `final-followup-go-20261209.jsonl`: **138 pass results = 98 top-level tests + 40 subtests**, zero failures or skipped tests. Engine 60.352 s; stage 64.171 s; two benchmark command packages had no tests. Ran 09:13:48–09:15:53 Moscow with the public/media/storage flags and retained Node fallback. This validates the tested working tree, separately from the deployed 46dc355 snapshot. |
| Actual user Mac Chrome, production UI | Release owner observed the IANA page through local Scramjet → server DOM with an image → live stream at 1256×719 → local mode, with the page preserved. |
| Registered production MCP | Release owner opened the demo, typed, submitted, read the resulting page text, and closed the session successfully. |
| Original MCP App iframe host harness | `widget-compat-20261209.log` and `widget-compat-result-20261209.json` passed real iframe/canvas, resize, Cyrillic input, submit barrier, scrolling, public IANA page, authenticated resource and site-scoped MCP. This is host-harness acceptance; native ChatGPT MCP App rendering is not certified. |
| Physical worker pool | Two actual hosts passed placement, capacity refusal, independent page readback, viewer hello, binary WS affinity and cleanup. Runtime was native Go on 100 plus K3s Go on 44. |
| K3s sandbox on 44 | Namespace/PID/network sandboxes and Seccomp-BPF/TSYNC passed under uid 1000, caps dropped, no privilege escalation, runtime AppArmor and read-only rootfs. Real MCP/DOM/form/WS/cleanup passed. |

The earlier initial suite (`regression-final-20261209.jsonl`) recorded 124 passes at 08:46–08:48 Moscow; it remains historical evidence. All suite/widget logs are under `/home/roomhacker/dombrowser-go-stage/`. Exact pool/container artifacts and cleanup are documented in [the K3s and physical-host acceptance record](go-k3s-acceptance-20261209.md). Load and soak measurements are recorded separately in [the benchmark report](../go-engine/bench/README.md).

## Rollback material retained

The previous Node release remains at `/home/roomhacker/dombrowser-release-2b9a0ce`, including the original engine and Scramjet entry points. The existing `90-performance-release.conf` drop-ins still reference it; the current Go selection is supplied by each unit's `95-go-readiness.conf`.

`/var/backups/dombrowser/go-20261209-46dc355` retains the prior unit/drop-in state, the pre-deployment process receipt and the profiles that existed at backup time. No rollback was exercised as part of this operational snapshot. A subsequent deployment must preserve the corrected current configuration and recheck the installed revision before changing live pointers.

## Scoped remaining work

1. **Final source and deployment:** finish the remaining followup gates, deploy the exact accepted revision, and record its receipt and live acceptance. The followup working-tree Go suite is green; the historical 46dc355 operational receipt remains a separate record.
2. **Native ChatGPT MCP App:** run acceptance in that actual external client's native App surface. The successful iframe harness does not establish that result.
3. **All-K3s rollout:** server-100's pod ancestor PID budget is 64; actual Chromium/MCP startup fails with thread-creation EAGAIN. The budget was preserved. A reviewed Chromium-capable pod/node PID budget and a new real-worker smoke are prerequisites.
4. **Three physical hosts and direct cluster networking:** server-88 was NotReady and excluded. The two-host test used authenticated API port-forward to 44, so direct cross-node CNI/policy behavior and a three-host rollout remain unverified.

K3s is optional for the main native Go release. Its remaining deployment prerequisites do not alter the successful production UI/MCP results recorded above.
