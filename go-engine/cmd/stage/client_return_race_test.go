package main

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
)

// The page can navigate autonomously while the separate storage document is
// exporting. Identical origin storage must not authorize closing a new page.
func TestReturnRejectsNavigationDuringStorageExport(t *testing.T) {
	chrome, codecPath := os.Getenv("CHROME_BIN"), os.Getenv("STORAGE_CODEC_BUNDLE")
	if chrome == "" || codecPath == "" {
		t.Skip("set CHROME_BIN and STORAGE_CODEC_BUNDLE")
	}
	codec, err := os.ReadFile(codecPath)
	if err != nil {
		t.Fatal(err)
	}
	wrapped := []byte(`((original)=>{const collect=original.collect.bind(original);original.collect=async(...args)=>{
await new Promise((resolve,reject)=>{const channel=new BroadcastChannel('return-export-race');const timer=setTimeout(()=>{channel.close();reject(Error('export handshake timed out'))},3000);channel.onmessage=e=>{if(e.data==='stable'||e.data==='navigated'){clearTimeout(timer);channel.close();resolve()}};channel.postMessage('export')});
return collect(...args)};return original})(` + string(codec) + `)`)
	html := []byte(`<!doctype html><title>Before return</title><script>window.transferArmed=false;const bridge=new BroadcastChannel('return-export-race');bridge.onmessage=e=>{if(e.data==='export'){if(window.transferArmed)location.href='` + engine.NextURL + `';else bridge.postMessage('stable')}}</script>`)
	next := []byte(`<!doctype html><title>New page</title><p>Keep this page alive</p><script>const bridge=new BroadcastChannel('return-export-race');bridge.postMessage('navigated')</script>`)
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	e, err := engine.New(ctx, chrome, html, 1, 1, engine.WithStorageCodec(wrapped), engine.WithNextFixture(next))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s := &stage{engine: e, sessions: map[string]*session{}}
	id, st, err := s.createSession(false, engine.FixtureURL)
	if err != nil {
		t.Fatal(err)
	}
	defer s.shutdownSessions()
	st.mu.Lock()
	defer st.mu.Unlock()
	st.handoff = true
	prepared, err := s.prepareReturn(st, 0)
	if err != nil {
		t.Fatal("prepare", err)
	}
	tab := st.tabs[st.active]
	if _, err = tab.Evaluate("window.transferArmed=true"); err != nil {
		t.Fatal(err)
	}
	err = s.commitReturn(id, st, prepared.Token)
	if err == nil || !strings.Contains(err.Error(), "page changed during transfer") {
		t.Fatalf("navigation with unchanged storage was not rejected: %v", err)
	}
	if st.closed || !st.browser.Alive() {
		t.Fatal("the changed browser was closed")
	}
	u, err := tab.URL()
	if err != nil || u != engine.NextURL {
		t.Fatal("the new page was lost", u, err)
	}
}
