package main

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestWorkspaceSelectedDocument(t *testing.T) {
	s := &stage{sessions: map[string]*session{"live": {mcpOwned: true, profile: "qa", profileScope: "public"}}}
	s.setWorkspace("live", "viewer", "https://app.test", true)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	go func() {
		cmd, err := s.workspaceExchange(ctx, "live", "viewer", nil)
		if err == nil && cmd.Name == "browser_snapshot" {
			_, _ = s.workspaceExchange(ctx, "live", "viewer", &localReply{ID: cmd.ID, URL: "https://app.test/app", Nodes: []axLine{{Role: "textbox", Name: "Search"}}})
		}
	}()
	r, err := s.tool(ctx, "browser_snapshot", toolArgs{SessionID: "live"})
	if err != nil || r.StructuredContent.(map[string]any)["url"] != "https://app.test/app" {
		t.Fatalf("wrong tab %v", err)
	}
	s.setWorkspace("live", "viewer", "https://app.test", false)
	if v, err := s.localTool(ctx, "browser_snapshot", toolArgs{SessionID: "live"}); v != nil || err != nil {
		t.Fatal("website went to app")
	}
}

func TestRestoredProfileViewer(t *testing.T) {
	s := &stage{publicBase: "https://browser.test", clientEnabled: true}
	s.clientViewKey[0] = 1
	st := &session{mcpOwned: true, localEligible: true, siteName: "public", profileScope: "public", profile: "qa", localGrant: "app"}
	link := s.profileViewer(st, "back")
	c, ok := s.claims(strings.TrimPrefix(link, "https://browser.test/view#"))
	if !ok || c.Session != "back" || c.Grant != "app" || !st.canTransferProfile(c) {
		t.Fatal("restored viewer cannot switch again with the original grant")
	}
	st.localEligible = false
	if s.profileViewer(st, "back") != "" {
		t.Fatal("ordinary viewer changed origin")
	}
}

func TestMCPDuringLocalReturn(t *testing.T) {
	st := &session{mcpOwned: true, returning: &returnState{Expires: time.Now().Add(time.Minute)}}
	s := &stage{sessions: map[string]*session{"test": st}}
	if locked, err := s.lockMCP("test"); err == nil {
		locked.mu.Unlock()
		t.Fatal("MCP acquired a tab during Local transfer")
	}
}

func TestPublicProfileLocalControl(t *testing.T) {
	s := &stage{clientEnabled: true}
	st := &session{mcpOwned: true, siteName: "public", profileScope: "public", profile: "qa"}
	for _, mode := range []string{"watch", "control"} {
		c, ok := s.claims(s.viewToken("qa", mode))
		if !ok || st.canTransferProfile(c) != (mode == "control") {
			t.Fatal(mode)
		}
	}
	st.siteName = "private"
	if st.canTransferProfile(viewClaims{Mode: "control"}) {
		t.Fatal("private profile")
	}
}
