# 0003 — Manual switches may disconnect the source

2026-12-17 · **Status:** Accepted

**Touches:** `go-engine/storage_quiescence.go`, `go-engine/committed_retirement.go`, `go-engine/cmd/stage/client_committed_return.go`, `adapters/scramjet/viewer.js`, `adapters/scramjet/committed-network.mjs`, `engine/page-state.ts`

A site can keep a stream or analytics request open forever. Waiting for all
requests to finish made switching to Local depend on a quiet moment. Replaying
a request after disconnect can submit a write twice.

Treat a manual Local ↔ server transition like changing networks. Checkpoint
before interrupting traffic, interrupt only the selected browser context, and
let the site reconnect. Never infer that a disconnected write failed. Do not
retry it. On cancellation before commit resume the original document. After
commit retire it once, reread supported storage after terminal handlers, and
retain the transfer journal until destination readback. A network cutoff is
not evidence of a successful storage write. Idle transfers keep their stricter
admission checks. DOM ↔ Screen stays in one running page.

This trades live connections for progress; it does not migrate a running JS
heap. Keep non-transferable edits with their source. The UI state codec binds
drafts to the exact URL and unique field, and does not fire submission events.
Run `npm run build:page-state --prefix engine` after editing it.

Check with a held POST and another profile online: cancellation restores the
original tab, the server sees one POST, and the other profile still works.
Switch Google Trends to Local and back from the original application, checking
the destination document and search URL after each click. See also the
[delivery contract](../dombrowser-connections.md#delivery-and-acceptance).
