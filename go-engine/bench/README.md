# DOMBrowser benchmark update — 2026-12-08

## Revisions and isolation

- Node baseline: deployed main `2b9a0ce9ea0c2a1af977d5595f2a5b8759518ec1`, imported directly from its immutable release directory (not the running production process).
- Go baseline: feature branch `906805c0e07317caaa15a9c928edcdc23b66a731`.
- Chrome 152.0.7977.64, Node 22.22.2, Go 1.26.4; server-100 Linux amd64.
- Dedicated transient unit, 8 GiB MemoryMax, 4096 TasksMax, 800% CPUQuota.
- Both engines: one Chromium process tree, one independent BrowserContext and one tab per session, same registered demo fixture and 920x650 viewport. 1/5/10/25 contexts; 25 sequential canvas clicks per stage across the open sessions. Each trial waits for the real rrweb mutation and captures the regional JPEG. PSS and USS sampled after two GC cycles and a 750 ms settling period; controller and Chrome process tree counted separately.
- Single sequential run per engine on a shared host. This is not a throughput or concurrent-user latency benchmark. Browser startup flags differ; Chrome PSS differences are not attributable solely to the language. Go starts Chrome before the measured first open, Node launches lazily; cold-open measurements are not directly comparable. Registered fixture avoids the public resource-rewriter path. No HTTP, MCP, TLS, viewer rendering, public assets or profiles in these timing measurements.

## Actual engine results

| Contexts | Node controller PSS MiB | Go controller PSS MiB | Node Chrome PSS MiB | Go Chrome PSS MiB | Node DOM+JPEG p50 ms | Go DOM+JPEG p50 ms |
|---:|---:|---:|---:|---:|---:|---:|
| 1 | 118.74 | 10.56 | 346.04 | 449.46 | 33.31 | 49.67 |
| 5 | 120.70 | 11.16 | 871.61 | 908.38 | 33.31 | 33.48 |
| 10 | 123.52 | 11.99 | 1496.86 | 1446.29 | 33.35 | 33.35 |
| 25 | 131.58 | 14.50 | 3353.18 | 3030.90 | 33.53 | 33.52 |

At 25 contexts controller PSS is 89% lower, total PSS is 12.6% lower (3484.76 vs 3045.40 MiB). DOM+JPEG p95 is 65.53 vs 50.75 ms; action p50 is 4.60 vs 4.18 ms. At smaller stages the Go p95 is not uniformly better. This demonstrates small controller overhead but not a general rendering speedup.

Linear fit over 5, 10, 25 contexts, extrapolated to 100: Node ~12.53 GiB and Go ~10.75 GiB total on this light fixture. Controller-only ~172 vs 27 MiB, or ~145 MiB difference. The ~1.77 GiB total gap is a workload-specific model, not a measured Go saving or production sizing guarantee. That engine comparison did not run 100 contexts; the later public-handoff measurements below use a different workload and are not a Node/Go comparison. The older 1000-item fixture's Chrome footprint was larger.

## Synthetic rrweb history

Both Go modes generate the exact earlier Node history.mjs synthetic workload: 10 sessions, 5450 events, 159908650 logical JSON bytes. Compact gzip uses Go gzip.BestSpeed with a reused writer and exact copied compressed entries; raw uses byte copies. Both parse the event header. This measures a candidate storage representation, not a change to the live engine. Separate processes, 1 GiB MemoryMax and 200% CPUQuota.

| Metric | Raw | Compact gzip |
|---|---:|---:|
| Retained payload bytes | 159908650 | 12990870 |
| Additional PSS after GC (MiB) | 212.23 | 26.38 |
| Additional PSS after explicit scavenging (MiB) | 172.88 | 15.50 |
| Store time (ms, all 10 histories) | 1599.84 | 2580.20 |
| Read up to 3 MB logical, p50 ms | 0.0015 | 11.39 |

Payload decreases 91.9%. PSS after GC decreases 87.6%, equivalent to ~1.82 GiB less at 100 fully populated histories by linear extrapolation. This is **additional** synthetic history memory, not included in the light-fixture baseline at full budget. The raw read is only referencing retained bytes, while gzip must decode; it excludes wire encoding. Preserve a 16 MB logical cap, compress large events, avoid decoding metadata-only reads, and decode only the actual bounded wire batch. Do not retain both raw and gzip copies.

## Earlier completed driver/transport measurements

Existing artifacts: `/home/roomhacker/dombrowser-bench-20261208/.bench/README.md`, `*-isolated.jsonl`, `chromiumoxide.jsonl`, `transport/wire-drain.jsonl`, `history.jsonl`.

At 25 contexts in the earlier **driver-only** comparison: Playwright 81.55 MiB/1.165 ms p50 evaluate; Chromiumoxide 6.89 MiB/0.676 ms; Chromedp 13.79 MiB/0.460 ms; Rod 13.20 MiB/0.588 ms. Same Chrome and local 1000-item page. These are separate microbenchmarks, not the current complete-engine results.

At 100 synthetic JPEG connections (1500 frames): SSE 191528400 bytes, binary WS 143592500 bytes (-25%); server CPU 2234.5 vs 1318.1 ms. The SSE trial completed fewer actions than WS, so the CPU/latency comparison is not a strictly identical-action workload. DOM-only: 6130100 vs 4883600 bytes, CPU 1303.9 vs 1099.9 ms. Loopback with synthetic clients, not a browser end-to-end rendering test. Binary WS and SSE fallback already implemented.

## Reproduce

From repository root, build the existing canonical assets first (engine npm dependencies required):
```sh
node go-engine/build-assets.mjs /tmp/dombrowser-go-assets
cd go-engine
GOMAXPROCS=2 go build -p 2 -o /tmp/bench-engine ./bench/engine
GOMAXPROCS=2 go build -p 2 -o /tmp/bench-history ./bench/history
```
Run `bench/run.py` in a dedicated transient unit (not the production service), with `BENCH_NODE_ENGINE` pointing to the immutable Node baseline engine directory, `CANONICAL_ASSETS=/tmp/dombrowser-go-assets`, `BENCH_GO_BIN=/tmp/bench-engine`, `BENCH_MAX_CONTEXTS=25`. Run each `/tmp/bench-history raw` and `/tmp/bench-history gzip` as a separate process in a small isolated unit. Ensure adequate RAM; run.py checks host headroom and the unit must impose hard cgroup caps. Raw JSONL results from this run are checked in under results/.

## Bounded public handoff and viewer load

The later 2026-12-08 release candidate incorporates main `2b9a0ce` and its optional pool/idle-return contracts. It adds deferred Go worker placement, compact live rrweb history, profile/state interoperability and lifecycle/resource admission. The complete functional verification record is in [the Go README](../README.md#verification-and-release-gates).

These two sequential runs use binary SHA-256 `4fe938d10b7dfc4353043317a3c7c4440df8074e144c210f446a97c2228b0732`, Chrome 152.0.7977.64 and canonical assets-v14. Final native-media assets-v15 change the widget's seek-state handling; the load harness exercises the wire protocol and does not render that widget. There are two Go workers, the existing Node Scramjet host and the existing public gateway on one physical Linux host. The Node frontend owns no Chromium. The target is the static public `https://example.com/` page with four concurrent handoffs.

| Measurement | 20 server contexts | 100 server contexts |
| --- | ---: | ---: |
| Local client capabilities before handoff | 100 | 100 |
| Initial Go contexts / Chromium processes | 0 / 0 | 0 / 0 |
| Go contexts per worker | 10 / 10 | 50 / 50 |
| Simultaneous binary viewers | 20 | 100 |
| Viewer hold duration | 5 seconds | 5 seconds |
| Viewers receiving a binary frame | 20 | 100 |
| Handoff p50 / p95 | 720 / 1424 ms | 736 / 1295 ms |
| Active-phase cgroup memory | 2.440 GiB | 9.796 GiB |
| Peak through release | 2.663 GiB | 10.047 GiB |
| Memory after Chromium release | 138.336 MiB | 150.223 MiB |
| Active tasks / limit | 935 / 4096 | 3512 / 8192 |
| Cgroup memory ceiling | 12 GiB | 20 GiB |
| Task / public-proxy rejections | 0 / 0 | 0 / 0 |
| Contexts / Chromium descendants after return | 0 / 0 | 0 / 0 |

The non-root units have a 600-second lifetime limit and control-group cleanup. Every viewer remains connected simultaneously for five seconds, and all sessions subsequently return through the gateway. Both units exited successfully and left no Chromium descendants. The full machine-readable reports are [20 contexts](results/load20-20261208.json) and [100 contexts](results/load100-20261208.json). Run the harness with the isolated-unit limits and commands in [the load instructions](../README.md#bounded-load-scenarios).

These are short functional/load checks, not 100 rendered Scramjet client tabs, a continuous-video test, a three-host/K3s test or a long-duration capacity guarantee. Each unchanged page produced one binary frame; static JPEG deduplication can suppress later frames. Cgroup memory includes the Go workers, their Chrome process trees and the Node front/gateway, and cannot be compared directly to the PSS-only engine measurements above. The history-byte aggregates are partial: the respective samples skipped 2 and 60 busy session rows. No production service was replaced by these runs.

An earlier 100-context run exposed a fixed 64-CONNECT proxy budget despite available RAM. The budget now scales with session capacity, and the final runs recorded zero proxy rejections. An intermediate run also stalled during initialization; its cause was not established. A separate real-Chrome regression demonstrated unbounded first-target initialization and blocked browser-state diagnostics, both of which are now bounded and covered. The later successful runs do not prove the cause of that intermediate stall.
