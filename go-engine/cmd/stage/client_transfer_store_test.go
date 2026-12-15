package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type transferFixture struct {
	t     *testing.T
	dir   string
	now   time.Time
	store *transferStore
}

func newTransferFixture(t *testing.T, entries int) *transferFixture {
	t.Helper()
	f := &transferFixture{t: t, dir: filepath.Join(t.TempDir(), "journal"), now: time.UnixMilli(1800000000000)}
	opts := transferStoreOptions{MaxEntries: entries, MaxBytes: int64(entries) * 2 * maxTransferPayload, Now: func() time.Time { return f.now }}
	if err := initializeTransferJournal(f.dir, opts); err != nil {
		t.Fatal(err)
	}
	f.now = f.now.Add(time.Millisecond)
	var err error
	f.store, err = openTransferStore(f.dir, opts)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = f.store.Close() })
	return f
}
func (f *transferFixture) id(n int) string {
	return fmt.Sprintf("op-%013d-00000000-0000-4000-8000-%012d", f.now.UnixMilli(), n)
}
func transferTestBinding() transferBinding {
	return transferBinding{SourceInstance: "source-document-a", StorageScope: "partition-a", OwnerCapabilityDigest: strings.Repeat("a", 64)}
}
func transferTestOwner(r transferRecord) transferOwner {
	return transferOwner{ID: r.ID, JournalID: r.JournalID, Token: r.CommitToken, Binding: r.Binding}
}
func (f *transferFixture) prepare(n int, direction string) transferRecord {
	f.t.Helper()
	r, err := f.store.Prepare(f.id(n), direction, transferTestBinding(), json.RawMessage(` {"storageState":{"cookies":[]},"sessionStorage":{"tail":"baseline"}} `), transferNativeCopy{SessionID: "source-native", InstanceID: "process-original"})
	if err != nil {
		f.t.Fatal(err)
	}
	return r
}
func (f *transferFixture) reopen() {
	f.t.Helper()
	if err := f.store.Close(); err != nil {
		f.t.Fatal(err)
	}
	var err error
	f.store, err = openTransferStore(f.dir, transferStoreOptions{Now: func() time.Time { return f.now }})
	if err != nil {
		f.t.Fatal(err)
	}
}

func TestTransferStoreDurableImmutableLineage(t *testing.T) {
	f := newTransferFixture(t, 4)
	base := f.prepare(1, "to-go")
	owner := transferTestOwner(base)
	baseline, err := f.store.Payload(owner, "baseline")
	if err != nil {
		t.Fatal(err)
	}
	f.reopen()
	r, err := f.store.Status(base.ID, base.Binding)
	if err != nil || r.BaselineDigest != base.BaselineDigest || r.CommitToken != base.CommitToken {
		t.Fatalf("durable prepare lost: %+v %v", r, err)
	}
	r, err = f.store.Commit(owner, base.BaselineDigest)
	if err != nil || r.Phase != "committed" {
		t.Fatalf("commit: %+v %v", r, err)
	}
	commitRevision := r.Revision
	f.reopen()
	r, err = f.store.Commit(owner, base.BaselineDigest)
	if err != nil || r.Revision != commitRevision {
		t.Fatalf("lost ACK changed commit: %+v %v", r, err)
	}
	final := json.RawMessage(" {\n\"storageState\":{\"cookies\":[]},\"sessionStorage\":{\"tail\":\"final\"}} ")
	r, err = f.store.Finalize(owner, f.id(2), final, json.RawMessage(`{"source_retired":true}`))
	if err != nil || r.FinalGeneration != 1 || r.Phase != "final-ready" {
		t.Fatalf("finalize: %+v %v", r, err)
	}
	finalRevision := r.Revision
	f.reopen()
	got, err := f.store.Payload(owner, "final")
	if err != nil || !bytes.Equal(got, final) {
		t.Fatalf("final bytes changed after restart: %q %v", got, err)
	}
	got, err = f.store.Payload(owner, "baseline")
	if err != nil || !bytes.Equal(got, baseline) {
		t.Fatalf("baseline changed: %q %v", got, err)
	}
	r, err = f.store.Finalize(owner, f.id(2), final, json.RawMessage(`{"source_retired":true}`))
	if err != nil || r.Revision != finalRevision {
		t.Fatalf("final replay changed revision: %+v %v", r, err)
	}
	if _, err = f.store.Finalize(owner, f.id(3), final, json.RawMessage(`{"source_retired":true}`)); err == nil {
		t.Fatal("a second final operation replaced the immutable final snapshot")
	}
	if _, err = f.store.Finalize(owner, f.id(2), json.RawMessage(`{"different":true}`), json.RawMessage(`{"source_retired":true}`)); err == nil {
		t.Fatal("final payload changed under the same identity")
	}
	other := owner
	other.Binding.StorageScope = "partition-b"
	if _, err = f.store.Payload(other, "final"); err == nil {
		t.Fatal("wrong owner read private snapshot")
	}
	other = owner
	other.Token = "wrong-token"
	if _, err = f.store.Commit(other, base.BaselineDigest); err == nil {
		t.Fatal("wrong commit token was accepted")
	}
	r, err = f.store.Prepare(base.ID, "to-go", base.Binding, baseline, base.Source)
	if err != nil || r.Phase != "final-ready" {
		t.Fatalf("baseline retry resurrected an earlier phase: %+v %v", r, err)
	}
}

func TestTransferStoreAbortCommitCAS(t *testing.T) {
	f := newTransferFixture(t, 3)
	r := f.prepare(1, "to-local")
	owner := transferTestOwner(r)
	r, err := f.store.AbortPrepared(owner)
	if err != nil || r.Phase != "aborted" {
		t.Fatalf("abort: %+v %v", r, err)
	}
	f.reopen()
	if _, err = f.store.Commit(owner, r.BaselineDigest); err == nil {
		t.Fatal("late commit resurrected an aborted transfer")
	}
	r = f.prepare(2, "to-local")
	owner = transferTestOwner(r)
	if _, err = f.store.Commit(owner, r.BaselineDigest); err != nil {
		t.Fatal(err)
	}
	if _, err = f.store.AbortPrepared(owner); err == nil {
		t.Fatal("committed transfer falsely became reversible")
	}
}

func TestTransferStoreCommittedDataOutlivesAdmissionAndCapacity(t *testing.T) {
	f := newTransferFixture(t, 1)
	r := f.prepare(1, "to-local")
	owner := transferTestOwner(r)
	if _, err := f.store.Commit(owner, r.BaselineDigest); err != nil {
		t.Fatal(err)
	}
	f.now = f.now.Add(24 * time.Hour)
	f.reopen()
	if _, err := f.store.Payload(owner, "baseline"); err != nil {
		t.Fatalf("committed data expired: %v", err)
	}
	if _, err := f.store.Prepare(f.id(2), "to-local", r.Binding, json.RawMessage(`{"new":true}`), transferNativeCopy{}); err == nil {
		t.Fatal("full journal admitted a new transfer")
	}
	if _, err := f.store.Status(r.ID, r.Binding); err != nil {
		t.Fatalf("capacity rejection removed committed data: %v", err)
	}
	f.now = f.now.Add(-48 * time.Hour)
	if _, err := f.store.Payload(owner, "baseline"); err != nil {
		t.Fatalf("clock rollback lost committed data: %v", err)
	}
}

func TestTransferStoreExpiryAndMissingStateFailClosed(t *testing.T) {
	f := newTransferFixture(t, 2)
	r := f.prepare(1, "to-local")
	owner := transferTestOwner(r)
	f.now = f.now.Add(13 * time.Hour)
	if _, err := f.store.Commit(owner, r.BaselineDigest); err == nil {
		t.Fatal("expired preparation committed")
	}
	f.reopen()
	f.now = f.now.Add(-13 * time.Hour)
	if _, err := f.store.Prepare(r.ID, "to-local", r.Binding, json.RawMessage(`{"new":true}`), r.Source); err == nil {
		t.Fatal("clock rollback resurrected expired identity")
	}
	if err := f.store.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(f.dir, "catalog.json")); err != nil {
		t.Fatal(err)
	}
	if _, err := openTransferStore(f.dir, transferStoreOptions{}); err == nil {
		t.Fatal("missing journal was silently recreated")
	}
}

func TestTransferStoreFinalActivationAndAckFence(t *testing.T) {
	f := newTransferFixture(t, 4)
	r := f.prepare(1, "to-go")
	owner := transferTestOwner(r)
	base := transferNativeCopy{OperationID: r.ID, SessionID: "baseline-session", ActivationToken: "baseline-token", InstanceID: "worker-a"}
	var err error
	r, err = f.store.SetBaseline(owner, base)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.store.BeginActivation(owner, 0, r.BaselineDigest); err == nil {
		t.Fatal("baseline activation was allowed")
	}
	if _, err = f.store.Commit(owner, r.BaselineDigest); err != nil {
		t.Fatal(err)
	}
	r, err = f.store.Finalize(owner, f.id(2), json.RawMessage(`{"tail":"final"}`), json.RawMessage(`{"source_retired":true}`))
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.store.BeginDestination(owner, f.id(3)); err == nil {
		t.Fatal("final context admitted before baseline disposal")
	}
	r, err = f.store.ConfirmBaselineDisposed(owner, base)
	if err != nil {
		t.Fatal(err)
	}
	r, err = f.store.BeginDestination(owner, f.id(3))
	if err != nil {
		t.Fatal(err)
	}
	copy := transferNativeCopy{OperationID: f.id(3), SessionID: "final-session", ActivationToken: "final-token", InstanceID: "worker-a", Generation: r.FinalGeneration}
	r, err = f.store.BindDestination(owner, r.FinalGeneration, copy)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.store.BeginActivation(owner, r.FinalGeneration, r.BaselineDigest); err == nil {
		t.Fatal("stale baseline digest activated final copy")
	}
	r, err = f.store.BeginActivation(owner, r.FinalGeneration, r.FinalDigest)
	if err != nil {
		t.Fatal(err)
	}
	f.reopen()
	if _, err = f.store.BeginDestination(owner, f.id(4)); err == nil {
		t.Fatal("unknown activation restaged an application")
	}
	r, err = f.store.ConfirmActivated(owner, r.FinalGeneration, copy)
	if err != nil {
		t.Fatal(err)
	}
	proof := json.RawMessage(fmt.Sprintf(`{"alive":true,"final_payload_digest":%q,"storage_scope":%q,"source_instance":"destination-1","document_id":"document-1"}`, r.FinalDigest, r.Binding.StorageScope))
	if _, err = f.store.Acknowledge(owner, 0, r.FinalDigest, proof); err == nil {
		t.Fatal("baseline generation acknowledged final data")
	}
	r, err = f.store.Acknowledge(owner, r.FinalGeneration, r.FinalDigest, proof)
	if err != nil || r.Phase != "acknowledged" {
		t.Fatalf("ack: %+v %v", r, err)
	}
	if _, err = f.store.Payload(owner, "final"); err == nil {
		t.Fatal("acknowledged snapshot was retained as active recovery data")
	}
}

func TestTransferStoreLocalFinalAckRequiresSourceDisposal(t *testing.T) {
	f := newTransferFixture(t, 2)
	r := f.prepare(1, "to-local")
	owner := transferTestOwner(r)
	var err error
	if _, err = f.store.Commit(owner, r.BaselineDigest); err != nil {
		t.Fatal(err)
	}
	r, err = f.store.Finalize(owner, f.id(2), json.RawMessage(`{"tail":"final"}`), json.RawMessage(`{"source_retired":true}`))
	if err != nil {
		t.Fatal(err)
	}
	proof := json.RawMessage(fmt.Sprintf(`{"alive":true,"final_payload_digest":%q,"storage_scope":%q,"source_instance":"local-document","document_id":"document-final","destination_scope":"local-destination-scope"}`, r.FinalDigest, r.Binding.StorageScope))
	if _, err = f.store.Acknowledge(owner, 1, r.FinalDigest, proof); err == nil {
		t.Fatal("Local ACK forgot an unclosed native source")
	}
	if _, err = f.store.BindLocalDestination(owner, 1, r.FinalDigest, "local-destination-scope"); err != nil {
		t.Fatal(err)
	}
	if _, err = f.store.ConfirmSourceClosed(owner, r.FinalDigest); err != nil {
		t.Fatal(err)
	}
	f.reopen()
	if _, err = f.store.Payload(owner, "final"); err != nil {
		t.Fatalf("source disposal deleted final recovery: %v", err)
	}
	if _, err = f.store.Acknowledge(owner, 1, r.FinalDigest, proof); err != nil {
		t.Fatal(err)
	}
	f.reopen()
	if got, e := f.store.ReturnForSource(r.Source.SessionID, r.Binding); e != nil || got.Phase != "acknowledged" || got.PayloadRetained {
		t.Fatal("cannot resume acknowledged Local tab", e)
	}
}

func TestTransferStorePrivateSingleWriterAndCorruption(t *testing.T) {
	f := newTransferFixture(t, 2)
	r := f.prepare(1, "to-local")
	if _, err := openTransferStore(f.dir, transferStoreOptions{}); err == nil {
		t.Fatal("second live writer acquired journal")
	}
	if err := initializeTransferJournal(f.dir, transferStoreOptions{}); err == nil {
		t.Fatal("initializer replaced existing journal")
	}
	for _, name := range []string{"catalog.json", r.BaselineDigest + ".snapshot"} {
		st, err := os.Stat(filepath.Join(f.dir, name))
		if err != nil || st.Mode().Perm() != 0600 {
			t.Fatalf("private file %s: %v %v", name, st, err)
		}
	}
	if err := f.store.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(f.dir, r.BaselineDigest+".snapshot"), []byte(`{"corrupt":true}`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := openTransferStore(f.dir, transferStoreOptions{}); err == nil {
		t.Fatal("corrupt accepted snapshot silently loaded")
	}
}
