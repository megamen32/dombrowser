package main

import (
	"encoding/json"
	"testing"
)

func TestTransferStoreLocalDestinationScopeCannotChangeAfterReadback(t *testing.T) {
	f := newTransferFixture(t, 3)
	r := f.prepare(1, "to-local")
	owner := transferTestOwner(r)
	var err error
	if _, err = f.store.Commit(owner, r.BaselineDigest); err != nil {
		t.Fatal(err)
	}
	r, err = f.store.Finalize(owner, f.id(2), json.RawMessage(`{"tail":"accepted"}`), json.RawMessage(`{"source_retired":true}`))
	if err != nil {
		t.Fatal(err)
	}
	bind, ok := any(f.store).(interface {
		BindLocalDestination(transferOwner, uint64, string, string) (transferRecord, error)
	})
	if !ok {
		t.Fatal("durable Local destination scope binding is not implemented")
	}
	if _, err = bind.BindLocalDestination(owner, 1, r.FinalDigest, "local-scope-a"); err != nil {
		t.Fatal(err)
	}
	f.reopen()
	bind, ok = any(f.store).(interface {
		BindLocalDestination(transferOwner, uint64, string, string) (transferRecord, error)
	})
	if !ok {
		t.Fatal("binding disappeared after reopen")
	}
	if _, err = bind.BindLocalDestination(owner, 1, r.FinalDigest, "local-scope-a"); err != nil {
		t.Fatal(err)
	}
	if _, err = bind.BindLocalDestination(owner, 1, r.FinalDigest, "local-scope-b"); err == nil {
		t.Fatal("lost ACK changed the physical Local destination scope")
	}
	if _, err = f.store.ConfirmSourceClosed(owner, r.FinalDigest); err != nil {
		t.Fatal(err)
	}
	proof := transferDestinationProof(r, "local-scope-b")
	if _, err = f.store.Acknowledge(owner, 1, r.FinalDigest, proof); err == nil {
		t.Fatal("arbitrary Local scope acknowledged committed data")
	}
	if _, err = f.store.Acknowledge(owner, 1, r.FinalDigest, transferDestinationProof(r, "local-scope-a")); err != nil {
		t.Fatal(err)
	}
}
func transferDestinationProof(r transferRecord, scope string) json.RawMessage {
	raw, _ := json.Marshal(map[string]any{"alive": true, "final_payload_digest": r.FinalDigest, "storage_scope": r.Binding.StorageScope, "destination_scope": scope, "source_instance": "local-final", "document_id": "local-document"})
	return raw
}
