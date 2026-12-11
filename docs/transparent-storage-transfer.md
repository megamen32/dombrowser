# Transparent storage transfer

The original Local (Scramjet), DOM and Screen modes share a version-two storage
contract. A mode switch does not ask permission to omit data. The protocol has no
partial-transfer option.

## State carried by the transfer

| State | Preserved identity and content |
| --- | --- |
| Cookies | Entire jar, including domains not currently displayed; name, value, path, expiry, Secure, HttpOnly and SameSite; distinct host-only/domain cookies; CHIPS top-level site and ancestor bit |
| localStorage | Every observed origin and storage partition; exact UTF-16 names and values |
| sessionStorage (separately negotiated v1) | One native top-level tab namespace with verified event coverage, including supported historical origin/partition scopes; exact UTF-16 wire values and supported destination keys, restored before the destination site's first script |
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
   persisted cookie jar and collect the complete scoped storage. DAV1 prepares
   a native copy on the same future application tab, verifies its persistent
   storage and negotiated SS1 restoration, and leaves it on a controlled blank
   document. Website JavaScript has not started. Completion confirms this
   prepared copy, not activation. The Local owner repeats its synchronous source
   seal, removes its exact source iframe, records retirement, then requests
   explicit native activation. Persistent Local backup remains until activation
   is confirmed. Before native activation dispatch, a confirmed abort may
   dispose the inert copy and resume the still-attached original iframe.
   After dispatch, uncertainty retains the destination and exact ticket for
   recovery; it cannot authorize abort or a second navigation.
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
A Local → Go transfer retires its old local website storage and empties its
controller cookie jar only after positive native activation confirmation.
Prepared ownership alone does not authorize persistent backup cleanup.

Each live Local owner holds native exclusive Web Locks for its capability and
then its issued storage scope. Both locks are acquired before restoring or
opening website frames and are retained for the document lifetime. An occupied
lock or unavailable Web Locks API cannot authorize a second source runtime.
The final Local receipt identifies the exact `handoffOwner`, revision and scope.
A synchronous final acknowledgement and immediate source check prevent a queued
website task from running between the accepted snapshot and source retirement.
An ambiguous preparation response resolved only after yielding keeps the source
attached until it can repeat the final seal or confirm cancellation of the inert
copy. A capability-bound sessionStorage recovery record is admitted before
preparation and records physical retirement before activation. Reload recovery
reacquires the capability and scope locks and proves the exact owner; a generic
new-client hello cannot activate or discard a prepared session.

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
Rollback retains the exact lease and request until native continuation is
acknowledged. A failed command or a lost acknowledgement cannot prematurely
resume the worker or erase the operation; retry uses the same retained request.

Native form inspection includes author closed shadow roots and a private
per-Document edit latch installed before site code. Missing capture tracking,
including after document.open, is an inspection failure. Rewriting a control's
default attribute cannot erase a previously observed native edit.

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

DAV1 keeps the prepared Go application inert until the explicit activation
operation. This removes application execution from the pre-retirement copy
phase; it does not provide a native freeze primitive for arbitrary Local
JavaScript. Local teardown callbacks can still make final writes when a frame
is removed, so their presence remains a refusal boundary. There is no lifecycle
listener whitelist or consent path that omits their state. No literal
all-browser-state or arbitrary heap atomicity claim is made by this protocol.

### Operation recovery and bounded return leases

A deferred open carries a stable operation ID, source instance, storage scope
and capability digest. Native admission binds that identity to the digest of
the exact request bytes. Same-operation retries or status lookup must recover
the same prepared copy; a different payload cannot reuse it. The adapter must
compare the independently computed payload digest before accepting a recovered
receipt. An operation-level abort records an atomic tombstone, including when
the original open has not arrived yet. A missing status alone is not proof that
a delayed open cannot still create a copy. Recovery records are bounded, and
abort confirmation must remain available for the frontend's recovery lifetime.
Native prepared copies and receipts remain process-local. For a Go worker pool,
the gateway additionally persists a private routing journal before dispatch. It
binds each operation to the exact worker process incarnation, request-byte digest
and owner, then binds the published session ID to the same entry. Gateway restart
reopens that journal; it never reallocates an uncertain operation to another
worker. The native API checks the expected incarnation after authentication so a
worker restart between a status probe and dispatch cannot create a false abort
confirmation.

New operation IDs carry their original issuance timestamp. Both gateway and
native worker use that timestamp plus twelve hours as the fixed recovery deadline;
retry, status and abort do not renew it. Expired, malformed or excessively future
timestamps cannot create a native open or abort entry. Legacy UUID operation IDs
remain compatible on direct native backends. A gateway configured for DAV1 requires
DAV1 opens and a live durable session binding; a missing or expired binding is an
error even when a replacement worker uses the same route ID.

The routing journal has bounded capacity, private atomic writes and one kernel
lock owner. Initialization is an explicit provisioning action, not a startup
repair. Missing or corrupt state refuses DAV1 operations. This journal preserves
routing metadata, not page storage, native Chromium state or the application heap;
it does not provide cross-process durable data-transfer recovery.

Return preparation uses an exact-ticket sliding lease with a bounded absolute
lifetime. The adapter renews while destination restoration and readback remain
active, without overlapping renewals. It stops and settles the heartbeat before
commit. A stale or foreign token cannot extend a different lease. Native expiry
or confirmed cancellation resumes the original source; an uncertain cancellation
keeps the destination backup and the exact recovery record.

### Native observer retirement is not a data acknowledgement

An exact native target detach retires its CDP routing slot and client admission
bookkeeping. Historical sessionStorage cursors, retained values, gaps and
uncertainty remain separate. Chrome's detach notification does not by itself
prove that the renderer flushed every queued storage notification, and navigation
of a live session does not establish per-scope cache coverage. A retired routing
entry therefore cannot be treated as evidence that a historical storage tail is
complete. Unresolved coverage remains a refusal, never a successful transfer.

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

## Committed supported-storage transfer (CST1)

CST1 is a separate, explicitly negotiated extension identified by `committedStorageTransferVersion:1`. It introduces the owner-approved commit boundary: before commit, failure retains the original live source; after commit, supported storage is recovered from the journal and the original JavaScript realm is no longer guaranteed. Existing strict DAV1 behavior remains available to callers that do not negotiate CST1.

Each transfer binds one logical operation identity to its owner, source storage scope, native journal identity and commit capability. A forward transfer uses its baseline open-operation ID; a return uses a fresh operation ID bound to the exact native source session. An existing DAV1 open remains byte-immutable. The final authoritative snapshot uses a separate linked operation ID and an exact payload digest. A committed baseline is permanently fenced from activation.

| Phase | Durable evidence and permitted progress |
| --- | --- |
| Preparation | Persist the baseline and binding; prepare and verify an inert destination. The source remains live. |
| Commit pending | A commit response may be lost. Recover the exact operation status before deciding whether retirement is authorized. |
| Committed | The native journal and parent journal acknowledge the same commit. The source can undergo genuine native retirement once. |
| Final snapshot pending | Retain baseline, captured data and exact operation lineage. An unresolved terminal outcome keeps the destination inert. |
| Finalized | Persist the authoritative supported snapshot, dispose of the obsolete inert baseline safely, and verify the linked final copy. |
| Activated | Recheck the exact final native copy is currently alive. Explicit acknowledgment permits transfer cleanup. A cached earlier alive receipt is insufficient. |

The browser's real lifecycle handlers run during retirement. CST1 does not whitelist particular sites, synthesize lifecycle events or suppress handlers. Capture reads actual committed localStorage, sessionStorage, IndexedDB and supported cookie state; it does not replay raw database requests or effectful network intentions.

For Local sources, the surviving parent owns the journal, native storage readback and admitted terminal transport completion. Guest IndexedDB complete/abort callbacks may disappear with the guest realm, so the parent uses native database queue barriers and committed records. Opening an absent database for verification must abort its provisional creation. Unknown scopes, inventory changes or unsupported values remain explicit pending/refusal conditions.

For native Go sources, the exact BrowserContext and top-level tab remain available through retirement. Historical sessionStorage is read through scriptless materialization in that same tab, including represented partition scopes. Creating another helper tab does not prove that the original tab's namespace was preserved. Late response cookies require native response completion accounting that survives renderer retirement; a quiet delay or an empty renderer counter does not establish completion.

Native retirement combines acknowledgments from each current renderer session with an independently collected finite browser trace. Successful final capture requires exact source and carrier markers, affirmative native final-flush statistics, no reported trace loss, and conservation of every traced request against the browser-side transport ledger, including duplicate requests. A trace timeout, missing producer evidence or unknown response outcome leaves the committed transfer pending. The capture duration provides a native flush boundary; elapsed quiet time is never used as completion evidence.

Earlier application realms that disappeared before this proof began are not covered by an acknowledgment from the current page. Such history, including a replaced application iframe, is refused before commit while the original source can resume. A missing historical proof and a failure after committed retirement are distinct states. Local terminal URL/style/resource producers without a proven parent-owned admission similarly retain pending state; the implementation does not hide their effects or equate an empty service-worker queue with completion.

Return to Local follows the same ordering. Persist the final native snapshot, restore and read back that exact snapshot in the staged Local destination, acknowledge its exact final operation ID, generation and digest, then dispose of the retained source context and permit Local activation. The journal binds `destination_scope` durably before source disposal; a retry cannot switch to another destination. The final live acknowledgment must identify that same scope and the actual destination document. Neither an unverified Local stage nor a stale baseline authorizes source disposal.

The public forward adapter adds `/commit-handoff`, `/finalize-handoff`, `/transfer-status`, `/abort-transfer` and `/ack-transfer`. Public activation retains `/activate-handoff` and checks CST1 lineage when negotiated. A committed return starts through `/view-api/return-client`, then the Local document obtains its baseline through `/hello`, commits retirement through `/retire-return`, reads the immutable final snapshot through `/final-return`, and submits verified Local readback through `/ack-final-return`. `/ack-transfer` acknowledges the actual live Local destination after native source disposal. Corresponding private native operations are authenticated and owner-bound. Retries preserve the same operation, snapshot and final generation; they do not choose a new worker or silently restage after unknown activation.

The journal protects snapshots whose durable writes were acknowledged. If the browser or host dies before an authoritative final snapshot is acknowledged, terminal completion can remain unknown. Recovery retains the baseline and any saved final data and reports that uncertainty. The same applies if physical source disposal succeeds but the process dies before its durable closed receipt: absence of the old source is not proof of completed disposal. A durable closed receipt can be recovered after restart; an uncertain outcome remains pending with its saved bytes available to the authenticated owner. Recovery must not claim that an uncaptured final write was saved. The protocol is a storage-transfer contract, not arbitrary heap migration or replay of every asynchronous save requested by an application.

See [native journal provisioning](go-deployment.md#provision-the-native-cst1-data-journal) for private storage and restart requirements. CST1 release acceptance still requires genuine Pikabu and IANA mode cycles, fault recovery and exact-artifact load checks; pure protocol tests alone do not satisfy those gates.
