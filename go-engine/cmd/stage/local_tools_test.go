package main

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestRecoveredProfiles(t *testing.T) {
	now := time.UnixMilli(100000)
	r := transferRecord{Direction: "to-local", SourceClosed: true, Source: transferNativeCopy{Profile: "pilot", SessionID: "page"}, Binding: transferTestBinding(), CommittedAt: now.UnixMilli()}
	records := map[string]transferRecord{"return": r}
	if recoveredProfiles(records, now)[r.Binding.OwnerCapabilityDigest].source != "page" || len(recoveredProfiles(records, now.Add(transferAdmissionLifetime))) != 0 {
		t.Fatal("incorrect lease lifetime")
	}
	records["forward"] = transferRecord{Direction: "to-go", DestinationActivated: true, Binding: r.Binding}
	if len(recoveredProfiles(records, now)) != 0 {
		t.Fatal("resurrected a retired Local owner")
	}
}

func TestPageActionProtocol(t *testing.T) {
	now := time.Unix(40, 0)
	c := coreState{cursor: &agentCursor{TabID: "mine"}, generation: 3, until: now.Add(time.Minute)}
	for _, tc := range []struct {
		tab        string
		generation uint64
		elapsed    time.Duration
		visible    bool
	}{{"mine", 3, 0, true}, {"mine", 2, 0, false}, {"other", 3, 0, false}, {"mine", 3, time.Minute, false}} {
		if (c.visibleCursor(tc.tab, tc.generation, now.Add(tc.elapsed)) != nil) != tc.visible {
			t.Fatal("stale cursor", tc)
		}
	}
	for _, tc := range []struct {
		name    string
		args    toolArgs
		allowed bool
	}{
		{"browser_key", toolArgs{Key: "Enter", Ref: "r"}, true}, {"browser_key", toolArgs{Ref: "r"}, false},
		{"browser_scroll", toolArgs{Ref: "r"}, true}, {"browser_scroll", toolArgs{Direction: "down"}, true},
		{"browser_tabs", toolArgs{Action: "list"}, true}, {"browser_tabs", toolArgs{Action: "close_session"}, false},
		{"browser_navigate", toolArgs{URL: "https://example.com/"}, true}, {"browser_navigate", toolArgs{URL: "javascript:alert()"}, false},
		{"browser_type", toolArgs{Ref: "r", Text: strings.Repeat("🤝", 4096)}, true}, {"browser_type", toolArgs{Ref: "r", Text: strings.Repeat("x", 4097)}, false},
	} {
		if _, ok := localRequest("request", tc.name, tc.args); ok != tc.allowed {
			t.Errorf("%s: %v", tc.name, ok)
		}
	}
	clear := false
	cmd, _ := localRequest("id", "browser_type", toolArgs{Ref: "r", Clear: &clear})
	raw, _ := json.Marshal(cmd)
	if !strings.Contains(string(raw), `"text":""`) || !strings.Contains(string(raw), `"clear":false`) {
		t.Fatalf("omitted empty text or false clear: %s", raw)
	}
}

func TestRecoverDetachedProfile(t *testing.T) {
	now := time.Now()
	lease := localProfileLease{profile: "pilot", source: "page", until: now.Add(time.Hour)}
	s := &stage{localProfiles: map[string]localProfileLease{"owner": lease}}
	if _, err := s.detachLocalProfile("page", "wrong"); err == nil {
		t.Fatal("wrong owner")
	}
	if _, err := s.detachLocalProfile("other", "owner"); err == nil {
		t.Fatal("wrong source")
	}
	if _, err := s.detachLocalProfile("page", "owner"); err == nil || len(s.localProfiles) != 1 {
		t.Fatal("missing journal must retain Local")
	}
}

func TestLocalSnapshot(t *testing.T) {
	s := &stage{localProfiles: map[string]localProfileLease{"owner": {profile: "pilot", source: "local", until: time.Now().Add(time.Hour)}}}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		v, err := s.tool(ctx, "browser_snapshot", toolArgs{SessionID: "local", Query: "главная"})
		if err == nil && v.StructuredContent.(map[string]any)["total"] != 1 {
			t.Error("query ignored")
		}
		done <- err
	}()
	cmd, err := s.localExchange(ctx, "local", "owner", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.localExchange(ctx, "local", "other", &localReply{ID: cmd.ID}); err == nil {
		t.Fatal("wrong owner")
	}
	reply := &localReply{ID: cmd.ID, URL: "https://example.org/", Nodes: []axLine{{Name: "Главная"}, {Name: "История"}}}
	if _, err = s.localExchange(ctx, "local", "owner", reply); err != nil {
		t.Fatal(err)
	}
	if err = <-done; err != nil {
		t.Fatal(err)
	}
	if _, err = s.localExchange(ctx, "local", "owner", reply); err == nil {
		t.Fatal("duplicate receipt")
	}
}

func TestLocalRequest(t *testing.T) {
	appendText := false
	for _, tc := range []struct {
		name    string
		arg     toolArgs
		allowed bool
	}{
		{"browser_type", toolArgs{Find: "ambiguous"}, false}, {"browser_type", toolArgs{Ref: "e1", Clear: &appendText}, true},
		{"browser_click", toolArgs{Ref: "e1", Double: true}, false}, {"browser_click", toolArgs{Ref: "e1"}, true},
		{"browser_snapshot", toolArgs{View: "ax"}, true}, {"browser_snapshot", toolArgs{View: "html"}, false},
	} {
		cmd, ok := localRequest("id", tc.name, tc.arg)
		if ok != tc.allowed || ok && cmd.Clear {
			t.Fatal(tc, cmd)
		}
	}
}

func TestLocalTypeRoutesOnceToOwner(t *testing.T) {
	s := &stage{localProfiles: map[string]localProfileLease{"owner": {profile: "pilot", source: "local", until: time.Now().Add(time.Hour)}}}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := s.tool(ctx, "browser_type", toolArgs{SessionID: "local", Ref: "target", Text: "Первый звонок"})
		done <- err
		cancel()
	}()
	cmd, err := s.localExchange(ctx, "local", "owner", nil)
	if err != nil || cmd.Name != "browser_type" || cmd.Ref != "target" || cmd.Text != "Первый звонок" || !cmd.Clear || cmd.Submit {
		t.Fatal(cmd, err)
	}
	if _, err = s.localExchange(ctx, "local", "owner", &localReply{ID: cmd.ID}); err != nil {
		t.Fatal(err)
	}
	if err = <-done; err != nil {
		t.Fatal(err)
	}
}
