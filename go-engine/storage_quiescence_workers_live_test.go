package engine

import (
	"context"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/fetch"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/cdproto/serviceworker"
	"github.com/chromedp/cdproto/storage"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

type quiescenceWorkerFixture struct {
	engine            *Engine
	entered           chan struct{}
	release           chan struct{}
	enterOnce         sync.Once
	releaseOnce       sync.Once
	checkResume       atomic.Bool
	resumeInvoked     atomic.Bool
	fetchBeforeResume atomic.Bool
}

func (f *quiescenceWorkerFixture) unblock() { f.releaseOnce.Do(func() { close(f.release) }) }

func newQuiescenceWorkerFixture(t *testing.T) *quiescenceWorkerFixture {
	t.Helper()
	chrome, codecPath := os.Getenv("CHROME_BIN"), os.Getenv("STORAGE_CODEC_BUNDLE")
	if chrome == "" || codecPath == "" {
		t.Skip("set CHROME_BIN and STORAGE_CODEC_BUNDLE")
	}
	codec, err := os.ReadFile(codecPath)
	if err != nil {
		t.Fatal(err)
	}
	f := &quiescenceWorkerFixture{entered: make(chan struct{}), release: make(chan struct{})}
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		switch r.URL.Path {
		case "/":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; worker-src 'self'; img-src data:")
			fmt.Fprint(w, "<!doctype html><link rel=icon href=data:,><title>Owned worker source</title><script>localStorage.setItem('worker-source','kept');globalThis.workerTicks=0;setInterval(()=>workerTicks++,5)</script><p>Owned worker source</p>")
		case "/service-worker.js", "/held-worker.js":
			if r.URL.Path == "/held-worker.js" {
				if f.checkResume.Load() && !f.resumeInvoked.Load() {
					f.fetchBeforeResume.Store(true)
				}
				f.enterOnce.Do(func() { close(f.entered) })
				select {
				case <-f.release:
				case <-r.Context().Done():
					return
				}
				w.Header().Set("Set-Cookie", "worker-script=kept; Path=/; Secure; HttpOnly; SameSite=Lax")
			}
			w.Header().Set("Content-Type", "text/javascript")
			fmt.Fprint(w, "self.addEventListener('install',e=>e.waitUntil(self.skipWaiting()));self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));")
		case "/shared-worker.js", "/held-shared-worker.js":
			if r.URL.Path == "/held-shared-worker.js" {
				if f.checkResume.Load() && !f.resumeInvoked.Load() {
					f.fetchBeforeResume.Store(true)
				}
				f.enterOnce.Do(func() { close(f.entered) })
				select {
				case <-f.release:
				case <-r.Context().Done():
					return
				}
				w.Header().Set("Set-Cookie", "worker-script=kept; Path=/; Secure; HttpOnly; SameSite=Lax")
			}
			w.Header().Set("Content-Type", "text/javascript")
			fmt.Fprint(w, "self.onconnect=e=>{const p=e.ports[0];p.start();p.onmessage=e=>p.postMessage(e.data);p.postMessage('ready')}")
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(upstream.Close)
	spki, err := x509.MarshalPKIXPublicKey(upstream.Certificate().PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(spki)
	wrapper := filepath.Join(t.TempDir(), "owned-worker-chrome")
	quoted := "'" + strings.ReplaceAll(chrome, "'", "'\\''") + "'"
	if err := os.WriteFile(wrapper, []byte("#!/bin/sh\nexec "+quoted+" --ignore-certificate-errors-spki-list="+base64.StdEncoding.EncodeToString(digest[:])+" \"$@\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	t.Cleanup(cancel)
	f.engine, err = New(ctx, wrapper, []byte(fixture), 3, 2, WithPublicWeb(), WithStorageCodec(codec))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(f.engine.Close)
	t.Cleanup(f.unblock)
	f.engine.webProxy.lookup = func(_ context.Context, _, host string) ([]netip.Addr, error) {
		if host != "worker.example.com." {
			return nil, errProtected
		}
		return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
	}
	f.engine.webProxy.dialTCP = func(ctx context.Context, _, address string) (net.Conn, error) {
		if address != "93.184.216.34:443" {
			return nil, errProtected
		}
		return (&net.Dialer{}).DialContext(ctx, "tcp", strings.TrimPrefix(upstream.URL, "https://"))
	}
	return f
}

func quiescenceWorkerPage(t *testing.T, e *Engine) (*Session, *Tab) {
	t.Helper()
	s, err := e.OpenPublic()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	tab, err := s.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	if err = tab.Navigate("https://worker.example.com/"); err != nil {
		t.Fatal(err)
	}
	return s, tab
}

func quiescenceWorkerEval(t *testing.T, tab *Tab, expression string) json.RawMessage {
	t.Helper()
	value, err := tab.Evaluate(expression)
	if err != nil {
		t.Fatal(err)
	}
	return json.RawMessage(value)
}

func quiescenceWorkerCount(t *testing.T, s *Session, kind string) int {
	t.Helper()
	ctx, cancel := context.WithTimeout(s.root, 5*time.Second)
	defer cancel()
	result, err := cdp.Call(ctx, chromedp.FromContext(s.root).Browser, target.GetTargets, target.GetTargetsParams{})
	if err != nil {
		t.Fatal(err)
	}
	count := 0
	for _, info := range result.TargetInfos {
		if info.BrowserContextID == s.id && info.Type == kind {
			count++
		}
	}
	return count
}

func awaitQuiescenceWorkerCount(t *testing.T, s *Session, kind string, want int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		got := quiescenceWorkerCount(t, s, kind)
		if got == want {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("owned %s targets=%d, want %d", kind, got, want)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func startQuiescenceWorker(t *testing.T, tab *Tab, kind string) {
	t.Helper()
	code := "(async()=>{await navigator.serviceWorker.register('/service-worker.js');globalThis.workerRegistration=await navigator.serviceWorker.ready;const worker=workerRegistration.active;if(!worker)throw Error('No active service worker');await new Promise((resolve,reject)=>{const check=()=>{if(worker.state==='activated'){worker.removeEventListener('statechange',check);resolve()}else if(worker.state==='redundant'){worker.removeEventListener('statechange',check);reject(Error('Service worker became redundant'))}};worker.addEventListener('statechange',check);check()});return true})()"
	if kind == "shared_worker" {
		code = "new Promise((resolve,reject)=>{globalThis.ownedSharedWorker=new SharedWorker('/shared-worker.js');ownedSharedWorker.onerror=()=>reject(Error('Shared worker failed'));ownedSharedWorker.port.onmessage=e=>resolve(e.data==='ready');ownedSharedWorker.port.start()})"
	}
	if value := quiescenceWorkerEval(t, tab, code); string(value) != "true" {
		t.Fatalf("actual %s did not become ready: %s", kind, value)
	}
	awaitQuiescenceWorkerCount(t, tab.session, kind, 1)
}

func showQuiescenceWorkerPage(t *testing.T, tab *Tab) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(tab.ctx, 5*time.Second)
	defer cancel()
	if _, err := cdp.Call(ctx, chromedp.FromContext(tab.ctx).Target, page.BringToFront, cdp.Empty{}); err != nil {
		t.Fatal(err)
	}
	return awaitQuiescenceWorkerVisibility(t, tab, "\"visible\"")
}

func awaitQuiescenceWorkerVisibility(t *testing.T, tab *Tab, expected string) string {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		value := string(quiescenceWorkerEval(t, tab, "document.visibilityState"))
		if value == expected {
			return value
		}
		if time.Now().After(deadline) {
			t.Fatalf("owned source visibility=%s, want %s", value, expected)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func assertQuiescenceWorkerSource(t *testing.T, s *Session, tab *Tab, visibility string) {
	t.Helper()
	if !s.Alive() {
		t.Fatal("worker refusal closed the original browser context")
	}
	if got := quiescenceWorkerEval(t, tab, "new Promise(resolve=>{const before=workerTicks;setTimeout(()=>resolve(workerTicks>=before&&localStorage.getItem('worker-source')==='kept'),10)})"); string(got) != "true" {
		t.Fatalf("source storage or callbacks did not survive refusal: %s", got)
	}
	awaitQuiescenceWorkerVisibility(t, tab, visibility)
}

func assertQuiescenceWorkerRefusal(t *testing.T, s *Session, tab *Tab) {
	t.Helper()
	visibility := showQuiescenceWorkerPage(t, tab)
	lease, err := s.QuiesceStorage()
	if lease != nil {
		if resumeErr := lease.Resume(); resumeErr != nil {
			t.Fatal(resumeErr)
		}
	}
	if err == nil {
		t.Fatal("source with an independent worker or registration was accepted for storage return")
	}
	assertQuiescenceWorkerSource(t, s, tab, visibility)
}

func assertQuiescenceWorkerCookie(t *testing.T, s *Session) {
	t.Helper()
	ctx, cancel := context.WithTimeout(s.root, 5*time.Second)
	defer cancel()
	result, err := cdp.Call(ctx, chromedp.FromContext(s.root).Browser, storage.GetCookies, storage.GetCookiesParams{BrowserContextID: s.id})
	if err != nil {
		t.Fatal(err)
	}
	for _, cookie := range result.Cookies {
		if cookie.Name == "worker-script" && cookie.Value == "kept" && cookie.Domain == "worker.example.com" && cookie.HTTPOnly && cookie.Secure {
			return
		}
	}
	t.Fatal("resumed worker registration lost its script-response cookie")
}

func TestStorageQuiescenceWorkerContextIsolationLive(t *testing.T) {
	for _, kind := range []string{"service_worker", "shared_worker"} {
		t.Run(kind, func(t *testing.T) {
			f := newQuiescenceWorkerFixture(t)
			foreign, other := quiescenceWorkerPage(t, f.engine)
			startQuiescenceWorker(t, other, kind)
			own, tab := quiescenceWorkerPage(t, f.engine)
			if quiescenceWorkerCount(t, own, kind) != 0 {
				t.Fatal("foreign worker was attributed to the owned context")
			}
			lease, err := own.QuiesceStorage()
			if err != nil {
				t.Fatalf("another context's %s blocked this source: %v", kind, err)
			}
			if lease == nil {
				t.Fatal("successful quiescence did not return a lease")
			}
			// A new worker with the same URL in another native context must
			// fetch and run while the owned source's lease remains held.
			laterForeign, laterTab := quiescenceWorkerPage(t, f.engine)
			startQuiescenceWorker(t, laterTab, kind)
			if quiescenceWorkerCount(t, laterForeign, kind) != 1 {
				t.Fatal("another context's new worker was blocked by the owned lease")
			}
			if err := lease.Resume(); err != nil {
				t.Fatal(err)
			}
			if !foreign.Alive() || quiescenceWorkerCount(t, foreign, kind) != 1 {
				t.Fatal("foreign worker was changed by another context's lease")
			}
			startQuiescenceWorker(t, tab, kind)
			assertQuiescenceWorkerRefusal(t, own, tab)
		})
	}
}

func TestStorageQuiescenceDormantRegistrationLive(t *testing.T) {
	f := newQuiescenceWorkerFixture(t)
	s, tab := quiescenceWorkerPage(t, f.engine)
	startQuiescenceWorker(t, tab, "service_worker")
	ctx, cancel := context.WithTimeout(tab.ctx, 5*time.Second)
	defer cancel()
	client := chromedp.FromContext(tab.ctx).Target
	if _, err := cdp.Call(ctx, client, serviceworker.Enable, cdp.Empty{}); err != nil {
		t.Fatal(err)
	}
	// This dedicated test browser contains only the owned context.
	if _, err := cdp.Call(ctx, client, serviceworker.StopAllWorkers, cdp.Empty{}); err != nil {
		t.Fatal(err)
	}
	awaitQuiescenceWorkerCount(t, s, "service_worker", 0)
	if value := quiescenceWorkerEval(t, tab, "navigator.serviceWorker.getRegistrations().then(v=>v.length)"); string(value) != "1" {
		t.Fatalf("native dormant registration was not retained: %s", value)
	}
	assertQuiescenceWorkerRefusal(t, s, tab)
	if value := quiescenceWorkerEval(t, tab, "navigator.serviceWorker.getRegistrations().then(v=>v.length)"); string(value) != "1" {
		t.Fatal("refusal destructively removed a registration")
	}
}

func TestStorageQuiescencePendingRegistrationAtFreezeLive(t *testing.T) {
	f := newQuiescenceWorkerFixture(t)
	defer f.unblock()
	s, tab := quiescenceWorkerPage(t, f.engine)
	visibility := showQuiescenceWorkerPage(t, tab)
	quiescenceWorkerEval(t, tab, "document.addEventListener('freeze',()=>{globalThis.freezeWorkerRegistration=navigator.serviceWorker.register('/held-worker.js').then(()=>navigator.serviceWorker.ready).then(()=>{localStorage.setItem('registered-after-refusal','kept');return true})},{once:true});true")
	type result struct {
		lease *StorageQuiescence
		err   error
	}
	done := make(chan result, 1)
	go func() { lease, err := s.QuiesceStorage(); done <- result{lease, err} }()
	var outcome result
	received := false
	select {
	case <-f.entered:
	case outcome = <-done:
		received = true
		select {
		case <-f.entered:
		case <-time.After(5 * time.Second):
			if outcome.lease != nil {
				_ = outcome.lease.Resume()
			}
			t.Fatalf("freeze-handler registration did not reach its held native script request: %v", outcome.err)
		}
	case <-time.After(8 * time.Second):
		t.Fatal("freeze-handler registration did not reach its held native script request")
	}
	t.Logf("owned active worker targets while registration script is held: %d", quiescenceWorkerCount(t, s, "service_worker"))
	if !received {
		select {
		case outcome = <-done:
		case <-time.After(8 * time.Second):
			t.Fatal("quiescence did not decide while the worker script was held")
		}
	}
	if outcome.lease != nil {
		if err := outcome.lease.Resume(); err != nil {
			t.Fatal(err)
		}
	}
	f.unblock()
	if value := quiescenceWorkerEval(t, tab, "globalThis.freezeWorkerRegistration"); string(value) != "true" {
		t.Fatalf("source's pending registration was lost: %s", value)
	}
	assertQuiescenceWorkerCookie(t, s)
	if outcome.err == nil {
		t.Fatal("quiescence accepted a source whose freeze handler had an unfinished independent worker registration")
	}
	assertQuiescenceWorkerSource(t, s, tab, visibility)
	if value := quiescenceWorkerEval(t, tab, "localStorage.getItem('registered-after-refusal')"); string(value) != "\"kept\"" {
		t.Fatal("refusal lost the source's later committed state")
	}
}

// The CDP call deliberately bypasses the website's frozen task queue. The native
// startup admission event must still hold the service worker before its initial
// script fetch; an event-only worker enumeration cannot provide this guarantee.
func TestStorageQuiescenceHeldLeaseBlocksWorkerScriptLive(t *testing.T) {
	for _, kind := range []string{"service_worker", "shared_worker"} {
		for _, initiator := range []string{"page", "noopener"} {
			t.Run(kind+"/"+initiator, func(t *testing.T) {
				testStorageHeldWorkerStartup(t, kind, initiator, false)
			})
		}
	}
}

// This fault injection removes only the engine's startup bookkeeping while a
// real browser Fetch remains paused. It does not claim that a real Chrome
// TargetDestroyed event always leaves the underlying worker or request alive.
func TestStorageStartupFetchSurvivesTargetBookkeepingLive(t *testing.T) {
	testStorageHeldWorkerStartup(t, "shared_worker", "page", true)
}

func testStorageHeldWorkerStartup(t *testing.T, kind, initiator string, loseStartup bool) {
	f := newQuiescenceWorkerFixture(t)
	defer f.unblock()
	s, tab := quiescenceWorkerPage(t, f.engine)
	if initiator == "noopener" {
		quiescenceWorkerEval(t, tab, "(()=>{const a=document.createElement('a');a.id='worker-popup';a.href=location.href;a.target='_blank';a.rel='noopener';a.textContent='Open worker source';document.body.appendChild(a);return true})()")
		if err := tab.Click("#worker-popup"); err != nil {
			t.Fatal(err)
		}
		opener := tab
		popupWait(t, "worker noopener was not adopted", func() bool {
			for _, candidate := range s.Tabs() {
				if candidate != opener {
					tab = candidate
					return true
				}
			}
			return false
		})
		if tab.bootstrap == nil {
			t.Fatal("worker source did not retain the native noopener control session")
		}
		popupWait(t, "worker noopener source did not load", func() bool {
			value, err := tab.Evaluate("window.opener===null&&typeof workerTicks==='number'")
			return err == nil && value == "true" && s.PendingRequests() == 0
		})
	}
	visibility := showQuiescenceWorkerPage(t, tab)
	waiting := make(chan target.ID, 1)
	paused := make(chan *fetch.EventRequestPaused, 1)
	listenCtx, stopListening := context.WithCancel(s.root)
	defer stopListening()
	if err := chromedp.ListenBrowser(listenCtx, func(event any) {
		switch event := event.(type) {
		case *target.EventAttachedToTarget:
			if event.TargetInfo == nil || !event.WaitingForDebugger ||
				event.TargetInfo.BrowserContextID != s.id || event.TargetInfo.Type != kind {
				return
			}
			select {
			case waiting <- event.TargetInfo.TargetID:
			default:
			}
		case *fetch.EventRequestPaused:
			// This is an independent observer of the native browser event.
			// Runtime ownership must still use the target/context, never this URL.
			if event.Request == nil || (event.Request.URL != "https://worker.example.com/held-worker.js" &&
				event.Request.URL != "https://worker.example.com/held-shared-worker.js") {
				return
			}
			select {
			case paused <- event:
			default:
			}
		}
	}); err != nil {
		t.Fatal(err)
	}
	lease, err := s.QuiesceStorage()
	if err != nil || lease == nil {
		t.Fatalf("idle source lease failed: %v", err)
	}
	defer func() {
		f.resumeInvoked.Store(true)
		_ = lease.Resume()
	}()
	f.checkResume.Store(true)
	ctx, cancel := context.WithTimeout(tab.ctx, 5*time.Second)
	yes := true
	expression := "(globalThis.leaseWorkerRegistration=navigator.serviceWorker.register('/held-worker.js').then(()=>navigator.serviceWorker.ready).then(()=>{localStorage.setItem('registered-after-resume','kept');return true}),true)"
	if kind == "shared_worker" {
		expression = "(globalThis.leaseWorkerRegistration=new Promise((resolve,reject)=>{globalThis.leaseSharedWorker=new SharedWorker('/held-shared-worker.js');leaseSharedWorker.onerror=()=>reject(Error('Shared worker failed'));leaseSharedWorker.port.onmessage=e=>{if(e.data==='ready'){localStorage.setItem('registered-after-resume','kept');resolve(true)}};leaseSharedWorker.port.start()}),true)"
	}
	value, err := cdp.Call(ctx, chromedp.FromContext(tab.ctx).Target, runtime.Evaluate, runtime.EvaluateParams{
		Expression:    expression,
		ReturnByValue: &yes,
	})
	cancel()
	if err != nil || value.ExceptionDetails != nil || value.Result == nil || string(value.Result.Value) != "true" {
		t.Fatalf("owned CDP did not initiate native registration: result=%+v error=%v", value, err)
	}
	var workerID target.ID
	select {
	case workerID = <-waiting:
	case <-f.entered:
		t.Fatal("worker script reached upstream before an explicit lease Resume")
	case <-time.After(5 * time.Second):
		t.Fatal("native worker startup did not reach waitingForDebugger admission")
	}
	var request *fetch.EventRequestPaused
	select {
	case request = <-paused:
	case <-f.entered:
		t.Fatal("native waiting event did not fence the initial worker script fetch")
	case <-time.After(5 * time.Second):
		t.Fatal("initial worker GET did not reach native browser Fetch admission")
	}
	tab.frames.mu.Lock()
	sourceFrame, sourceTarget := tab.frames.mainID, tab.frames.main.id
	tab.frames.mu.Unlock()
	s.pages.mu.Lock()
	var nativeInfo *target.Info
	parents := map[target.SessionID]target.ID{}
	if start := s.pages.startups[workerID]; start != nil {
		nativeInfo = start.event.TargetInfo
		for id, session := range start.sessions {
			if session.parent != nil {
				parents[id] = session.parent.id
			} else {
				parents[id] = ""
			}
		}
	}
	s.pages.mu.Unlock()
	infoJSON, _ := json.Marshal(nativeInfo)
	t.Logf("native worker Fetch: type=%s frame=%s target=%s request=%s network=%s context=%s sourceFrame=%s sourceTarget=%s",
		request.ResourceType, request.FrameID, workerID, request.RequestID, request.NetworkID, s.id, sourceFrame, sourceTarget)
	t.Logf("native worker TargetInfo=%s pauseParents=%v", infoJSON, parents)
	boundToWorker := target.ID(request.FrameID) == workerID
	if kind == "shared_worker" {
		boundToWorker = target.ID(request.NetworkID) == workerID && request.FrameID == sourceFrame
	}
	if !boundToWorker || request.Request.Method != "GET" {
		t.Fatal("initial GET was not bound to the exact native worker target")
	}
	if f.fetchBeforeResume.Load() {
		t.Fatal("native waiting event did not fence the initial worker script fetch")
	}
	select {
	case <-f.entered:
		t.Fatal("paused worker script reached upstream while the lease was held")
	case <-time.After(100 * time.Millisecond):
		// Give a wrongly released browser-side URLLoader time to reach the
		// owned upstream. Checking only the current channel state can miss it.
	}
	s.pages.mu.Lock()
	pausedRequests := len(lease.startup.requests)
	requestHeld := lease.startup.requests[request.RequestID]
	start := s.pages.startups[workerID]
	owned := start != nil && start.held == lease.startup && start.event.TargetInfo.BrowserContextID == s.id
	s.pages.mu.Unlock()
	if !requestHeld || !owned {
		t.Fatalf("native initial GET was not held by its exact context lease: requests=%d requestHeld=%t owned=%t", pausedRequests, requestHeld, owned)
	}
	t.Logf("native startup remains held; browser Fetch requests retained=%d", pausedRequests)
	var resumedWaiters chan struct{}
	if loseStartup {
		// Release the actual execution waiters, so autoattach cannot disguise a
		// Fetch that was wrongly released or forgotten. The browser request
		// must remain paused independently of this startup entry.
		s.pages.mu.Lock()
		waiters := make([]*storageStartupSession, 0, len(start.sessions))
		for _, waiter := range start.sessions {
			waiters = append(waiters, waiter)
		}
		s.pages.mu.Unlock()
		if len(waiters) == 0 {
			t.Fatal("native worker has no original startup pause session")
		}
		resumedWaiters = make(chan struct{}, len(waiters))
		for _, waiter := range waiters {
			go func(waiter *storageStartupSession) {
				s.pages.resumeWorkerStartup(waiter)
				resumedWaiters <- struct{}{}
			}(waiter)
		}
		s.pages.forgetStartup(workerID, start)
		s.pages.mu.Lock()
		forgotten := s.pages.startups[workerID] == nil
		retained := lease.startup.requests[request.RequestID]
		s.pages.mu.Unlock()
		if !forgotten || !retained {
			t.Fatalf("bookkeeping loss discarded the real paused Fetch: forgotten=%t retained=%t", forgotten, retained)
		}
		select {
		case <-f.entered:
			t.Fatal("bookkeeping loss released the real worker GET before lease Resume")
		case <-time.After(100 * time.Millisecond):
		}
		t.Log("real Fetch request remains lease-owned after startup bookkeeping loss")
	}
	f.resumeInvoked.Store(true)
	if err := lease.Resume(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-f.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("Resume did not release the pending native worker script fetch")
	}
	if f.fetchBeforeResume.Load() {
		t.Fatal("worker script was fetched before Resume was invoked")
	}
	f.unblock()
	if value := quiescenceWorkerEval(t, tab, "globalThis.leaseWorkerRegistration"); string(value) != "true" {
		t.Fatalf("resumed native registration failed: %s", value)
	}
	assertQuiescenceWorkerCookie(t, s)
	assertQuiescenceWorkerSource(t, s, tab, visibility)
	if value := quiescenceWorkerEval(t, tab, "localStorage.getItem('registered-after-resume')"); string(value) != "\"kept\"" {
		t.Fatal("resumed worker startup lost its later committed state")
	}
	if resumedWaiters != nil {
		for i := 0; i < cap(resumedWaiters); i++ {
			select {
			case <-resumedWaiters:
			case <-time.After(5 * time.Second):
				t.Fatal("original native startup pause session did not finish resuming")
			}
		}
	}
}

// SharedWorker has a different native fetch path from ServiceWorker. A pending
// shared script must invalidate the transfer even if that fetch is not paused
// by waitForDebugger; failure must retain the response cookie and original page.
func TestStorageQuiescencePendingSharedWorkerAtFreezeLive(t *testing.T) {
	f := newQuiescenceWorkerFixture(t)
	defer f.unblock()
	s, tab := quiescenceWorkerPage(t, f.engine)
	visibility := showQuiescenceWorkerPage(t, tab)
	quiescenceWorkerEval(t, tab, "document.addEventListener('freeze',()=>{globalThis.freezeSharedWorkerReady=new Promise((resolve,reject)=>{globalThis.freezeSharedWorker=new SharedWorker('/held-shared-worker.js');freezeSharedWorker.onerror=()=>reject(Error('Shared worker failed'));freezeSharedWorker.port.onmessage=e=>{if(e.data==='ready'){localStorage.setItem('shared-after-refusal','kept');resolve(true)}};freezeSharedWorker.port.start()})},{once:true});true")
	type result struct {
		lease *StorageQuiescence
		err   error
	}
	done := make(chan result, 1)
	go func() { lease, err := s.QuiesceStorage(); done <- result{lease, err} }()
	var outcome result
	received := false
	select {
	case <-f.entered:
	case outcome = <-done:
		received = true
		select {
		case <-f.entered:
		case <-time.After(5 * time.Second):
			if outcome.lease != nil {
				_ = outcome.lease.Resume()
			}
			t.Fatalf("freeze-handler shared worker did not reach its held native script request: %v", outcome.err)
		}
	case <-time.After(8 * time.Second):
		t.Fatal("freeze-handler shared worker did not reach its held native script request")
	}
	t.Logf("owned active shared-worker targets while script is held: %d", quiescenceWorkerCount(t, s, "shared_worker"))
	if !received {
		select {
		case outcome = <-done:
		case <-time.After(8 * time.Second):
			t.Fatal("quiescence did not decide while the shared-worker script was held")
		}
	}
	if outcome.lease != nil {
		if err := outcome.lease.Resume(); err != nil {
			t.Fatal(err)
		}
	}
	f.unblock()
	if value := quiescenceWorkerEval(t, tab, "globalThis.freezeSharedWorkerReady"); string(value) != "true" {
		t.Fatalf("source's pending shared worker was lost: %s", value)
	}
	assertQuiescenceWorkerCookie(t, s)
	if outcome.err == nil {
		t.Fatal("quiescence accepted a source whose freeze handler had an unfinished shared worker")
	}
	assertQuiescenceWorkerSource(t, s, tab, visibility)
	if value := quiescenceWorkerEval(t, tab, "localStorage.getItem('shared-after-refusal')"); string(value) != "\"kept\"" {
		t.Fatal("shared-worker refusal lost the source's later committed state")
	}
}
