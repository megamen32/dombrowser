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

## Final release boundaries

Build the binary and assets from the committed tree, then run the full Go/vet,
original Node/adapter/gateway consumers, final UI and bounded active-load gates
against that exact artifact. A fresh actual-site Pikabu check and production
verification remain separate from this deterministic fixture record.

A rich v2 profile needs a compatible reader; rollback must preserve newer
profile writes. K3s, a third physical host and external native MCP App rendering
remain separate optional deployment/consumer tasks.
