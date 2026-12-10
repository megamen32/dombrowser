# DOMBrowser Go engine

Go + Chromedp is an optional server backend for the existing DOMBrowser. The original JavaScript viewer, rrweb recorder/replayer, Scramjet frontend, MCP App and resource rewriting remain in use. There is no separate Go browser interface. The Go worker runs without a Node process; optional Scramjet and pool controllers continue to use their existing Node implementations.

Select the backend explicitly in the service configuration. See [deployment](../docs/go-deployment.md) for standalone Go, three private hosts and a K3s overlay, and the dated operational receipts for the installed production revision. Kubernetes is not a dependency of the binary or gateway.

## Build and run an isolated preview

Generate assets from the same checkout and locked npm dependencies as the binary:

```sh
npm ci --prefix engine
node go-engine/build-assets.mjs /tmp/dombrowser-go-assets
(cd go-engine && go build -o /tmp/dombrowser-go ./cmd/stage)
/tmp/dombrowser-go --listen=127.0.0.1:18479 \
  --chrome=/usr/bin/google-chrome \
  --fixture=engine/fixture.html --next=engine/next.html \
  --rrweb=engine/node_modules/rrweb/dist/rrweb.umd.min.cjs \
  --canonical-assets=/tmp/dombrowser-go-assets --public-web --preview
```

Open the root URL for a public preview session, or `/?demo=1` for the registered fixture. The explicit `--preview` flag enables the loopback-only launcher and test `/api/*` routes; they are disabled on normal workers and cannot be enabled on a pool worker. Without `--public-web`, only registered fixtures are available.

The public launcher creates a guarded `about:blank` session, without requiring public DNS or an HTTP response, then redirects to the original `/view`. Its `/view-api/hello`, RPC, binary WebSocket and SSE fallback retain the existing contracts, rrweb node IDs, native actions and edit acknowledgements. Server and generated assets must be upgraded together. Assets now include the storage codec and optional frame/media helpers.

## DOM, resources and state

Each session owns an isolated Chromium BrowserContext. A worker lazily starts one shared Chromium, stops it when no contexts remain after the configured empty interval, and starts it again on demand. A failed browser generation invalidates its old sessions and resource capabilities.

Managed popups retain their owner BrowserContext, storage, network policy and tab limit. A new popup is published only after its controls are installed; the current viewer tab stays selected until the user or MCP selects the popup. Self-closing windows release their slot. Both `window.open` and `target="_blank" rel="noopener"` retain their browser semantics.

The worker uses Chromedp's official loopback WebSocket transport for CDP control. A bounded decorator can address the original autoattached session during noopener startup, which the installed Chromedp API cannot adopt. Init commands are sent in the same order as the existing Playwright initializer, followed by resume and awaited replies. That original session owns the popup's network and child-target policy until close, avoiding in-flight request replay. The managed popup's first redundant default child autoattach command is disabled before Chrome receives it; this preserves initial paused iframe sessions on Chrome 152. The adjustment is scoped to the known target/session and exact SDK default, and Chrome returns the actual command response. DOM/native control and the published recorder use the normal Chromedp target. The CDP listener binds to `127.0.0.1`; it is not an ingress or service endpoint.

The recorder transfers rrweb through a bounded queue. History stores compact gzip entries without a retained raw duplicate. The logical limits remain 16,000,000 bytes and 2048 events per tab. Viewer batches decode only events actually sent; generation/cursor resets recover lost history. One indivisible event may exceed the usual batch target, up to the history limit. An event beyond that bound invalidates the generation instead of silently dropping a delta. Closing a tab releases its history and rejects late recorder callbacks.

Public browsing uses a guarded proxy: all DNS answers are validated, connections are pinned to public IPs, redirects are checked, and only HTTP 80 and HTTPS 443 are accepted. Named site policies restrict exact origins. The trusted resource rewriter runs the original generated JavaScript in the blocked root target of the same Chromium process. Passive assets remain bound to the owning session/tab; capture, rewriting, streaming, cache bounds and cancellation are handled by Go. Use a separate passive resource origin for production SVG and native media.

Canvas and unsupported embed regions retain bounded JPEG overlays while the DOM remains the primary surface. `DOM_MIRROR_FRAME_DOM=1` enables the frame DOM helper, and `DOM_MIRROR_NATIVE_MEDIA=1` enables the existing media-control contract with an isolated asset origin. These are separate features from whole-page pixel mode. Cross-origin target integration and managed popups have dedicated real-browser regression tests through their actual viewer/MCP paths. The original widget preserves native seek intent across older replay events and delayed acknowledgements; MP4/WAV tests verify the source and replay positions without feedback commands.

Custom stateless rewrite-only bundles may omit `releaseRewriteIndex`. Stateful rewrite-only bundles must provide synchronous index cleanup; a cleanup function may return no value. Frame DOM requires `resetFrameTab`, `releaseFrameDocument`, and `releaseFrameTab`, plus `releaseRewriteIndex` and `releaseRewritePrefix` when resource rewriting is enabled. The worker checks that these entry points are functions before the first BrowserContext is admitted. Cleanup phases each receive a bounded attempt, and failed cleanup keeps its owner slot charged until a later attempt succeeds or the Chromium generation ends.

Storage transfer version 2 uses the same codec in the Go worker and Scramjet. It preserves localStorage, IndexedDB databases, stores, indexes, keys and records, including Blob/File, typed arrays, DataView, cycles, and auto-increment generator state. Native storage partitions retain their top-level site and cross-site ancestor identity, including historical iframe scopes after navigation. Cookies retain host-only/domain identity, HttpOnly and CHIPS partition metadata. Each Scramjet capability owns a separate physical storage namespace; upstream database names remain logical names within that scope.

Profiles retain private permissions and owner/site scope. Go can read legacy version-one profiles using the pinned Playwright 1.65.1 decoder; profiles with version-two database graphs or storage partitions require a compatible version-two reader. Ordinary state uses the legacy profile format only when conversion is lossless. An older Node or Go release must not be pointed at new rich profiles without a compatible backup or migration. Validation rejects malformed or unrepresentable state before replacing a stored profile; concurrent external profile changes are not overwritten. Opaque native storage keys or values that the codec cannot reconstruct keep the source session available and never authorize data omission. See [the complete transfer contract](../docs/transparent-storage-transfer.md) and storage/profile tests.

## Client-first handoff

The original `adapters/scramjet/viewer-server.mjs` selects Go only when both `DOM_GO_ENGINE_URL` and `DOM_GO_ENGINE_TOKEN_FILE` are configured. The Engine credential must be separate from the MCP and pool credentials. The adapter does not import or launch the Node browser backend in this mode.

A local Scramjet link starts no server browser. Handoff checks observable unsupported state, stops new upstream work, drains all outstanding responses and cookie persistence, and imports the version-two storage snapshot and client environment into a staged Go context while the original local iframe stays attached. The source is rechecked and detached only after exact revision/scope/owner acknowledgement; an aborted handoff resumes the same original page. The existing DOM/pixel viewer is reused. Return first prepares a snapshot while the Go session stays alive. The local browser restores it into a fresh scope and reads back both IndexedDB/localStorage and the complete cookie jar before acknowledging that exact prepared revision. Only that acknowledgement permits Go to recheck activity/storage and close its context. Restoration failure cancels preparation and returns the user to the existing Go session; no page script runs in the partially restored destination.

A lost commit response retries the same ticket and converted snapshot. Failed context disposal retains its admission charge until cleanup is confirmed. Once drift validation and profile checkpoint pass, the return enters a closing phase. A transient disposal failure returns HTTP 503 and retains the ticket; retry, expiry, or the reaper can confirm closure and atomically publish the same receipt. Preparation timeout and cancellation cannot erase a closing return. The bounded receipt cache uses a one-minute expiry. This supports recovery within running processes, not durable recovery across arbitrary process restarts.

Manual and automatic return use the same complete storage path, without a confirmation dialog or a discard option. An incompatible old client cannot silently send a cookies/localStorage-only snapshot: Go handoff requires version negotiation and the current capability's storage scope. The client also upgrades its service worker to the release's exact asset version before opening a frame.

Automatic return requires an unwatched, clean, idle page with transferable storage, no pending writes and no open sockets. It prepares the return, but Chromium remains allocated until the local browser restores and acknowledges the snapshot. A disconnected local browser therefore does not cause premature data disposal. The client capability rotates when return preparation is issued. A later handoff can restart Chromium and, through the optional gateway, choose a different worker. Existing commands are never replayed on another worker after failure. The [pool documentation](../docs/worker-pool.md) describes placement and route affinity.

## MCP and admission

`--mcp-token-file=/absolute/private/file` or `DOM_MIRROR_SECRET_FILE` enables authenticated Streamable HTTP `/mcp` through the official Go SDK. The original 13 tool names, MCP App resource `ui://dom-mirror/browser-v1.html`, UI metadata, DOM and pixel contracts are retained. The public viewer base is `--public-base` or `DOM_MIRROR_PUBLIC_URL`; use an independently reachable passive resource origin for an external MCP host. A browser SDK test is distinct from acceptance in an external MCP consumer.

Optional pool identity uses `DOM_MIRROR_ROUTE_ID` and `DOM_POOL_SECRET_FILE`. Go uses the same Node gateway for static workers or headless-Service DNS. Local admission remains authoritative and considers session caps, pending opens, host memory, cgroup headroom and configured reserve margins. The public proxy has a separate bounded connection budget, `max(64, 4 × session limit)` with a ceiling of 4096. Authenticated metrics include its active requests, CONNECT tunnels and capacity rejections. Viewer stream capacity is configured separately with `DOM_MIRROR_MAX_STREAMS`; its default is 16. Status/telemetry also report compact-history sizes without an additional monitoring service. Session rows skipped while busy are counted explicitly. Do not derive a safe 100-user limit from idle RAM or configured caps alone.

## Regression commands

From the repository root, with locked dependencies and generated assets available. Live adapter tests require the locked development dependencies, including `playwright-core`; the production install may still omit them:

```sh
npm ci --prefix adapters/scramjet --include=dev
REPO_ROOT="$(pwd)"
(cd go-engine && \
  CHROME_BIN=/usr/bin/google-chrome \
  RRWEB_BUNDLE="$REPO_ROOT/engine/node_modules/rrweb/dist/rrweb.umd.min.cjs" \
  REWRITE_BUNDLE=/tmp/dombrowser-go-assets/rewrite.js \
  FRAME_DOM_BUNDLE=/tmp/dombrowser-go-assets/frame-dom.js \
  STORAGE_CODEC_BUNDLE=/tmp/dombrowser-go-assets/storage.js \
  CANONICAL_ASSETS=/tmp/dombrowser-go-assets \
  PUBLIC_WEB_TEST=1 go test -p 1 -count=1 -v ./...)
(cd go-engine && go vet ./...)
npm test --prefix engine
STAGE_URL=http://127.0.0.1:18479 PUBLIC_WEB_TEST=1 node go-engine/test-canonical.mjs
npm run test:storage --prefix adapters/scramjet
node --test pool/*.test.mjs
DOM_GO_TEST_BINARY=/tmp/dombrowser-go DOM_GO_TEST_ASSETS=/tmp/dombrowser-go-assets \
  npm run test:storage-live --prefix adapters/scramjet
STAGE_BINARY=/tmp/dombrowser-go CANONICAL_ASSETS=/tmp/dombrowser-go-assets \
  PUBLIC_WEB_TEST=1 node go-engine/test-client-first.mjs
STAGE_BINARY=/tmp/dombrowser-go CANONICAL_ASSETS=/tmp/dombrowser-go-assets \
  PUBLIC_WEB_TEST=1 node --test go-engine/test-pool.mjs
```

Public-network acceptance can select a reachable ordinary HTTP(S) page with `PUBLIC_WEB_TEST_URL`. The client-first runner derives its test cookie domain from that URL. Set `PUBLIC_WEB_TEST_TEXT` to non-empty expected visible text when overriding `PUBLIC_WEB_TEST_URL` for the Go public proxy test; otherwise its default Example Domain/documentation-example assertions remain. For the original iframe MCP App consumer, use `WIDGET_PUBLIC_URL`; a non-empty `WIDGET_PUBLIC_TEXT` is required with that URL override to verify the selected page content, including rejecting unexpected error documents. Text-only pages are supported and links are not required. Without a URL override the default example page is checked for its known title. These are explicit test inputs, not relaxed browser network policy. For example, IANA's reserved-domain page works with `PUBLIC_WEB_TEST_TEXT='IANA-managed Reserved Domains'`.

The original `engine/test-widget.mjs` also runs against the Go worker with `DOM_MIRROR_MCP_URL` and an isolated `DOM_MIRROR_SECRET_FILE`. It renders the served App resource inside a browser host iframe and exercises input, canvas, scrolling, AX references and site-scoped MCP. This is separate from acceptance in a particular third-party ChatGPT or Claude host.

The canonical test needs an explicitly enabled isolated preview. `PUBLIC_WEB_TEST=1` opts into real public-page acceptance; it is not routine monitoring. The client-first and pool runners create their own workers and synthetic credentials and clean up their own child processes. They do not reuse a user's browser or production tokens. The original `adapters/scramjet/viewer-live.test.mjs` is also reused against the Go adapter for UI parity.

## Bounded load scenarios

`test-load.mjs` exercises the original Node client host and public gateway mirror routes with two Go workers. It first allocates 100 client capabilities and checks both process trees and worker metrics for zero server Chromium. It then opens the configured number of server contexts, obtains a binary frame for every viewer, holds all viewer connections open together for the configured duration (five seconds by default), returns the sessions through the gateway, and verifies that both Chromium process trees exit.

Run it as a non-root service user in a dedicated cgroup with memory/task limits, a finite overall runtime limit, and control-group cleanup. The runtime limit must cover the selected hold plus setup and cleanup. For the maximum fifteen-minute hold, a twenty-minute limit leaves five minutes for those phases; choose a larger explicit allowance for slower targets or startup. For the 100-context scenario the validation setup allows 20 GiB and 8192 tasks; these are test ceilings, not a recommendation for every website or deployment. The harness raises only its own session/stream caps and keeps host/cgroup memory reserves.

```sh
STAGE_BINARY=/tmp/dombrowser-go CANONICAL_ASSETS=/tmp/dombrowser-go-assets \
  GO_LOAD_TEST=1 GO_LOAD_SERVER_CONTEXTS=20 LOAD_REPORT_FILE=/tmp/go-load20.json \
  node go-engine/test-load.mjs
STAGE_BINARY=/tmp/dombrowser-go CANONICAL_ASSETS=/tmp/dombrowser-go-assets \
  GO_LOAD_TEST=1 GO_LOAD_SERVER_CONTEXTS=100 LOAD_REPORT_FILE=/tmp/go-load100.json \
  node go-engine/test-load.mjs
```

The default public target is the static `https://example.com/` page; `GO_LOAD_TARGET` can select another ordinary HTTP(S) page. Reports and failure diagnostics omit URL credentials, query strings and fragments; navigation still uses the original URL. `GO_LOAD_HOLD_MS` accepts a bounded five-second to fifteen-minute hold. With `GO_LOAD_ACTIVITY=1`, the harness alternates DOM/pixel modes, resizes and scrolls, requires fresh application frames on every connection and samples memory, contexts, viewer count and rejection counters throughout the hold. It distinguishes text DOM frames from binary JPEG frames. These scenarios measure 100 allocated client links, real server contexts, simultaneous viewer sockets, handoff latency, process counts and cgroup memory. They do not launch 100 rendered Scramjet client tabs, exercise continuous video or establish long-duration production capacity. First handoffs run with concurrency four. Unchanged JPEG frames may be deduplicated. The scenario report starts after configuration and binary/asset validation succeeds. Failures during that initial validation exit with a configuration or file error and do not create or update `LOAD_REPORT_FILE`. Once the scenario has started, a failed run preserves its phase, HTTP operation/status, exception class/code, child exit states and worker metrics. Published failure diagnostics exclude raw response bodies, exception messages/stacks and child output, which can echo URL secrets in arbitrary representations.

## Verification and release gates

Verified on 2026-12-08. Consumer tests use real Chromium, the existing JavaScript UI and generated canonical assets:

| Check | Evidence |
| --- | --- |
| Complete Go suite and static analysis | 111/111 tests passed with zero failed or skipped tests, including public browsing and final canonical assets; `go vet ./...` passed. The two benchmark command packages contain no tests |
| Original Node regression suite | 57/57 passed, zero skips; includes the existing browser/resource/profile/MCP/binary consumer tests, signed-front routing and seven native seek regressions |
| Adapter and pool units | 16/16 passed: credential isolation, HTTP/body and binary WS forwarding, transactional return retry and signed original-front routing |
| Original viewer and Scramjet UI | Canonical DOM/native input, mutation, canvas overlay/click, public IANA resources and binary WS passed; the existing Scramjet UI test passed local rendering/tabs, handoff and DOM/pixel switching |
| Real public client-first cycle | Passed with the final Go binary: cookies/localStorage, binary WS, watched-idle protection, capability rotation, zero Node-owned Chromium, Go Chromium release/restart and automatic return |
| Two Go workers through the public gateway | Passed deferred placement, signed original-front hello/return, DOM/binary/resource contracts, rebalance after return and failed-worker 503 without replay |
| Native MP4 and WAV | Real original widget passed play/pause/seek/rate/volume/fallback with a deliberately stale cast before each seek request; source and viewer retain the requested position with one seek RPC per element |
| Extended MCP actions | Real consumer test passed double/right click, target text, full-page JPEG, large evaluation, statement fallback and non-replay of runtime errors |
| State and profile recovery | Playwright to Go to Playwright passed rich IndexedDB values/indexes/keys/cycles and partitioned cookies; invalid state cannot overwrite a profile, and reopening after the last tab self-closes retains storage |
| Popup and cross-origin frames | 15 targeted race-enabled tests passed: ordinary/noopener lifecycle, initial and nested child frames, before-application recorder, DOM/native actions, stale references and cleanup |
| Bounded startup and diagnostics | A deliberately suspended real Chrome times out initialization while browser-state metrics remain responsive; a successful tab stays live beyond that timeout |
| Compact history and transport | Targeted gates passed logical caps, cursor recovery, lazy decompression, close cleanup, canceled queued writes, bounded commands and overflow retirement |
| Public proxy capacity | Real CONNECT test held 216 tunnels, rejected the next before dialing, then reused a released slot; DNS/private-address guards and byte forwarding remain enforced |
| Optional deployment packaging | Both Kustomize variants rendered with nine objects; image built with sandbox helper. Container Chromium launch is blocked by the tested runtime namespace policy, so Docker/K3s rollout remains gated |

The final combined Go run uses the final canonical assets, including the media seek fix. Binary and viewer assets are released together. External MCP tool acceptance and visual acceptance in an external MCP App host are separate checks.

Two bounded load scenarios also passed on the same final Go binary, with the original Node front and gateway on one physical host:

| Measurement | 20 server contexts | 100 server contexts |
| --- | ---: | ---: |
| Initially allocated local capabilities | 100, zero server Chromium | 100, zero server Chromium |
| Contexts per Go worker | 10 / 10 | 50 / 50 |
| Simultaneous binary viewers held for five seconds | 20 | 100 |
| Handoff p50 / p95 | 720 / 1424 ms | 736 / 1295 ms |
| Active-phase cgroup memory | 2.440 GiB | 9.796 GiB |
| Peak through Chromium release | 2.663 GiB | 10.047 GiB |
| Task / public-proxy capacity rejections | 0 / 0 | 0 / 0 |
| Contexts / Chromium descendants after return | 0 / 0 | 0 / 0 |

Exact results, binary hash, cgroup/task ceilings and workload limits are recorded in [the benchmark record](bench/README.md#bounded-public-handoff-and-viewer-load). History-byte totals are partial because the metrics samples skipped 2 and 60 busy session rows. These short static-page runs do not establish three-host performance, 100 rendered client browser tabs, continuous-video capacity or soak stability. Container sandbox compatibility, an actual three-host/K3s rollout and external MCP App rendering remain distinct operational gates. Building or running the preview does not switch a production service.


## Operational readiness fixes, 2026-12-09

The follow-up release removes the default public-start network dependency and adds real-browser regressions for MCP recovery after the last script-owned window closes. Timed-out context disposal retains its retry handle and capacity accounting; a lost successful disposal response is reconciled against Chromium's actual context list.

Original MCP response fields `service` and `nodes` are retained alongside the Go `ax` field. The original widget consumer verifies those fields through real rendering and input. Native media captures a local seek before the queued browser event, so an older rrweb pause cannot overwrite it; unchanged positions are deduplicated during slow decoding.

The initial readiness run (`regression-final-20261209.jsonl`, 2026-12-09 from 08:46 to 08:48 Europe/Moscow) reported 124 passes with zero failures or skips. It predates the subsequent cleanup and return fixes. Static analysis, 12 adapter/pool checks, 10 media checks, the original iframe MCP App consumer, and the client-first return/restart cycle passed at that checkpoint.

The later 138-pass working-tree gate is scoped separately in [the operational record](../docs/go-production-readiness-20261209.md). Use the candidate-specific source hashes, validation results and deployment receipts in [PR 26](https://github.com/megamen32/dombrowser/pull/26) to assess later revisions.

The transparent storage follow-up is tracked in [PR 27](https://github.com/megamen32/dombrowser/pull/27). Its [targeted acceptance record](../docs/go-storage-transfer-acceptance-20261209.md) covers complete IndexedDB/cookie transfer, real drift recovery and destination failure through the original UI. Final immutable-artifact and installation results are recorded separately from these candidate checks.

See [the container sandbox profile and its runtime evidence](../docs/chromium-container-sandbox.md). It fixes the demonstrated seccomp restriction while retaining Chromium's namespace and renderer sandboxes. A container smoke, a Kubernetes smoke and a production rollout are recorded separately.
