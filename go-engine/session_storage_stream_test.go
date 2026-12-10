package engine

import (
	"encoding/json"
	"testing"

	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

func nativeSessionStorageFixture() (*tabSessionStorage, func(target.SessionID), func(target.SessionID, string, string, string, string)) {
	m := newTabSessionStorage(&bootstrapTransport{}, true, nil)
	bind := func(id target.SessionID) {
		m.clients[id] = &chromedp.Target{SessionID: id}
		m.admitted[id] = m.revision + 1
	}
	event := func(id target.SessionID, kind, name, old, next string) {
		raw, _ := json.Marshal(map[string]any{
			"storageId": map[string]any{"securityOrigin": "https://example.com", "storageKey": "https://example.com/", "isLocalStorage": false},
			"key":       name, "oldValue": old, "newValue": next,
		})
		m.consume(id, "DOMStorage.domStorage"+kind, raw)
	}
	return m, bind, event
}

func TestSessionStorageDelayedNativeStreamPreservesNewerValues(t *testing.T) {
	m, bind, event := nativeSessionStorageFixture()
	bind("main")
	bind("nested")
	sequence := func(id target.SessionID) {
		event(id, "ItemAdded", "value", "", "old")
		event(id, "ItemUpdated", "value", "old", "new")
		event(id, "ItemAdded", "deleted", "", "temporary")
		event(id, "ItemRemoved", "deleted", "", "")
		// The repeated values are distinct native operations, not global dedup keys.
		event(id, "ItemUpdated", "value", "new", "old")
		event(id, "ItemUpdated", "value", "old", "new")
	}
	sequence("main")
	if m.err != nil {
		t.Fatal(m.err)
	}
	sequence("nested")
	if m.err != nil {
		t.Fatal(m.err)
	}
	if err := m.synchronizedLocked(); err != nil {
		t.Fatal(err)
	}
	state := m.snapshotLocked()
	if len(state.Origins) != 1 || len(state.Origins[0].Entries) != 1 || state.Origins[0].Entries[0].Value != "new" {
		t.Fatal("delayed observer replayed old or deleted state")
	}
	if m.revision != 6 {
		t.Fatal("duplicate observer applied operations twice", m.revision)
	}
}

func TestSessionStorageNativeStreamGapPreservesSource(t *testing.T) {
	m, bind, event := nativeSessionStorageFixture()
	bind("main")
	bind("nested")
	event("main", "ItemAdded", "value", "", "old")
	event("main", "ItemUpdated", "value", "old", "new")
	event("nested", "ItemAdded", "value", "", "old")
	if err := m.synchronizedLocked(); err == nil {
		t.Fatal("incomplete native stream certified historical state")
	}
	event("nested", "ItemRemoved", "value", "", "")
	if m.err == nil {
		t.Fatal("missing update accepted as complete sequence")
	}
}

func TestSessionStorageNativeStreamAdmissionCannotGuessRepeatedSuffix(t *testing.T) {
	m, bind, event := nativeSessionStorageFixture()
	bind("main")
	bind("late")
	event("main", "ItemAdded", "value", "", "a")
	event("main", "ItemUpdated", "value", "a", "b")
	event("main", "ItemUpdated", "value", "b", "a")
	event("main", "ItemUpdated", "value", "a", "b")
	event("late", "ItemUpdated", "value", "a", "b")
	if m.err == nil {
		t.Fatal("ambiguous late observer was assigned an invented sequence")
	}
}

func TestSessionStorageNativeLedgerBudgetRefuses(t *testing.T) {
	m, bind, event := nativeSessionStorageFixture()
	bind("main")
	m.journalBytes = maxStorageBytes
	event("main", "ItemAdded", "value", "", "new")
	if m.err == nil || m.revision != 0 {
		t.Fatal("unbounded native ledger accepted")
	}
}

func TestSessionStorageNativeImportValidatesOnlyKeys(t *testing.T) {
	for _, test := range []struct {
		name    string
		key     string
		allowed bool
	}{
		{"ascii", `"plain"`, true},
		{"empty", `""`, true},
		{"supplementary", `"\ud83d\ude00"`, true},
		{"paired_in_text", `"before\ud83d\ude00after"`, true},
		{"high_alone", `"\ud800"`, false},
		{"distinct_high", `"\ud801"`, false},
		{"low_alone", `"\udfff"`, false},
		{"high_before_text", `"x\ud800z"`, false},
		{"two_highs", `"\ud800\ud801"`, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			raw := []byte(`{"version":1,"origins":[{"origin":"https://example.com","entries":[{"name":` + test.key + `,"value":"\udfff"}]}]}`)
			var state SessionStorageState
			if err := json.Unmarshal(raw, &state); err != nil {
				t.Fatal(err)
			}
			before, err := json.Marshal(state)
			if err != nil {
				t.Fatal(err)
			}
			if err := ValidateSessionStorageState(state, true); err != nil {
				t.Fatal("portable codec rejected raw DOMString", err)
			}
			err = ValidateNativeSessionStorageRestore(state, true)
			if (err == nil) != test.allowed {
				t.Fatalf("native key eligibility: allowed=%v error=%v", test.allowed, err)
			}
			after, err := json.Marshal(state)
			if err != nil || string(after) != string(before) {
				t.Fatal("native validation normalized portable input")
			}
		})
	}
}
