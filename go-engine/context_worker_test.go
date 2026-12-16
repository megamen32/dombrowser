package engine

import (
	"encoding/json"
	"github.com/chromedp/cdproto/target"
	"os"
	"strings"
	"testing"
	"time"
)

func TestWorkerBinding(t *testing.T) {
	page := &target.Info{Type: "page", TargetID: "tab", BrowserContextID: "A"}
	worker := &target.Info{Type: "service_worker", TargetID: "worker", BrowserContextID: "A", URL: "chrome-extension://extension/context-worker.js"}
	other := *worker
	other.BrowserContextID = "B"
	guard := pageGuard{workerURL: worker.URL}
	for _, tc := range []struct {
		info  *target.Info
		owned bool
	}{{worker, true}, {page, false}, {&target.Info{Type: "service_worker", URL: "https://example.org/context-worker.js"}, false}, {&target.Info{Type: "shared_worker", URL: worker.URL}, false}} {
		if guard.ownsWorker(tc.info) != tc.owned {
			t.Fatal("wrong worker exemption")
		}
	}
	for _, tc := range []struct {
		list []*target.Info
		ok   bool
	}{
		{[]*target.Info{page, worker, &other}, true}, {[]*target.Info{page, &other}, false}, {[]*target.Info{worker}, false}, {[]*target.Info{page, worker, worker}, false},
	} {
		if (boundWorker(tc.list, "A", "tab", worker.URL) == "worker") != tc.ok {
			t.Fatal("wrong worker selection")
		}
	}
}

func TestContextWorkerLive(t *testing.T) {
	ext := os.Getenv("BEZ_CONTEXT_TEST")
	if ext == "" {
		t.Skip("requires packaged split extension")
	}
	engine, err := New(t.Context(), os.Getenv("BEZBROWSER_CHROME"), []byte(`<!doctype html><input placeholder="Name"><button onclick="if(event.isTrusted)this.textContent='done'">Click</button><select aria-label="Color"><option>A</option><option>B</option></select>`), 5, 2, WithContextWorker(ext))
	if err != nil {
		t.Fatal(err)
	}
	defer engine.Close()
	type observed struct {
		Nodes      []struct{ Ref, Name string }
		DocumentID string
		Revision   int
	}
	tabs := make([]*Tab, 5)
	sessions := make([]*Session, 5)
	refs := make([]observed, 5)
	call := func(i int, cmd map[string]any) json.RawMessage {
		t.Helper()
		cmd["tabId"] = "tab"
		b, err := tabs[i].ContextAction(t.Context(), cmd)
		if err != nil {
			t.Fatal(i, err)
		}
		return b
	}
	for i := range tabs {
		sessions[i], err = engine.Open()
		if err != nil {
			t.Fatal(err)
		}
		tabs[i], err = sessions[i].NewTab()
		if err != nil {
			t.Fatal(err)
		}
		if err = tabs[i].Navigate("https://demo.invalid/fixture"); err != nil {
			t.Fatal(err)
		}
		if err = json.Unmarshal(call(i, map[string]any{"name": "browser_snapshot"}), &refs[i]); err != nil || len(refs[i].Nodes) < 2 {
			t.Fatalf("context %d snapshot: %v %+v", i, err, refs[i])
		}
	}
	for i, s := range refs {
		cmd := map[string]any{"name": "browser_type", "operationId": "same-op", "documentId": s.DocumentID, "revision": s.Revision, "args": map[string]any{"ref": s.Nodes[0].Ref, "text": string(rune('A' + i))}}
		var reply struct {
			Status string
			Cursor *struct {
				TabID string `json:"tabId"`
			}
		}
		if err = json.Unmarshal(call(i, cmd), &reply); err != nil || reply.Status != "verified" || reply.Cursor == nil || reply.Cursor.TabID != "tab" {
			t.Fatal(i, err, reply)
		}
		cmd["operationId"] = "foreign"
		cmd["args"] = map[string]any{"ref": refs[(i+1)%5].Nodes[0].Ref, "text": "wrong"}
		if err = json.Unmarshal(call(i, cmd), &reply); err != nil || reply.Status != "stale" {
			t.Fatal(i, err, reply)
		}
	}
	for _, action := range []struct {
		name  string
		index int
		text  string
	}{{"key", 0, "End"}, {"type", 2, "B"}, {"click", 1, ""}} {
		s := refs[0]
		cmd := map[string]any{"name": "browser_" + action.name, "operationId": "native-" + action.name, "documentId": s.DocumentID, "revision": s.Revision, "args": map[string]any{"ref": s.Nodes[action.index].Ref, "text": action.text, "key": action.text}}
		var status struct {
			Status   string
			Replayed bool
		}
		if err = json.Unmarshal(call(0, cmd), &status); err != nil || status.Status != "verified" && status.Status != "applied" {
			t.Fatal(action.name, err, status)
		}
		if err = json.Unmarshal(call(0, cmd), &status); err != nil || !status.Replayed {
			t.Fatal("missing receipt", err, status)
		}
	}
	got, err := tabs[0].Evaluate(`document.querySelector('button').textContent+document.querySelector('select').value+document.querySelectorAll('[data-bezbrowser-cursor]').length`)
	if err != nil || got != `"doneB1"` {
		t.Fatal(got, err)
	}
	if _, err := sessions[0].QuiesceStorage(); err == nil || !strings.Contains(err.Error(), "edited form") {
		t.Fatal("expected the edited form to stay with its owner", err)
	}
	if err = tabs[2].Navigate(FixtureURL); err != nil {
		t.Fatal(err)
	}
	q, err := sessions[2].QuiesceStorage()
	if err != nil {
		t.Fatal(err)
	}
	if err = q.Resume(); err != nil {
		t.Fatal(err)
	}
	tabs[2].Close()
	if _, err = tabs[2].ContextAction(t.Context(), map[string]string{"name": "browser_snapshot"}); err == nil {
		t.Fatal("closed tab accepted command")
	}
	if err = sessions[2].Close(); err != nil {
		t.Fatal(err)
	}
	if os.Getenv("BEZ_CONTEXT_IDLE_TEST") != "" {
		time.Sleep(35 * time.Second)
		call(0, map[string]any{"name": "browser_snapshot"})
	}
	for i, tab := range tabs {
		if i == 2 {
			continue
		}
		got, err := tab.Evaluate(`document.querySelector('input').value`)
		if err != nil || got != `"`+string(rune('A'+i))+`"` {
			t.Fatal(i, got, err)
		}
	}
}
