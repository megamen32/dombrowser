# Transparent storage transfer

The original Local (Scramjet), DOM and Screen modes share a version-two storage
contract. A mode switch does not ask permission to omit data. The protocol has no
partial-transfer option.

## State carried by the transfer

| State | Preserved identity and content |
| --- | --- |
| Cookies | Entire jar, including domains not currently displayed; name, value, path, expiry, Secure, HttpOnly and SameSite; distinct host-only/domain cookies; CHIPS top-level site and ancestor bit |
| localStorage | Every observed origin and storage partition; exact UTF-16 names and values |
| sessionStorage (separately negotiated v1) | One native top-level tab namespace, including historical origin/partition scopes; exact UTF-16 wire values and supported destination keys, restored before the destination site's first script |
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

Tab storage uses the separate `sessionStorageTransferVersion: 1` negotiation and
`sessionStorage: {version: 1, origins: [...]}` envelope. It is not part of
`StorageState`, a persistent profile, or the legacy Node projection. The
controller requires an explicit matching version on open and return; a missing
or changed envelope cannot become an empty successful transfer. A new Go target
is seeded and read back in its own native tab namespace before it becomes the
application tab. Source export retains raw native DOMStorage events from before
site execution and checks current scopes against native readback, so a detached
historical frame is not replaced by an unrelated helper tab. Uncertain event
coverage, unsupported scopes and budget failures preserve the source.

The portable envelope retains exact UTF-16 keys and values. Native Go imports
add a narrower destination constraint: keys containing an unpaired surrogate
are rejected before allocating a browser context. Chromium's session-storage
backend can replace those key code units during document/cache turnover, so an
immediate helper readback is insufficient proof. The import never normalizes or
merges such keys. Valid surrogate-pair keys and unpaired-surrogate values remain
supported. Native export and Local restoration retain the original raw envelope;
an unsupported native import keeps the original source and is a refused switch.

Local restoration and independent acceptance readback use the same physical
Chrome tab: a different tab has a different sessionStorage namespace. Reloading
the owner document preserves that namespace; closing the physical tab does not.

## Commit order

1. **Local → Go:** check detectable unsupported runtime state, stop new transport
   work and wait for every outstanding response, including GET responses that
   can write cookies. Keep the original website iframe attached. Read back the
   persisted cookie jar and collect the complete scoped storage. The adapter
   imports a staged Go copy bound to an exact revision, client instance and
   source storage scope. The original client captures and compares its state
   again before acknowledging that revision. Only the successful, matching
   completion receipt permits detaching the original iframe and retiring its
   namespace. A failed transfer aborts only the staged Go copy and resumes the
   same original iframe, including its existing DOM and JavaScript realm.
2. **Go → Local prepare:** acquire the native startup fence, freeze the original
   page and wait for its actual hidden/freeze handlers. Stop the engine's own
   authenticated DOM recorders, then validate every current document and capture
   the complete supported snapshot, including accepted cleanup writes and
   IndexedDB transactions. Retain this exact lifecycle lease while Local restores
   the destination. Cancellation, expiry or a failed capture resumes the same
   page, recorders and prior visibility. An uncertain native resume retains its
   exact handles for retry, including failures before a snapshot or ticket exists.
3. **Local restore:** populate a fresh namespace, restore the complete cookie
   jar, and collect both back for comparison. Cookie readback comes from the
   committed native controller database, not the in-memory jar. No destination
   website frame is opened before verification.
4. **Acknowledge:** send the exact prepared revision and issued storage scope.
   The adapter checks the current client again after reading the request body.
   Go validates page/lifecycle state before its final native storage reread
   under the retained lease. It compares persistent and tab storage, checks
   activity and compatible profile state, then seals native admission and
   disposes the context. No guest-code inspection runs after the final snapshot.
   Disposal retries preserve the same snapshot, lifecycle lease and ticket.
5. **Resume:** after successful acknowledgement, open the destination page.
   A failed restoration cancels preparation and returns to the original Go page.

Recorder control is captured before application code in an immutable property
of its actual Document. Transfer operations authenticate the native function
provenance and retain that controller instance; they do not invoke the mutable
compatibility stop global. Every current Window and Document must pass the
native terminal-listener and opaque-listener checks after owned recorder
cleanup. There is no rrweb script-location exemption: another recording
instance or a guest cleanup callback remains unsupported.

An in-process descendant can replace its initial Document without acquiring
a local recorder controller. Only genuine absence in such a descendant can be
left without a pause operation; the ancestor's recorder and all native listener
checks still apply. Missing native target-root controllers, malformed
descriptors and untrusted functions remain errors. Background recorder repair
cannot evaluate even its compatibility marker while a storage lease is held.
Popup rebinding may change its mirror token but must retain the actual native
document, target generation and execution context.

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

Each live Local owner holds native exclusive Web Locks for its capability and
then its issued storage scope. Both locks are acquired before restoring or
opening website frames and are retained for the document lifetime. An occupied
lock or unavailable Web Locks API cannot authorize a second source runtime.
The final Local receipt identifies the exact `handoffOwner`, revision and scope.
A synchronous final acknowledgement and immediate source check prevent a queued
website task from running between the accepted snapshot and source retirement.
An ambiguous response resolved only after yielding keeps the source attached.

Each new returning client gets a different restoration scope. A client opening
an already completed return reuses its active scope without replaying the old
bootstrap over newer website writes. A stale client's ownership error can retire
its staging scope only when the server explicitly proves that exact issued
scope was superseded by a different, acknowledged destination. An ordinary
ownership conflict cannot provide this proof: the lost acknowledgement might
already have activated that same scope.

Confirmed cleanup failures retain per-scope native retirement flags and a bounded
recovery ledger. Cleanup attempts independent databases even if one is blocked,
and later client starts retry old confirmed scopes. A metadata quota error after
positive ownership cannot prevent activation or redirect. Website restoration
and committed cookie readback remain strict before ownership moves.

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
source session. They never authorize omission of supported persistent storage.
Manual transitions also check for detectable unsupported state before source
disposal: unnegotiated sessionStorage, CacheStorage, edited form controls,
editable content and teardown callbacks that can still write after capture.
Go repeats its check under the final quiescence barrier; a refusal restores the
original source's execution and visibility. Independent workers and worker
startup are checked by the Go quiescence protocol. Startup requests are held
only for an observed worker belonging to that exact browser-context lease;
temporary target bookkeeping removal does not release its held Fetch request.

Local activity includes cookie persistence, scoped localStorage/sessionStorage
and IndexedDB work. An independent executor sets a persistent scope marker
before native startup. Reload, restoration and ordinary cleanup cannot erase
that uncertainty; only confirmed retirement can clear the marker. Inherited
blank frames need their own installed storage/lifecycle instrumentation.

This contract migrates supported persistent storage and separately negotiated
tab storage. It does not serialize an entire browser process, arbitrary
JavaScript heap, CacheStorage, full service-worker state, active requests or
arbitrary unsaved DOM-only state. The guards cover inspectable documents, origin/partition storage
and standard edited controls; they cannot prove arbitrary application heap or
closed shadow-tree equivalence. Successful switching reloads the destination
document. A safe refusal that leaves the source in its current mode must not be
reported as a completed round-trip. Cross-process durable transaction recovery
remains outside this release.

The Local → Go preparation endpoint still creates a running Go page. Keeping the
original iframe attached and rechecking its complete supported state closes the
failure/recreation path, but it does not provide a native freeze primitive for
arbitrary local JavaScript execution. No literal all-browser-state or arbitrary
heap atomicity claim is made by this protocol.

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
historical partition capture and restoration, first-script tab storage,
worker startup fencing and source-preserving refusal. Release acceptance must reference
the exact source, binary and asset hashes; earlier partial-transfer or
first-party-only evidence is not complete version-two acceptance.


## Browser startup and navigation feedback

The normal client tab remembers its private launch capability and last loaded
URL in its own sessionStorage, matching the server viewer's reload behavior.
The capability is removed from the visible URL. The public homepage does not
mint anonymous browser capabilities; an invalid or expired session is displayed
explicitly and its navigation controls stay unavailable.

Local, DOM and Screen share the same visible progress bar and navigation
feedback. Transport failures and failed document responses are shown as errors,
rather than being presented as successful page loads. The progress animation
respects the reduced-motion preference.

When the browser resumes a terminated service worker, its in-memory controller
table may initially be empty. Proxy paths are held while the existing pinned
controller reconnect protocol runs. They never fall through to the ordinary
HTTP router. An unowned stale route returns a visible bounded error instead.
