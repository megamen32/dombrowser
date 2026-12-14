# Targeted transparent-transfer acceptance, 2026-12-09

This record covers targeted candidate verification before the final immutable
release build. It does not identify an installed production revision. The final
aggregate gates, review and installation receipt belong to [PR 27](https://github.com/megamen32/dombrowser/pull/27).

The accepted contract is [complete version-two storage transfer](transparent-storage-transfer.md):
no confirmation dialog, no data-discard path, full supported IndexedDB and
cookie state, and closure only after native destination restoration/readback.

## Original UI with real Go and Chromium

The strengthened consumer used the original settings and mode buttons. Its Go
candidate was `91a8c69efe4fe1e40c17e55335b2876f4441a496fcb7c3de24bf9d3a71bf691a`.
The run completed in **32.624 seconds**, with unchanged captured sources,
canonical assets and binary. The exact candidate predates only a separately
tested rejection guard for unnegotiated legacy partition transfer; its
negotiated version-two path is unchanged.

- Local → DOM → Local and Local → Screen → Local preserved the complete rich
  storage snapshot, including database schema, structured values, counters and
  ordinary/partitioned HttpOnly cookies.
- Dialog count was zero.
- A real background localStorage mutation in the test-owned Go Chromium caused
  a drift rejection. The browser reloaded into a fresh scope, restored the newer
  snapshot and acknowledged its new revision.
- The previous local website storage and controller cookie database stayed
  intact until replacement readback and acknowledgement, then were retired.
- A destination quota failure cancelled preparation and left the original Go
  session alive. Retrying completed without omitting data.
- After each successful cycle, server sessions, pending contexts and Go-owned
  Chromium descendants were all zero.
- The test unit was inactive with MainPID zero and an empty cgroup.

Evidence under `/home/roomhacker/dombrowser-go-stage/`:

| Receipt | SHA-256 |
| --- | --- |
| `transparent-handoff-current-v2-recovery-v3-20261209.json` | `4e90197d9645c429d4af4f49a0ebfe77fcdfcdee020b35eccbe00f417991bdeb` |
| Corresponding `-consumer.json` | `c9bd0df5319f1776d8430d3c1f4edbad9585c9846a1090cda8a2ade72403fac1` |
| Corresponding consumer TAP log | `3ff27695ff2e8f17e82260c7ce6bdb979632a0bba6be7445403549a6a9b5f26c` |

The earlier first-party-only prototype and old consent/partial-transfer runs are
preserved as historical evidence. They are not substitutes for this contract or
for final immutable-artifact acceptance.

## Additional targeted gates

| Gate | Observed result |
| --- | --- |
| Native Go scope/codec regression with race detection | Six reported passes, zero failures/skips. Historical A → B → A localStorage and IndexedDB survive frame removal and reimport into their native partitions. Rich graphs, key generators, lone surrogates, legacy import and refusal of opaque nonportable values are covered. |
| Native Go staged-return/profile regression with race detection | Nineteen reported passes, including the subprocess helper, zero failures/skips. Version negotiation, full-state drift checks, sealed disposal retries and actual retained-Node ordinary-profile resume passed. |
| Unnegotiated Go partition boundary with race detection | Three reported passes, zero failures/skips. Valid v2 partitioned localStorage is rejected by legacy transfer without weakening v2 validation. |
| Cookie bridge native consumers | Real CHIPS, host-only/Domain coexistence, nested ancestry, HttpOnly, immediate setter-to-fetch ordering and held GET/cookie-persistence barriers passed. |
| Fractional cookie expiry | The pinned upstream jar and converter preserve fractional expiry; the pure cookie suite passed 11 tests. Generated runtime reproduction passed. |
| Adapter recovery and cookie suite | 51 reported passes, zero failures/skips/cancellations. Lost-commit receipt expiry and authentication failures retain the exact staged copy; unconfirmed cancellation cannot trigger destructive restaging. |
| Legacy Node conversion boundary | Seven pure tests passed. V2 databases/partitions are rejected before old-engine launch; ordinary data projects losslessly to v1. Return export requests IndexedDB so unsupported newly created databases are detected before close. |
| Public gateway storage routes | Two tests passed. Required modules and acknowledgement/cancellation reach the correct origin/front, preserve authorization, and do not replay on another worker after affinity loss. |

The combined recovery receipt is
`transparent-recovery-green-v3-20261209.json`, SHA-256
`d8cdbdaff9854fd47e410f3d7f190b67c985c1310b860dc231b7838dfceb2a8e`.
Its 51 tests completed in 5.459 seconds with unchanged captured sources.

## Review hardening before the next immutable build

The first committed full-storage artifact, `43072f1`, was **rejected** by its
aggregate gate: 250 reported passes, two failures and no skipped tests.
`TestStorageHandoffAndIdleSafetyLive` and
`TestStorageScopesSurviveFrameRemovalLive` exposed a native storage-key readiness
race. The stage package, vet and generated-cookie check passed, but that did not
make the release acceptable. Its release directory and failed logs are preserved;
it was not installed in preview or production.

The completed [CodeRabbit review](https://github.com/megamen32/dombrowser/pull/27#pullrequestreview-6261703585)
and an independent pass led to the following focused corrections:

- Native scope capture retries when the default execution context becomes ready,
  including a repeated frame observation during an in-flight probe. Actual
  application-owned frame removal is covered. The original two regressions and
  that additional case passed normally and with the race detector.
- The adapter validates the current client after reading a complete/cancel body.
  Returning owners get distinct staging scopes. A completed return never replays
  old bootstrap data over the current local scope. HTTP coverage passed 11 tests,
  including late bodies and explicit proof before retiring a stale scope.
- The original viewer completed four real-browser scenarios in 49.668 seconds:
  drift/restage with retirement-metadata quota errors; strict destination quota;
  delayed restoration by an old owner after a new owner wrote data; and a lost
  successful acknowledgement followed by takeover of the same active scope.
  Blocked cleanup survived capability rotation and completed on a later client
  start. All cycles ended with zero sessions, pending contexts and Go Chromium
  descendants. No dialogs or browser errors were observed.
- Cookie persistence errors remain observable, and acknowledgement requires
  readback from the committed native controller database. Cookie interpretation
  uses the pinned jar parser for empty Domain and effective Path. Ordinary Secure
  cookies are withheld from HTTP, rejected when set from HTTP, and protected
  against insecure overwrite/deletion/shadowing. Seven native cases were checked
  through both response and document-cookie channels; the corrected pinned
  runtime passed 16 pure tests and generated-bundle verification.
- Shared buffer validation is cached per graph; localStorage enumeration uses a
  single native key scan; File date key paths match native IndexedDB. Cleanup
  attempts independent databases despite a blocked deletion, and restoration
  cannot write after failed cleanup. Four meaningful regressions passed.
- The actual original-viewer return consumer now survives a first commit 503,
  verifies native storage, and accepts only its matching successful response.
  Its focused native regression passed with one preparation and two commits.
  Failure diagnostics retain only numeric HTTP status.
- Obsolete consent/discard assertions were replaced by six checks of the
  transparent interface contract. Live-test installation instructions include
  adapter development dependencies.

The proposed forged partition-context attack was not reproduced at the tested
website boundary: the pinned proxy parser rejected the pre-encoded foreign proxy
URL, and the website URL rewriter re-encoded ordinary site URLs. This is bounded
regression evidence, not a general proof of browser isolation.

These are targeted working-source receipts. The four-case frontend run used the
historical `43072f1` binary with new captured JavaScript; it does not certify the
corrected Go runtime or a final immutable artifact.

| Receipt under the stage directory | SHA-256 |
| --- | --- |
| `final-43072f1-storage-v2-r8-gates-20261209.json` (rejected) | `02d74a4915419d0f98de3fb66f6d092b47c19d60510aa0999304152921ea56a0` |
| `storage-capture-readiness-green-20261209.json` | `d3e8a1646bd43c6fa5e53b910379aed9b9bb79bbeb07e05a4989cfaff7a07e85` |
| `review-retirement-proof-green-20261209.json` | `bd0d6520693eeee51b8539284908b022bdbdcd77cffbd2ac6ce07ce4b60e317e` |
| `transparent-handoff-current-v2-owner-green-20261209.json` | `48189643a8d8465e2894eb0fe2b20fca3e6b1388888618edc9c6fe3524a2fa2c` |
| `cookie-r10-secure-source-20261209.json` | `68914ab924238beced2882ad650214c6388fc12041fc4de9175444ae86707352` |
| `storage-bridge-review-green-20261209.json` | `7625814629997f2a7c82b961a44496347cc2ce07043de1e467a2a10b4fcef505` |
| `storage-consumer-retry-green-20261209.json` | `07eac83647eb97a56f18dc3ef89a195638b41bdec396dbe44946c6721afa4e12` |

## Final release boundaries

Build the binary and assets from the committed tree, then run the full Go/vet,
original Node/adapter/gateway consumers, final UI and bounded active-load gates
against that exact artifact. A fresh actual-site Pikabu check and production
verification remain separate from this deterministic fixture record.

A rich v2 profile needs a compatible reader; rollback must preserve newer
profile writes. K3s, a third physical host and external native MCP App rendering
remain separate optional deployment/consumer tasks.

## Continuation integration, 2026-12-10

The existing working changes were adopted from the interrupted session on
`fix/go-release-followup-20261209`, based on
`43072f18a3afda5a380e480265a32be410785f3b`. Before further changes, all 62 dirty
or untracked source paths were archived at
`/home/roomhacker/dombrowser-go-stage/continuation-source-before-20261210T010913Z.tar.gz`.
The original failed receipts remain unchanged. Production was still running
`2bbfb09` when this continuation began.

The two unknown earlier frontend tasks have completed receipts with failure
results. The unacknowledged navigation-lock and native worker retry-v4 launches
left no script/result or active unit. Their outcomes were reconciled before
any replacement run.

| Focused working-source check | Result and scope |
| --- | --- |
| Exact forward owner receipt | Existing semantic RED returned no owner. `forward-owner-and-seal-green-20261210.json` confirms the issued owner on prepare, complete, abort and later hello. A fresh completed-viewer redirect does not confer authority to retire another source. |
| Final source seal | The same receipt records six passing behavior regressions for reverted writes, delayed/lost acknowledgement, and foreign ownership. Real-browser fault and final-artifact evidence remain separate. |
| Competing local runtime | `navigation-runtime-lock-red-v3-20261210.json` reproduces a real second Chrome tab taking ownership. The preceding two attempt files record a wrong Node executable and a Playwright context-fixture error; neither is product RED evidence. `navigation-runtime-lock-green-20261210.json` then passed real duplicate-capability and storage-alias refusal, unavailable-lock refusal before hello, original heap/data preservation, worker revival and same-tab reload. Final release gates remain separate. |
| Persistent independent activity | `local-activity-persistence-sw-green-20261210.json` and `local-activity-persistence-native-20261210.json` cover persistent unsafe-activity markers, exact versioned infrastructure worker identity, and preservation across owner-document reload. These are targeted current-source checks, not a release attestation. |

### Continuation resource budget

Fresh inspection on 2026-12-10 found approximately 34 GiB available host RAM and
fully used swap. Run one heavy DOMBrowser gate at a time. Focused Chrome jobs use
a dedicated cgroup with MemoryHigh/MemoryMax 3 GiB, MemorySwapMax 0, TasksMax
1024, CPUQuota 200%, IOWeight 10 and control-group cleanup. Full Go/JavaScript
and load gates use 6 GiB and 2048 tasks, with GOMAXPROCS 2 for test execution.
Use the reviewed v3 builder's bounded build parallelism. A finite emergency wall
limit covers ten times the expected run; private test directories do not touch
production profiles. Root may compile against its existing warm cache in the
focused runner; Chrome executes as roomhacker with its sandbox enabled.
Final artifact gates use their own exact commit, binary, asset and source
manifests. RAM-profile focused evidence is not a production or load benchmark.

The prepared v3 release scripts are preserved byte for byte. The continuation
still requires coherent immutable-artifact gates, real Pikabu and IANA
round-trips, guarded preview/production installation, and live consumer
verification. A safe refusal remains a preservation result, never a successful
mode switch.

### Continued native state and lifecycle evidence

This section records later working-source checks. It does not promote any
historical-asset run to an immutable release result.

The wire protocol now carries tab-scoped sessionStorage in a separately
negotiated version-one envelope. Persistent profiles still contain only their
persistent storage state. Native destination readback occurs in the actual
destination tab before the first application script, and the Local consumer
reads back through the same physical tab before acknowledging. A native Chrome
boundary was reproduced: unpaired-surrogate sessionStorage keys do not survive
a document/cache turnover exactly. Native import therefore rejects those keys
before allocating a replacement context; export and the original source keep
their raw UTF-16 data. Valid surrogate-pair keys and unpaired-surrogate values
are supported. A refusal of unsupported keys is a preservation result, not a
successful transfer.

Preparation now retains a native source freeze before capture. Accepted
hidden/freeze-handler writes and IndexedDB transactions enter the prepared
snapshot. Cancellation and expiration resume the same source page and heap;
a failed native resume retains its handle for retry. Commit checks page state
before its final persistent-storage/sessionStorage reread and only then seals
the startup fence. The seal itself does not run application JavaScript.

| Working-source receipt under the stage directory | Outcome | SHA-256 |
| --- | --- | --- |
| `worker-fetch-identity-green-v3-20261210.json` | Native independent-worker request identity and held startup requests passed. | `ccee6933dfbe75a1c5b52c54e2d5912f87be3edaac6a60fb30cfceb27700289c` |
| `worker-fetch-lifetime-native-green-v4-20261210.json` | Native held requests survived startup bookkeeping retirement. | `23802187bfbe81c94bbdc1999aba1512e6e6b20dae2cf1a141dcce7ab79a6bd5` |
| `native-storage-integration-v5-20261210.json` | Six engine sessionStorage cases, one stage sessionStorage case, two lifecycle cases, retained visibility and three quiescence cases passed with race detection. The combined receipt remains REVIEW_REQUIRED because its debugger-registration case failed. | `e675d4636f742d1b0a73de46dd7cb5eda71aa055cc7e9ff2ce000a66001365a7` |
| `storage-pure-current-v1-20261210.json` | Generated-cookie check and the complete current pure storage suite passed: 109 tests, no failures, cancellations or skips. | `65ad4ca46f8a4df0ca2912e192faa921891348868eb4542bef890b1d07021540` |
| `lifecycle-debugger-focused-v7-20261210.json` | Unsafe-registration regression passed. Real HTML and timer debugger statements completed across navigation and reload, but native renderer trace completeness failed; the complete test and receipt remain failed. | `4fa587d9ce8560de3258b2ffa680697d03fb2695aba84cdcc5514f7098c371f4` |
| `local-headed-visibility-v6-20261210.json` | Private headed Chrome, native listener/provenance positive controls, real Pikabu and IANA state inspection. This is a diagnostic, not round-trip acceptance. | `c4ad770a2f8f5622829807776da9396bd12a11f8d2ad36f671b8a134ab92807d` |

The Go native checks above used explicitly pinned historical generated assets.
Their source, binary and asset manifests are retained in their individual
receipts. New release results must be generated separately from a clean,
committed tree with the prepared v3 scripts.

### Actual-site retirement boundary

The V6 native Chrome diagnostic loaded Pikabu and IANA. IANA passed the
current-state guard. Pikabu had active application-owned beforeunload,
pagehide, unload and visibilitychange handlers. Its original guest callbacks
were distinguished from Scramjet proxies and DOMBrowser wrappers using native
function provenance with passing positive controls. The sanitized provenance
does not establish exact third-party library names.

The separate throwaway-Pikabu teardown experiment did not remove its frame:
the real scoped fetch/cookie queue did not drain before its deadline. Thus that
run makes no claim about actual late writes by Pikabu. The original inspected
Pikabu source remained attached.

A native synthetic control separately proves the relevant ordering: removing
the Local iframe can itself run trusted terminal callbacks and accept storage
writes after the final synchronous seal. Checking those writes after removal
cannot recreate the identical original browsing context on failure. Arbitrary
terminal callbacks therefore remain unsupported by this two-phase Local
retirement path. A script-location whitelist, suppressed callbacks, a synthetic
lifecycle event or discarding data does not satisfy the transfer contract.

Mandatory successful Pikabu Local-to-DOM-to-Local and
Local-to-Screen-to-Local acceptance remains outstanding. IANA state inspection
alone is also not its required round trip. Neither source preservation nor a
successful focused regression authorizes reporting the final release as
accepted.

### Owned recorder integration and final focused reconciliation

The native return path now controls each engine recorder through an immutable
per-Document function authenticated by its native execution context and script
provenance. It stops owned recorders while the source is retained, then checks
all current Window and Document terminal handlers without an rrweb source-line
exception. An in-process descendant with a replaced Document may have no local
recorder; its owning ancestor is paused separately and the descendant still
undergoes the strict current-document checks. Missing target-root controllers
remain a refusal.

A background recorder ensure operation holds the same session lock and checks
the active storage lease before evaluating page JavaScript. Popup rebinding
allows its intentional mirror-token change while retaining the exact native
document/context/target identity. A failed pause or resume retains the original
source and, when rollback is incomplete, its exact retryable lease. The stage
does not issue a return ticket while that rollback remains pending.

| Working-source receipt under the stage directory | Outcome | SHA-256 |
| --- | --- | --- |
| `native-storage-integration-v8-20261210.json` | Session-storage, debugger navigation with an actual renderer PID change, lost-resume acknowledgement, visibility and quiescence checks passed. Missing descendant-controller and popup-rebind failures, plus a stage fixture bundle-path error, kept this aggregate REVIEW_REQUIRED. | `2554e0a9dbc8e84eee1873a7845fb4d74ee6ec10956ed13a81b4b39528ee83f7` |
| `recorder-controller-inventory-v1-20261210.json` | Native current/old Document inventory established the missing in-process descendant-controller case. Diagnostic only; all_green is false. | `0ac9804d86f863851ecd9adcd060eeb6bd19c25cc066fc46d6e7925c8e065c60` |
| `native-storage-integration-v9-20261210.json` | Twelve of thirteen top-level native regressions passed, including strict lifecycle checks, guest recorder ownership, background ensure fencing, lost resume ACK, retained stage rollback, popup and frame integration. The one-shot cleanup test failed, so the aggregate remains REVIEW_REQUIRED. | `502e61b7518fed9b9ae87e823c1eb725c48f78ac5f0458faf4fdbb5cf9105e25` |
| `native-recorder-partial-v10-20261210.json` | The diagnostic confirmed that the injected resize cleanup exception occurred inside the owned pause. The pinned rrweb implementation catches that observer-cleanup exception and continues; the test's expectation of an escaping error was incorrect. This failed receipt is retained unchanged. | `68b3db8e28cfb73acdad04c2f014e0f4429be7cd1fa7c9deb4a43029ff10248d` |
| `native-recorder-partial-v11-20261210.json` | The corrected test injected one uncaught message-handler cleanup error in the same owned-pause phase. Native rollback preserved the exact Document, DOM node and heap, restarted the timer queue and delivered a fresh DOM mutation through Mirror. One test passed with race detection, no skips and no remaining owned children. | `1ae61d32ed3b3a38cd4e560bb1ec1e760573bc4641fae997ab3b6da8500f17ec` |

The V10/V11 correction changed the fault-injection test only. It did not weaken
the required recorder-error or same-source assertions and did not change the
runtime to manufacture an error. These focused runs still used explicitly
pinned historical generated assets. Their source/binary manifests and original
failed results remain separate from the new commit's required v3 release
build, complete gates and actual-site acceptance.


## Resumed integration on 2026-12-10 after the final handoff

The owner resumed completion from the existing branch and checkout. The starting HEAD is `0ca99a41a4a78ab618c05751bb88cb85e582edd3`; PR 27 is still open. Production remains the independently observed `2bbfb09-go` release. The preserved source snapshot is `resume-preserved-source-v1-20261210.json` in the stage directory. Earlier failed receipts and immutable releases are retained.

The authoritative Codex inventory returned no loaded sessions in this checkout, and the process inventory found no active checkout/test process. Broader Herder search has partial coverage; unavailable sources were not treated as proof of inactivity. This continuation adopts the existing WIP under the owner's explicit handoff. Internal scoped work owns gateway routing and worker incarnation, DAV1 fixture consumers and operation identities, and read-only Pikabu contract analysis; the primary session owns native gates and release integration.

Current work completes durable bounded open-operation worker affinity, sessionless recovery routing, public activation/recovery/renewal forwarding, and actual deferred activation by all release consumers. All new acceptance must use a new committed immutable artifact. Full Go/vet/generated-code, JavaScript, pool, actual browser/fault and mandatory real-site gates precede load, preview, merge and guarded production installation.

The real Pikabu lifecycle boundary remains unresolved under the requirement to preserve the identical live Local realm after every failure. A source may write supported state during native retirement, which destroys that realm. A separate owner decision is pending on whether post-commit recovery may preserve supported data through a durable terminal-tail journal without the original live realm guarantee. Until such behavior is implemented and accepted, no safe refusal counts as a successful Pikabu cycle and production is not authorized by these focused improvements alone.


### Completed deferred-activation integration in this continuation

The deferred-activation release consumers now use a stable timestamped operation ID, explicit tab-storage negotiation, inert native verification and activation only after their declared source retirement. These fixture sources are synthetic owned JSON; they do not prove physical Local-iframe retirement. The real-site consumers still exercise the actual UI.

The gateway now forwards the activation, open recovery and return-renewal routes, persists bounded exact worker-process affinity before dispatch, and rejects missing session bindings. Native worker incarnation and fixed issuance-time deadlines prevent a replacement process or a late retry from fabricating successful cancellation. Initial journal creation is explicit, ordinary restart only reopens it, and deployment examples provide private persistent storage and a single kernel-locked writer.

Focused evidence: the consumer protocol passed ten tests; timestamped frontend and real adapter-process-restart modules passed sixty-six; integrated pure consumer/report tests passed fifteen; the complete pure pool suite passed twenty-six including an actual journal-owner process kill/restart; native pool/identity/deadline tests passed five top-level cases and three expiry subcases. These results belong to working source manifests and are not immutable-release or site acceptance. The old RED receipts and two separately diagnosed harness setup failures remain preserved.

| Stage receipt | SHA-256 |
| --- | --- |
| `dav1-consumer-protocol-green-v2-20261210.json` | `66b9ebcb4528926807fbfb7162f888b13a1eaebf59e3a4f0703dfc3f377d0cc2` |
| `dav1-timestamped-client-green-v1-20261210.json` | `62b22e81044893626f045f70be5aa0ba89fdbddad6398fdf1787584c4e43438a` |
| `dav1-consumer-integrated-pure-v1-20261210.json` | `2cd91c89cc4cda33dc422d306c6a8cd90620ec460c1543bb82f546fd457a78a6` |
| `gateway-dav1-all-pure-v2-20261210.json` | `4686d9272845092349257377d00164b21b3717c61da9fb7357ace72acaaaef29` |
| `gateway-dav1-complete-v1-20261210.json` | `c2cb3696e2388b235a66e622a359d3be9538f6524188dda388bdab4fb01e0993` |
| `pool-native-all-green-v4-20261210.json` | `06c00daf0bd11e5494c17227f917efe45223f585ddef3d5ad5f6147513ecb2b1` |

All Go sources passed formatting inspection and `git diff --check` was clean before integration. No production service, preview pointer or main branch was changed. The required Pikabu cycles still cannot be claimed under the existing live-realm rollback contract. Fresh immutable gates remain the next step.
