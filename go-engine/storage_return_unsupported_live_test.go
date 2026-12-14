package engine

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
)

func TestStorageReturnPreservesUnsupportedFrameStateLive(t *testing.T) {
	cases := []struct{ name, url, seed, readback string }{
		{"same_origin_session", "https://root.example.com/same", "sessionStorage.setItem('unsaved-frame','kept');true", "sessionStorage.getItem('unsaved-frame')==='kept'"},
		{"cross_origin_session", "https://frames.example.net/child", "sessionStorage.setItem('unsaved-frame','kept');true", "sessionStorage.getItem('unsaved-frame')==='kept'"},
		{"nested_session", "https://root.example.com/nested", "sessionStorage.setItem('unsaved-frame','kept');true", "sessionStorage.getItem('unsaved-frame')==='kept'"},
		{"cross_origin_cache", "https://frames.example.net/child", "(async()=>{const c=await caches.open('unsaved-frame');await c.put(location.href,new Response('kept'));return true})()", "(async()=>{const c=await caches.open('unsaved-frame');return await (await c.match(location.href)).text()==='kept'})()"},
		{"cross_origin_form", "https://frames.example.net/child", "document.querySelector('#field').value='kept';true", "document.querySelector('#field').value==='kept'"},
		{"cross_origin_editable", "https://frames.example.net/child", "document.body.insertAdjacentHTML('beforeend','<div contenteditable id=unsaved-frame>kept</div>');true", "document.getElementById('unsaved-frame').textContent==='kept'"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s, tab := controlledFrameTab(t)
			var frame frameDocument
			for until := time.Now().Add(5 * time.Second); time.Now().Before(until); {
				tab.frames.mu.Lock()
				for _, d := range tab.frames.docs {
					if d.url == tc.url && d.execution != 0 && d.target != nil {
						frame = *d
					}
				}
				tab.frames.mu.Unlock()
				if frame.target != nil && s.PendingRequests() == 0 {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			if frame.target == nil {
				t.Fatal("owned frame unavailable")
			}
			evaluate := func(code string) json.RawMessage {
				t.Helper()
				var out json.RawMessage
				err := tab.withNativeTarget(frame.handle(), func(ctx context.Context, c *chromedp.Target) error {
					var err error
					out, err = evalPageJSON(ctx, c, code)
					return err
				})
				if err != nil {
					t.Fatal(err)
				}
				return out
			}
			if string(evaluate(tc.seed)) != "true" {
				t.Fatal("frame state was not seeded")
			}
			awaitReturnFixtureIdle(t, s)
			lease, err := s.QuiesceStorage()
			if lease != nil {
				_ = lease.Resume()
			}
			if err == nil {
				t.Fatal("unsupported frame state was admitted for source disposal")
			}
			if !strings.Contains(err.Error(), "not transferable") {
				t.Fatalf("unrelated refusal does not prove preservation: %v", err)
			}
			if !s.Alive() {
				t.Fatal("refusal closed original source")
			}
			if string(evaluate(tc.readback)) != "true" {
				t.Fatal("unsupported frame data was lost")
			}
			if string(evaluate("new Promise(resolve=>setTimeout(()=>resolve(true),0))")) != "true" {
				t.Fatal("source task queue did not resume")
			}
		})
	}
}

func TestStorageReturnAllowsUnchangedFramesLive(t *testing.T) {
	s, tab := controlledFrameTab(t)
	for until := time.Now().Add(5 * time.Second); time.Now().Before(until) && s.PendingRequests() != 0; {
		time.Sleep(10 * time.Millisecond)
	}
	if _, err := tab.Evaluate("localStorage.setItem('supported','kept');document.body.insertAdjacentHTML('beforeend','<input type=range><input type=color><input type=date value=invalid>');true"); err != nil {
		t.Fatal(err)
	}
	awaitReturnFixtureIdle(t, s)
	lease, err := s.QuiesceStorage()
	if err != nil {
		t.Fatal("unchanged frames with supported storage refused", err)
	}
	if err := lease.Resume(); err != nil {
		t.Fatal(err)
	}
	if value, err := tab.Evaluate("localStorage.getItem('supported')"); err != nil || value != "\"kept\"" {
		t.Fatal("supported source state lost", value, err)
	}
}

// A late favicon is legitimate network activity, independent of the condition
// under test. Require stable native idle after seeding, without clearing it.
func awaitReturnFixtureIdle(t *testing.T, s *Session) {
	t.Helper()
	var quiet time.Time
	for until := time.Now().Add(20 * time.Second); time.Now().Before(until); {
		if s.PendingRequests() == 0 {
			if quiet.IsZero() {
				quiet = time.Now()
			}
			if time.Since(quiet) >= 250*time.Millisecond {
				return
			}
		} else {
			quiet = time.Time{}
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("owned frame requests did not settle: pending=%d", s.PendingRequests())
}
