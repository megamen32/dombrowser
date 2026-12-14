package engine

import (
	"context"
	"encoding/json"
	"sync"
	"testing"
	"time"

	"github.com/chromedp/cdproto"
	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/fetch"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
	"github.com/chromedp/chromedp/remote"
)

// These are explicit transport fault injections, not errors claimed to be
// emitted by Chrome. The first leaves the real Fetch paused; the second replaces
// a native successful continuation reply after Chrome has acted.
type startupContinueFaultTransport struct {
	chromedp.Transport
	mu                 sync.Mutex
	request            fetch.RequestID
	mode               string
	armed              bool
	pending            bool
	id                 int64
	sid                target.SessionID
	attempts           int
	injected           bool
	nativeAcknowledged bool
	rejectFreeze       bool
	rejectedFreeze     bool
}

func (w *startupContinueFaultTransport) SetDebugf(logf func(string, ...any)) {
	if inner, ok := w.Transport.(interface{ SetDebugf(func(string, ...any)) }); ok {
		inner.SetDebugf(logf)
	}
}

func (w *startupContinueFaultTransport) Write(ctx context.Context, m *cdproto.Message) error {
	w.mu.Lock()
	substitute := false
	rejectFreeze := false
	if w.rejectFreeze && m.Method == "Page.setWebLifecycleState" {
		var params struct {
			State string `json:"state"`
		}
		if json.Unmarshal(m.Params, &params) == nil && params.State == "frozen" {
			w.rejectFreeze = false
			w.rejectedFreeze = true
			rejectFreeze = true
		}
	}
	if m.Method == "Fetch.continueRequest" {
		var params struct {
			RequestID fetch.RequestID `json:"requestId"`
		}
		if json.Unmarshal(m.Params, &params) == nil && params.RequestID == w.request {
			w.attempts++
			if w.armed {
				w.armed = false
				w.pending = true
				w.id = m.ID
				w.sid = m.SessionID
				substitute = w.mode == "pre_send_failure"
			}
		}
	}
	w.mu.Unlock()
	if rejectFreeze {
		replacement := *m
		// Chrome itself rejects this invalid state before lifecycle mutation.
		replacement.Params = []byte(`{"state":"test-native-rejected-freeze"}`)
		return w.Transport.Write(ctx, &replacement)
	}
	if substitute {
		replacement := *m
		replacement.Method = "Browser.getVersion"
		replacement.Params = []byte("{}")
		return w.Transport.Write(ctx, &replacement)
	}
	return w.Transport.Write(ctx, m)
}

func (w *startupContinueFaultTransport) Read(ctx context.Context, m *cdproto.Message) error {
	if err := w.Transport.Read(ctx, m); err != nil {
		return err
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.pending && m.ID == w.id && m.SessionID == w.sid {
		w.pending = false
		if m.Error == nil {
			w.injected = true
			w.nativeAcknowledged = w.mode == "lost_ack"
			m.Result = nil
			m.Error = &cdproto.Error{Code: -32000, Message: "test continuation " + w.mode}
		}
	}
	return nil
}

func startupContinueFaultFixture(t *testing.T) (*quiescenceWorkerFixture, *startupContinueFaultTransport) {
	t.Helper()
	f := newQuiescenceWorkerFixture(t)
	e := f.engine
	transport := &startupContinueFaultTransport{}
	var wire *bootstrapTransport
	opts := append([]chromedp.ExecAllocatorOption{}, chromedp.DefaultExecAllocatorOptions[:]...)
	opts = append(opts, chromedp.ExecPath(e.chrome),
		chromedp.Flag("no-sandbox", false),
		chromedp.Flag("disable-popup-blocking", false),
		chromedp.Flag("proxy-server", proxy),
		chromedp.Flag("proxy-bypass-list", "<-loopback>"),
		chromedp.Flag("disable-quic", true),
		chromedp.Flag("force-webrtc-ip-handling-policy", "disable_non_proxied_udp"),
		chromedp.Flag("remote-debugging-address", "127.0.0.1"),
		chromedp.WithDialer(func(ctx context.Context, address string) (chromedp.Transport, error) {
			connection, err := remote.DialContext(ctx, address)
			if err != nil {
				return nil, err
			}
			transport.Transport = connection
			wire = newBootstrapTransport(transport)
			return wire, nil
		}))
	alloc, stopAlloc := chromedp.NewExecAllocator(e.parent, opts...)
	root, stopRoot := chromedp.NewContext(alloc)
	stop := func() { stopRoot(); stopAlloc() }
	if err := initializeWithDeadline(root, stopRoot, func() error { return chromedp.Do(root) }); err != nil {
		stop()
		t.Fatal(err)
	}
	e.root, e.stop, e.bootstrap = root, stop, wire
	if err := e.startTargetGuard(); err != nil {
		stop()
		t.Fatal(err)
	}
	e.running.Store(&browserGeneration{ctx: root})
	return f, transport
}

func TestStorageStartupRollbackContinuationACKLive(t *testing.T) {
	for _, mode := range []string{"pre_send_failure", "lost_ack"} {
		t.Run(mode, func(t *testing.T) {
			f, transport := startupContinueFaultFixture(t)
			defer f.unblock()
			s, tab := quiescenceWorkerPage(t, f.engine)
			visibility := showQuiescenceWorkerPage(t, tab)
			seed := "(()=>{globalThis.startupSourceDocument=document;globalThis.startupSourceHeap={value:'kept'};globalThis.startupSourceOriginal=startupSourceHeap;return true})()"
			if value := quiescenceWorkerEval(t, tab, seed); string(value) != "true" {
				t.Fatal("original source identity was not recorded", string(value))
			}
			paused := make(chan fetch.RequestID, 1)
			listenCtx, stopListening := context.WithCancel(s.root)
			defer stopListening()
			if err := chromedp.ListenBrowser(listenCtx, func(event any) {
				request, ok := event.(*fetch.EventRequestPaused)
				if !ok || request.Request == nil || request.Request.URL != "https://worker.example.com/held-shared-worker.js" {
					return
				}
				select {
				case paused <- request.RequestID:
				default:
				}
			}); err != nil {
				t.Fatal(err)
			}
			lease, err := s.QuiesceStorage()
			if err != nil || lease == nil {
				t.Fatalf("idle source lease failed: lease=%v error=%v", lease, err)
			}
			defer func() { _ = lease.Resume() }()
			before := string(quiescenceWorkerEval(t, tab, "workerTicks"))
			f.checkResume.Store(true)
			ctx, cancel := context.WithTimeout(tab.ctx, 5*time.Second)
			yes := true
			expression := "(globalThis.leaseWorkerRegistration=new Promise((resolve,reject)=>{globalThis.leaseSharedWorker=new SharedWorker('/held-shared-worker.js');leaseSharedWorker.onerror=()=>reject(Error('Shared worker failed'));leaseSharedWorker.port.onmessage=e=>{if(e.data==='ready'){localStorage.setItem('registered-after-resume','kept');resolve(true)}};leaseSharedWorker.port.start()}),true)"
			value, err := cdp.Call(ctx, chromedp.FromContext(tab.ctx).Target, runtime.Evaluate, runtime.EvaluateParams{
				Expression: expression, ReturnByValue: &yes,
			})
			cancel()
			if err != nil || value.ExceptionDetails != nil || value.Result == nil || string(value.Result.Value) != "true" {
				t.Fatalf("owned CDP did not initiate native startup: result=%+v error=%v", value, err)
			}
			var requestID fetch.RequestID
			select {
			case requestID = <-paused:
			case <-f.entered:
				t.Fatal("worker script reached upstream before lease rollback")
			case <-time.After(5 * time.Second):
				t.Fatal("native worker GET did not reach browser Fetch admission")
			}
			popupWait(t, "exact native Fetch was not lease-owned", func() bool {
				s.pages.mu.Lock()
				defer s.pages.mu.Unlock()
				return lease.startup.requests[requestID]
			})
			transport.mu.Lock()
			transport.request, transport.mode, transport.armed = requestID, mode, true
			transport.mu.Unlock()
			f.resumeInvoked.Store(true)
			if err := lease.Resume(); err == nil {
				t.Fatal("unacknowledged native continuation returned a successful rollback")
			}
			transport.mu.Lock()
			injected, acknowledged, attempts := transport.injected, transport.nativeAcknowledged, transport.attempts
			transport.mu.Unlock()
			if !injected || attempts != 1 || acknowledged != (mode == "lost_ack") {
				t.Fatalf("native fault was not exercised: injected=%t nativeACK=%t attempts=%d", injected, acknowledged, attempts)
			}
			s.pages.mu.Lock()
			retained := s.pages.storageLeases[s.id] == lease.startup && lease.startup.requests[requestID]
			s.pages.mu.Unlock()
			if !retained || !lease.resumePending || !s.Alive() {
				t.Fatalf("uncertain continuation lost its exact source/retry owner: retained=%t pending=%t alive=%t", retained, lease.resumePending, s.Alive())
			}
			if mode == "pre_send_failure" {
				select {
				case <-f.entered:
					t.Fatal("pre-send failure released the original native Fetch")
				case <-time.After(50 * time.Millisecond):
				}
			}
			if after := string(quiescenceWorkerEval(t, tab, "workerTicks")); after != before {
				t.Fatalf("uncertain rollback resumed the source task queue: before=%s after=%s", before, after)
			}
			identity := "document===startupSourceDocument&&startupSourceHeap===startupSourceOriginal&&startupSourceHeap.value==='kept'&&localStorage.getItem('worker-source')==='kept'"
			if value := quiescenceWorkerEval(t, tab, identity); string(value) != "true" {
				t.Fatal("uncertain rollback replaced source DOM, heap or storage", string(value))
			}
			if err := lease.Resume(); err != nil {
				t.Fatal("same exact native Fetch retry failed", err)
			}
			transport.mu.Lock()
			attempts = transport.attempts
			transport.mu.Unlock()
			s.pages.mu.Lock()
			released := s.pages.storageLeases[s.id] != lease.startup && len(lease.startup.requests) == 0
			s.pages.mu.Unlock()
			if attempts != 2 || lease.resumePending || !released {
				t.Fatalf("confirmed retry retained stale owner: attempts=%d pending=%t released=%t", attempts, lease.resumePending, released)
			}
			select {
			case <-f.entered:
			case <-time.After(5 * time.Second):
				t.Fatal("confirmed rollback did not release the original native worker GET")
			}
			f.unblock()
			if value := quiescenceWorkerEval(t, tab, "globalThis.leaseWorkerRegistration"); string(value) != "true" {
				t.Fatal("original native worker did not start after confirmed retry", string(value))
			}
			assertQuiescenceWorkerCookie(t, s)
			assertQuiescenceWorkerSource(t, s, tab, visibility)
			if value := quiescenceWorkerEval(t, tab, identity+"&&localStorage.getItem('registered-after-resume')==='kept'"); string(value) != "true" {
				t.Fatal("confirmed retry changed source identity or lost later worker state", string(value))
			}
			t.Logf("native %s: exact Fetch retained until confirmed retry; original worker, Document, heap, storage and task queue preserved", mode)
		})
	}
}
