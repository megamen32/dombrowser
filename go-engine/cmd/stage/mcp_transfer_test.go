package main

import (
	"testing"
	"time"
)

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
