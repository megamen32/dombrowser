package panel

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http/httptest"
	"strings"
	"testing"

	"agent/browser"
	"github.com/airlockrun/agentsdk/testutil"
	"github.com/airlockrun/agentsdk/wire"
)

func TestNativeEventStreamResumesCursorWithoutPolling(t *testing.T) {
	base, cancel := context.WithCancel(t.Context())
	defer cancel()
	u := wire.CallerUser{ID: "11111111-1111-1111-1111-111111111111", PlatformMember: true}
	ctx := testutil.WithCaller(base, wire.Caller{Kind: "user", Access: wire.AccessAdmin, User: &u, Initiator: &u, Origin: wire.CallerOrigin{Interface: "http", Execution: "request"}})
	calls, subscriptions := 0, 0
	svc := browser.NewWithEvents(func(_ context.Context, name string, args any) (*browser.Reply, error) {
		calls++
		if name != "browser_open" {
			t.Fatalf("unexpected polling call %s", name)
		}
		b, _ := json.Marshal(browser.Result{SessionID: "s1", URL: "https://demo.invalid/fixture", Service: "demo", Generation: 1})
		return &browser.Reply{StructuredContent: b}, nil
	}, func(_ context.Context, id string, after *int) (io.ReadCloser, error) {
		subscriptions++
		if id != "s1" || after == nil || *after != 9 {
			return nil, fmt.Errorf("wrong stream cursor: %s %v", id, after)
		}
		return io.NopCloser(strings.NewReader("id: s1:10\nevent: mirror\ndata: {\"cursor\":10}\n\nid: s1:11\nevent: mirror\ndata: {\"cursor\":11}\n\n")), nil
	})
	p := New(svc)
	r := httptest.NewRequest("GET", "/browser/events", nil).WithContext(ctx)
	r.Header.Set("Last-Event-ID", "s1:9")
	w := httptest.NewRecorder()
	if e := p.Stream(w, r); e != nil {
		t.Fatal(e)
	}
	if calls != 1 || subscriptions != 1 {
		t.Fatalf("rpc=%d streams=%d", calls, subscriptions)
	}
	for _, s := range []string{"event: session", "event: mirror", "id: s1:10", "id: s1:11"} {
		if !strings.Contains(w.Body.String(), s) {
			t.Fatalf("missing %s", s)
		}
	}
	if !w.Flushed || w.Header().Get("Content-Type") != "text/event-stream" {
		t.Fatal("not flushed")
	}
}
