package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

const transferProcessHelperKey = "DOMBROWSER_TEST_TRANSFER_CRASH_PHASE"
const transferProcessDirectoryKey = "DOMBROWSER_TEST_TRANSFER_CRASH_DIRECTORY"

func transferProcessID(n int) string {
	return fmt.Sprintf("op-%013d-00000000-0000-4000-8000-%012d", int64(1800000000001), n)
}

func transferProcessPayloads() (json.RawMessage, json.RawMessage) {
	return json.RawMessage(" {\"storageState\":{\"cookies\":[],\"origins\":[]},\"sessionStorage\":{\"tail\":\"baseline\"}} "),
		json.RawMessage(" {\n\"storageState\":{\"cookies\":[],\"origins\":[]},\"sessionStorage\":{\"tail\":\"committed-final\"}} ")
}

// This helper is run only in a child test process. Its parent deliberately
// SIGKILLs it after the acknowledged durable operation and before any Close.
func TestTransferStoreCrashProcessHelper(t *testing.T) {
	phase := os.Getenv(transferProcessHelperKey)
	if phase == "" {
		return
	}
	if phase != "committed" && phase != "final-ready" {
		t.Fatal("invalid isolated crash phase")
	}
	dir := os.Getenv(transferProcessDirectoryKey)
	now := time.UnixMilli(1800000000000)
	options := transferStoreOptions{MaxEntries: 4, MaxBytes: 8 * maxTransferPayload, Now: func() time.Time { return now }}
	if err := initializeTransferJournal(dir, options); err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Millisecond)
	store, err := openTransferStore(dir, options)
	if err != nil {
		t.Fatal(err)
	}
	baseline, final := transferProcessPayloads()
	record, err := store.Prepare(transferProcessID(1), "to-go", transferTestBinding(), baseline,
		transferNativeCopy{SessionID: "isolated-source", InstanceID: "isolated-process"})
	if err != nil {
		t.Fatal(err)
	}
	owner := transferTestOwner(record)
	if _, err = store.PlanFinal(owner, transferProcessID(2)); err != nil {
		t.Fatal(err)
	}
	if _, err = store.Commit(owner, record.BaselineDigest); err != nil {
		t.Fatal(err)
	}
	if phase == "final-ready" {
		if _, err = store.Finalize(owner, transferProcessID(2), final, json.RawMessage("{\"source_retired\":true}")); err != nil {
			t.Fatal(err)
		}
	}
	fmt.Fprintln(os.Stdout, "durable-transfer-ready")
	// The parent keeps stdin open. No deferred Close or orderly process exit
	// can accidentally substitute for the abrupt-termination assertion.
	var marker [1]byte
	if _, err = io.ReadFull(os.Stdin, marker[:]); err == nil {
		t.Fatal("crash helper unexpectedly received an input byte")
	}
	t.Fatal("crash helper reached an orderly exit")
}

func TestTransferStoreAcknowledgedDataSurvivesProcessKill(t *testing.T) {
	for _, phase := range []string{"committed", "final-ready"} {
		t.Run(phase, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "journal")
			cmd := exec.Command(os.Args[0], "-test.run=^TestTransferStoreCrashProcessHelper$", "-test.timeout=30s")
			cmd.Env = append(os.Environ(), transferProcessHelperKey+"="+phase, transferProcessDirectoryKey+"="+dir)
			var diagnostics bytes.Buffer
			cmd.Stderr = &diagnostics
			stdout, err := cmd.StdoutPipe()
			if err != nil {
				t.Fatal(err)
			}
			stdin, err := cmd.StdinPipe()
			if err != nil {
				t.Fatal(err)
			}
			defer stdin.Close()
			if err = cmd.Start(); err != nil {
				t.Fatal(err)
			}
			defer func() {
				_ = cmd.Process.Kill()
				_ = cmd.Wait()
			}()
			ready := make(chan string, 1)
			go func() {
				line, _ := bufio.NewReader(stdout).ReadString('\n')
				ready <- line
			}()
			select {
			case line := <-ready:
				if line != "durable-transfer-ready\n" {
					_ = cmd.Process.Kill()
					_ = cmd.Wait()
					t.Fatalf("child did not acknowledge a durable transfer: %q %s", line, diagnostics.String())
				}
			case <-time.After(8 * time.Second):
				_ = cmd.Process.Kill()
				_ = cmd.Wait()
				t.Fatalf("isolated crash helper did not become ready: %s", diagnostics.String())
			}
			options := transferStoreOptions{Now: func() time.Time { return time.UnixMilli(1800000005000) }}
			if other, err := openTransferStore(dir, options); err == nil {
				_ = other.Close()
				t.Fatal("a second process acquired the live journal")
			}
			if err = cmd.Process.Kill(); err != nil {
				t.Fatal(err)
			}
			if err = cmd.Wait(); err == nil {
				t.Fatal("helper exited normally instead of being killed")
			}
			status, ok := cmd.ProcessState.Sys().(syscall.WaitStatus)
			if !ok || !status.Signaled() || status.Signal() != syscall.SIGKILL {
				t.Fatalf("expected owned helper SIGKILL, got %v", cmd.ProcessState)
			}
			store, err := openTransferStore(dir, options)
			if err != nil {
				t.Fatalf("kernel lock was not released or durable journal was lost: %v", err)
			}
			defer store.Close()
			record, err := store.Status(transferProcessID(1), transferTestBinding())
			if err != nil || record.Phase != phase {
				t.Fatalf("acknowledged phase changed after process death: %q %v", record.Phase, err)
			}
			owner := transferTestOwner(record)
			baseline, final := transferProcessPayloads()
			got, err := store.Payload(owner, "baseline")
			if err != nil || !bytes.Equal(got, baseline) {
				t.Fatalf("exact durable baseline was lost: %v", err)
			}
			retry, err := store.Commit(owner, record.BaselineDigest)
			if err != nil || retry.Phase != phase || retry.Revision != record.Revision {
				t.Fatalf("lost commit response did not recover exact lineage: phase=%q revision=%d err=%v", retry.Phase, retry.Revision, err)
			}
			if phase == "final-ready" {
				got, err = store.Payload(owner, "final")
				if err != nil || !bytes.Equal(got, final) {
					t.Fatalf("exact acknowledged final payload was lost: %v", err)
				}
				retry, err = store.Finalize(owner, transferProcessID(2), final, json.RawMessage("{\"source_retired\":true}"))
				if err != nil || retry.FinalDigest != record.FinalDigest || retry.Revision != record.Revision {
					t.Fatalf("final retry changed durable identity: %v", err)
				}
			} else if _, err = store.Payload(owner, "final"); err == nil {
				t.Fatal("a committed baseline was promoted to an unrecorded final snapshot")
			}
			if _, err = store.BeginActivation(owner, record.FinalGeneration, record.FinalDigest); err == nil {
				t.Fatal("process restart activated storage without a verified final destination")
			}
		})
	}
}
