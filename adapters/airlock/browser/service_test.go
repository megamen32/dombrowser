package browser

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/airlockrun/agentsdk/testutil"
	"github.com/airlockrun/agentsdk/wire"
	"testing"
)

func ctx(t *testing.T, id string) context.Context {
	u := wire.CallerUser{ID: id, PlatformMember: true}
	return testutil.WithCaller(t.Context(), wire.Caller{Kind: "user", Access: wire.AccessAdmin, User: &u, Initiator: &u, Origin: wire.CallerOrigin{Interface: "http", Execution: "request"}})
}
func TestSharedSession(t *testing.T) {
	opens := 0
	fills := 0
	lastID := ""
	svc := New(func(_ context.Context, n string, args any) (*Reply, error) {
		a := args.(map[string]any)
		v := Result{SessionID: fmt.Sprint(a["session_id"]), URL: "https://demo.invalid/fixture", Service: "demo", Generation: 1}
		if n == "browser_open" {
			opens++
			v.SessionID = fmt.Sprintf("test-%d", opens)
		}
		if n == "browser_action" && a["action"] == "fill" {
			fills++
			lastID = fmt.Sprint(a["session_id"])
			v.Nodes = []map[string]any{{"role": "textbox", "value": a["value"], "ref": "1.a1"}}
		}
		b, _ := json.Marshal(v)
		return &Reply{StructuredContent: b}, nil
	})
	first := ctx(t, "11111111-1111-1111-1111-111111111111")
	second := ctx(t, "22222222-2222-2222-2222-222222222222")
	r, e := svc.Ensure(first)
	if e != nil {
		t.Fatal(e)
	}
	var initial Result
	json.Unmarshal(r.StructuredContent, &initial)
	if _, e = svc.OpenTool(first, OpenInput{URL: "demo"}); e != nil {
		t.Fatal(e)
	}
	value := "DOMBrowser QA"
	out, e := svc.ActionTool(first, ActionInput{Action: "fill", Target: "1.a1", Value: &value})
	if e != nil || len(out.Nodes) != 1 || out.Nodes[0].Value != value || opens != 1 || fills != 1 || lastID != initial.SessionID {
		t.Fatalf("wrong shared session: %+v %v %d %d %s", out, e, opens, fills, lastID)
	}
	if _, _, e = svc.Action(second, initial.SessionID, map[string]any{"action": "close"}); e == nil {
		t.Fatal("foreign session accepted")
	}
	if _, e = svc.Ensure(second); e != nil || opens != 2 {
		t.Fatalf("second owner: %v %d", e, opens)
	}
}
func TestNormalize(t *testing.T) {
	for _, x := range []struct {
		raw, kind string
		ok        bool
	}{{"demo", "demo", true}, {"example.org", "public", true}, {"https://example.org", "public", true}, {"file:///etc/passwd", "", false}, {"https://user:pass@example.org", "", false}} {
		_, k, e := Normalize(x.raw)
		if (e == nil) != x.ok || k != x.kind {
			t.Fatalf("%q: %s %v", x.raw, k, e)
		}
	}
}
