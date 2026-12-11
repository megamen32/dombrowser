package engine

import (
	"context"
	"encoding/json"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/chromedp/cdproto"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
	"github.com/chromedp/chromedp/remote"
)

// Explicit acknowledgement-loss fault injection. The native controller really
// restarts; only its successful CDP reply is replaced once. This is not a claim
// that Chrome itself returns this artificial error.
type recorderResumeAckTransport struct {
	chromedp.Transport
	mu          sync.Mutex
	armed       bool
	pending     bool
	id          int64
	sid         target.SessionID
	injected    bool
	nativeState recorderControlState
	objectID    string // optional exact retained controller selected by a test
}

func (w *recorderResumeAckTransport) SetDebugf(logf func(string, ...any)) {
	if inner, ok := w.Transport.(interface{ SetDebugf(func(string, ...any)) }); ok {
		inner.SetDebugf(logf)
	}
}
func (w *recorderResumeAckTransport) Write(ctx context.Context, m *cdproto.Message) error {
	w.mu.Lock()
	if w.armed && m.Method == "Runtime.callFunctionOn" {
		var params struct {
			ObjectID  string `json:"objectId"`
			Arguments []struct {
				Value string `json:"value"`
			} `json:"arguments"`
		}
		if json.Unmarshal(m.Params, &params) == nil && len(params.Arguments) == 1 && params.Arguments[0].Value == "resume" && (w.objectID == "" || w.objectID == params.ObjectID) {
			w.armed = false
			w.pending = true
			w.id = m.ID
			w.sid = m.SessionID
		}
	}
	w.mu.Unlock()
	return w.Transport.Write(ctx, m)
}
func (w *recorderResumeAckTransport) Read(ctx context.Context, m *cdproto.Message) error {
	if err := w.Transport.Read(ctx, m); err != nil {
		return err
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.pending && m.ID == w.id && m.SessionID == w.sid {
		w.pending = false
		if m.Error == nil {
			var response struct {
				Result struct {
					Value recorderControlState `json:"value"`
				} `json:"result"`
			}
			if json.Unmarshal(m.Result, &response) == nil && response.Result.Value.SameDocument && !response.Result.Value.Paused && (!response.Result.Value.Owned || response.Result.Value.Running || response.Result.Value.Ready == "loading") {
				w.nativeState = response.Result.Value
				w.injected = true
				m.Result = nil
				m.Error = &cdproto.Error{Code: -32000, Message: "test lost acknowledgement after native recorder restart"}
			}
		}
	}
	return nil
}

func recorderResumeAckFixture(t *testing.T) (*Session, *Tab, *recorderResumeAckTransport) {
	t.Helper()
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	recorder, err := os.ReadFile("../engine/node_modules/rrweb/dist/rrweb.umd.min.cjs")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	t.Cleanup(cancel)
	e, err := New(ctx, chrome, []byte("<!doctype html><title>Recorder rollback</title><h1 id='source'>Original source</h1>"), 1, 1, WithRecorder(recorder))
	if err != nil {
		t.Fatal(err)
	}
	transport := &recorderResumeAckTransport{}
	var wire *bootstrapTransport
	opts := append([]chromedp.ExecAllocatorOption{}, chromedp.DefaultExecAllocatorOptions[:]...)
	opts = append(opts, chromedp.ExecPath(chrome), chromedp.Flag("no-sandbox", false),
		chromedp.Flag("proxy-server", proxy), chromedp.Flag("proxy-bypass-list", "<-loopback>"),
		chromedp.WithDialer(func(ctx context.Context, address string) (chromedp.Transport, error) {
			connection, err := remote.DialContext(ctx, address)
			if err != nil {
				return nil, err
			}
			transport.Transport = connection
			wire = newBootstrapTransport(transport)
			return wire, nil
		}))
	alloc, stopAlloc := chromedp.NewExecAllocator(ctx, opts...)
	root, stopRoot := chromedp.NewContext(alloc)
	t.Cleanup(func() { stopRoot(); stopAlloc() })
	if err := chromedp.Do(root); err != nil {
		t.Fatal(err)
	}
	e.root, e.bootstrap = root, wire
	e.stop = func() { stopRoot(); stopAlloc() }
	if err := e.startTargetGuard(); err != nil {
		t.Fatal(err)
	}
	e.running.Store(&browserGeneration{ctx: root})
	t.Cleanup(e.Close)
	s, err := e.OpenWithState(false, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	tab, err := s.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	if err := tab.Navigate(FixtureURL); err != nil {
		t.Fatal(err)
	}
	return s, tab, transport
}

func TestStorageReturnRecorderLostResumeAckLive(t *testing.T) {
	s, tab, transport := recorderResumeAckFixture(t)
	awaitReturnFixtureIdle(t, s)
	source := `globalThis.__ackHeap={value:'kept'};globalThis.__ackHeapOriginal=__ackHeap;globalThis.__ackNode=document.querySelector('h1');globalThis.__ackGuest=()=>localStorage.setItem('ack-late','lost');window.addEventListener('pagehide',__ackGuest);true`
	if _, err := tab.Evaluate(source); err != nil {
		t.Fatal(err)
	}
	transport.mu.Lock()
	transport.armed = true
	transport.mu.Unlock()
	lease, err := s.QuiesceStorage()
	if err == nil || lease == nil {
		t.Fatalf("incomplete rollback did not return the same retained lease: lease=%v error=%v", lease, err)
	}
	defer lease.Resume()
	transport.mu.Lock()
	injected, native := transport.injected, transport.nativeState
	transport.mu.Unlock()
	if !injected || !native.Running || native.Paused {
		t.Fatal("native restart acknowledgement fault was not exercised", injected, native)
	}
	if !lease.resumePending || len(lease.recorders) == 0 || len(lease.recorderTargets) == 0 {
		t.Fatal("incomplete rollback lost exact native controller handles")
	}
	if !s.Alive() {
		t.Fatal("uncertain rollback destroyed source")
	}
	if value, err := tab.Evaluate(`__ackHeap===__ackHeapOriginal&&document.querySelector('h1')===__ackNode&&localStorage.getItem('ack-late')===null`); err != nil || value != "true" {
		t.Fatal("uncertain rollback changed original DOM, heap or storage", value, err)
	}
	if value, err := tab.Evaluate("new Promise(resolve=>setTimeout(()=>resolve(true),0))"); err != nil || value != "true" {
		t.Fatal("uncertain rollback did not resume native task queue", value, err)
	}
	if _, err := tab.Evaluate("window.removeEventListener('pagehide',__ackGuest);true"); err != nil {
		t.Fatal(err)
	}
	if err := lease.Resume(); err != nil {
		t.Fatal("same retained controller retry", err)
	}
	if lease.resumePending || len(lease.recorders) != 0 || len(lease.recorderTargets) != 0 {
		t.Fatal("confirmed retry did not release native handles")
	}
	lifecycleRecorderBaseline(t, s)
	t.Log("native recorder restart completed before an injected lost ACK; exact retained source/controller retry confirmed")
}
