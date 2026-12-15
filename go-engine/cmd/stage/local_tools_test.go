package main

import (
	"context"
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
