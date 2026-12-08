package main

import (
	"context"
	"os"
	"testing"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
)

func TestProfileReuseRecoversAfterLastTabCloses(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN for real profile recovery")
	}
	for _, resume := range []bool{false, true} {
		name := "navigate"
		if resume {
			name = "resume"
		}
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			e, err := engine.New(ctx, chrome, []byte("<!doctype html><title>Profile recovery</title>"), 2, 2, engine.WithNextFixture([]byte("<!doctype html><title>Recovered profile</title>")))
			if err != nil {
				t.Fatal(err)
			}
			defer e.Close()
			s := &stage{engine: e, sessions: map[string]*session{}, profiles: testProfileStore(t), sites: newSiteRegistry(""), admission: engine.AdmissionConfig{SessionLimit: 2, OwnerLimit: 2}}
			id, st, err := s.openMCP(toolArgs{Profile: "work", Service: "demo"})
			if err != nil {
				t.Fatal(err)
			}
			st.mu.Lock()
			old := st.tabs[st.active]
			if _, err = old.Evaluate("localStorage.setItem('profile-recovery','keep-me')"); err != nil {
				st.mu.Unlock()
				t.Fatal(err)
			}
			if err = s.saveSessionProfile(st); err != nil {
				st.mu.Unlock()
				t.Fatal(err)
			}
			old.Close()
			st.syncTabs() // The periodic checkpoint or a viewer read can observe the close first.
			if len(st.tabs) != 0 || st.active != "" {
				st.mu.Unlock()
				t.Fatal("last closed browser tab was not reconciled")
			}
			st.mu.Unlock()

			gotID, recovered, err := s.openMCP(toolArgs{Profile: "work", Service: "demo", URL: engine.NextURL, Resume: &resume})
			if err != nil {
				t.Fatal(err)
			}
			if gotID != id || recovered != st {
				t.Fatal("profile allocated a different browser context")
			}
			recovered.mu.Lock()
			defer recovered.mu.Unlock()
			active := recovered.tabs[recovered.active]
			if len(recovered.tabs) != 1 || active == nil || active == old || len(recovered.order) != 1 || recovered.order[0] != recovered.active {
				t.Fatal("profile did not create and select one replacement tab")
			}
			url, err := active.URL()
			if err != nil || url != engine.NextURL {
				t.Fatalf("replacement URL=%q error=%v", url, err)
			}
			value, err := active.Evaluate("localStorage.getItem('profile-recovery')")
			if err != nil || value != "\"keep-me\"" {
				t.Fatalf("same-context profile storage lost: %s %v", value, err)
			}
			saved, err := s.profiles.load("work", "demo")
			if err != nil || saved == nil || len(saved.Tabs) != 1 || saved.Tabs[0] != engine.NextURL || saved.Active != 0 {
				t.Fatalf("replacement checkpoint inconsistent: %+v %v", saved, err)
			}
			last, err := s.profiles.loadLast("work")
			if err != nil || last == nil || last.URL != engine.NextURL {
				t.Fatalf("last profile pointer inconsistent: %+v %v", last, err)
			}
		})
	}
}
