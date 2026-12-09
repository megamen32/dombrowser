# Transparent storage transfer

The original Local (Scramjet), DOM and Screen modes share a version-two storage
contract. A mode switch does not ask permission to omit data. The protocol has no
partial-transfer option.

## State carried by the transfer

| State | Preserved identity and content |
| --- | --- |
| Cookies | Entire jar, including domains not currently displayed; name, value, path, expiry, Secure, HttpOnly and SameSite; distinct host-only/domain cookies; CHIPS top-level site and ancestor bit |
| localStorage | Every observed origin and storage partition; exact UTF-16 names and values |
| IndexedDB | Database names and versions, stores and key paths, indexes and options, record keys and structured-clone graphs, auto-increment next key or exhaustion |
| IndexedDB values | Objects/arrays and cycles; Map/Set; Date; Blob/File; ArrayBuffer, typed arrays and DataView; supported errors, boxed values and BigInt |
| Storage partitions | Native Chromium origin, schemeful top-level site and cross-site ancestor identity, including A → B → A frames and scopes retained after a frame navigates away |
| Client environment | Existing validated user agent, language list, time zone and viewer preferences |

A Scramjet session receives a fresh UUID namespace. Physical database/storage
names include that namespace and the full origin/partition descriptor. Website
code sees its logical database names and cannot enumerate other sessions through
the patched IndexedDB API. Existing unscoped legacy storage is not adopted into
an unrelated capability.

The Go exporter records Chromium's native StorageKey. It reconstructs a trusted,
intercepted blank frame tree to read or restore that exact partition, bypasses
service workers, and checks the resulting native key before any storage work.
These helper documents do not request the origin's application or run its code.

## Commit order

1. **Local → Go:** stop new transport work; capture the full cookie/network
   barrier before detaching frames; await all responses and cookie persistence;
   collect the complete scoped storage; send the negotiated version and scope.
2. **Go → Local prepare:** capture and validate the full snapshot. Keep the
   server context and its original page available.
3. **Local restore:** populate a fresh namespace, restore the complete cookie
   jar, and collect both back for comparison. No destination website frame is
   opened before verification.
4. **Acknowledge:** send the exact prepared revision. Go rechecks the full
   snapshot and page activity, checkpoints compatible profile state, then
   disposes the context. Disposal retries preserve the same snapshot and ticket.
5. **Resume:** after successful acknowledgement, open the destination page.
   A failed restoration cancels preparation and returns to the original Go page.

The same order applies to automatic idle return. An inactive local browser may
leave a prepared Go context allocated until it can perform restoration. This is
intentional: server resources are released only after the other executor has
the data.

A stale revision cannot close a different snapshot. A lost acknowledgement can
retry the same revision. A detected source change permits restaging only after
the adapter confirms cancellation and a live Go source. The client reloads into
a fresh namespace while retaining the previous local snapshot in a bounded,
capability-scoped recovery ledger. The old website storage and cookie database
are retired only after the replacement readback and matching acknowledgement.
A successful Local → Go import retires its old local website storage and empties
its controller cookie jar only after positive server ownership confirmation.

A missing or expired receipt, an authentication error, or another ambiguous
response never authorizes clearing the restored snapshot. The exact pending
revision and data remain available; the adapter does not invent a successful
commit merely because a source session is no longer found. Receipts and staged
snapshots are bounded in-memory recovery state, not a cross-process durable
transaction log.

## Compatibility and failure behavior

Both browser code and worker assets are released together. The original npm
Scramjet/controller assets are SHA-256 pinned, the generated cookie runtime is
reproducible, and the client waits for the matching service-worker asset version
before creating a frame. Unversioned handoff payloads cannot silently bypass
IndexedDB transfer.

Legacy profile reading remains available through the pinned Playwright decoder.
A profile with version-two graphs or storage partitions requires a version-two
reader. An ordinary profile can keep version one only when it contains no
IndexedDB databases, native origin partitions, or partitioned-cookie metadata,
and conversion is lossless. A rollback must preserve newer user writes and use
compatible profile state.

Complete version-two transfer uses Go. The retained Node fallback accepts only
a lossless ordinary cookie/localStorage projection. It must reject version-two
databases, generator state and partition descriptors before launching a server
browser. Its return export includes IndexedDB so a newly created legacy database
is detected and rejected before the existing Node context is closed. Retained
Node release directories are not modified by this compatibility boundary.

Malformed graphs, opaque or unknown native keys, quota errors, or a structured
clone type the codec cannot reconstruct abort the transfer without closing the
source session. They never authorize data omission. This contract does not
serialize arbitrary page JavaScript heap, sessionStorage, CacheStorage, active
requests or unsaved DOM-only state. Navigation reloads the page, and the
handoff mechanism does not replay a site mutation.

## Verification

Run the deterministic adapter tests with:

```sh
npm run test:storage --prefix adapters/scramjet
```

With a built Go worker, canonical assets and sandboxed Chromium, run the actual
Scramjet/Go consumers:

```sh
DOM_GO_TEST_BINARY=/path/to/dombrowser-go \
DOM_GO_TEST_ASSETS=/path/to/canonical-assets \
  npm run test:storage-live --prefix adapters/scramjet
```

The live consumers cover native cookie identity and CHIPS, iframe partition
isolation, IndexedDB graph/schema/generator restoration, invalid-import
preservation, delayed GET cookie persistence, ordinary mode-menu transitions,
and destination failure before acknowledgement. Native Go regressions cover
historical partition capture and restoration. Release acceptance must reference
the exact source, binary and asset hashes; earlier partial-transfer or
first-party-only evidence is not complete version-two acceptance.
