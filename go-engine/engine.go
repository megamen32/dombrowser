// Package engine implements isolated Chromedp browser contexts and a bounded preview.
package engine

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/chromedp/cdproto/accessibility"
	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/fetch"
	"github.com/chromedp/cdproto/network"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

const FixtureURL = "https://demo.invalid/fixture"
const NextURL = FixtureURL + "/next"
const proxy = "http://127.0.0.1:9"
const timeout = 15 * time.Second

var ErrClosed = errors.New("browser engine or session is closed")

type Engine struct {
	contextExtension, workerURL string
	bezBrowser                  string
	traceMu                     sync.Mutex
	committedTrace              *committedTrace
	mu                          sync.Mutex
	parent                      context.Context
	chrome                      string
	browserIdle                 time.Duration
	browserStartupTimeout       time.Duration // Optional allowance for cold-start integration tests.
	idleTimer                   *time.Timer
	routeID                     string
	root                        context.Context
	running                     atomic.Pointer[browserGeneration]
	pages                       *pageGuard
	bootstrap                   *bootstrapTransport
	stop                        func()
	closed                      bool
	sessions                    map[*Session]struct{}
	maxSessions                 int
	maxTabs                     int
	helperLimit                 int
	helperCleanup               *helperCleanup
	fixtures                    map[string][]byte
	fixtureResources            map[string]FixtureResource
	recorder                    string
	allowPublic                 bool
	webProxy                    *publicProxy
	rewriter                    *resourceRewriter
	frameSource                 []byte
	frameRunner                 *resourceRewriter
	storageSource               string
	rewriteSource               []byte
	pixelGeometry               string
	nativeMedia                 bool
	mediaControlSource          string
	resourceOrigin              string
	assets                      *resourceCache
}

type Session struct {
	connection                        *sessionListener
	closeMu                           sync.Mutex // Serialize remote disposal without holding the engine lock.
	mu                                sync.Mutex
	engine                            *Engine
	id                                cdp.BrowserContextID
	root                              context.Context
	pages                             *pageGuard
	rewriter                          *resourceRewriter
	frameRunner                       *resourceRewriter
	helperCleanup                     *helperCleanup
	environment                       ClientEnvironment
	stateMu                           sync.Mutex
	origins                           map[string]struct{}
	storageScopes                     storageScopeRegistry
	storageOverflow                   bool
	firstOrigin                       string
	multipleOrigins                   bool
	tabs                              map[*Tab]struct{}
	tabsChanged                       chan struct{}
	closed                            bool
	public                            bool
	allowedOrigins                    map[string]struct{}
	sessionStorageVersion             int
	committedNetwork                  *committedNetwork
	viewerTabMu                       sync.Mutex
	viewerTabEnabled, viewerSingleTab bool
	viewerTabTargets                  map[*frameTarget]struct{}
	viewerFocusMu                     sync.Mutex
	viewerFocusedTab                  *Tab
	viewerFocusChanged                chan struct{}
}

func (s *Session) Public() bool { return s.public }

type Tab struct {
	microphoneRequests atomic.Uint64
	committedCreated   bool
	session            *Session
	rewriter           *resourceRewriter
	helperOwner        *helperOwner
	bootstrap          *popupBootstrap
	activity           tabActivity
	sessionStorage     *tabSessionStorage
	lifecycleOnce      sync.Once
	lifecycle          *tabLifecycle
	frames             *frameRegistry
	assetCapture       *resourceCapture
	ctx                context.Context
	cancel             func()
	mirror             history
	lastRefresh        time.Time
	recorderQueue      *recorderQueue
	nativeMedia        map[int64]nativeMediaReady
	resourceToken      string
	assetSlots         chan struct{}
	width, height      int64
}

type Snapshot struct {
	URL   string
	Title string
	AX    []*accessibility.Node
	JPEG  []byte
}

// New configures one lazily launched sandboxed Chrome process tree. Each
// session gets an independent incognito BrowserContext. Empty workers release
// Chromium after their idle timeout. Public browsing requires WithPublicWeb.
func New(parent context.Context, chrome string, fixture []byte, maxSessions, maxTabs int, options ...Option) (*Engine, error) {
	if chrome == "" || len(fixture) == 0 || maxSessions < 1 || maxTabs < 1 {
		return nil, errors.New("invalid engine configuration")
	}
	helperLimit, err := helperOwnerCapacity(maxSessions, maxTabs)
	if err != nil {
		return nil, err
	}
	e := &Engine{helperLimit: helperLimit, parent: parent, chrome: chrome, browserIdle: 30 * time.Second, sessions: make(map[*Session]struct{}), maxSessions: maxSessions, maxTabs: maxTabs, fixtures: map[string][]byte{FixtureURL: append([]byte(nil), fixture...)}}
	for _, option := range options {
		if err := option(e); err != nil {
			return nil, err
		}
	}
	if e.contextExtension != "" && e.bezBrowser != "" {
		return nil, errors.New("choose one BezBrowser driver")
	}
	if e.allowPublic {
		var err error
		e.webProxy, err = startPublicProxy(maxSessions)
		if err != nil {
			return nil, err
		}
		if e.bezBrowser != "" {
			data, err := os.ReadFile(filepath.Join(e.bezBrowser, "bootstrap.json"))
			if err != nil {
				e.webProxy.Close()
				return nil, err
			}
			e.webProxy.bezBridge = localBezBridge(data)
		}
	}

	return e, nil
}

func (e *Engine) Open() (*Session, error)       { return e.OpenWithState(false, nil, nil) }
func (e *Engine) OpenPublic() (*Session, error) { return e.OpenWithState(true, nil, nil) }
func WithPublicWeb() Option                     { return func(e *Engine) error { e.allowPublic = true; return nil } }
func (e *Engine) OpenWithState(public bool, state *StorageState, environment *ClientEnvironment) (*Session, error) {
	return e.openState(public, state, environment, nil)
}
func (e *Engine) openState(public bool, state *StorageState, environment *ClientEnvironment, allowed map[string]struct{}) (*Session, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.closed || e.parent.Err() != nil {
		return nil, ErrClosed
	}
	if e.root != nil && e.root.Err() != nil {
		e.stopBrowserLocked()
	}
	if len(e.sessions) >= e.maxSessions {
		return nil, errors.New("session limit reached")
	}
	if state != nil {
		if err := ValidateStorageState(*state, public); err != nil {
			return nil, err
		}
	}
	proxyURL := proxy
	if public {
		if e.webProxy == nil {
			return nil, errors.New("public web is not enabled")
		}
		if allowed == nil {
			proxyURL = e.webProxy.addr
		}
	}
	if err := e.launchLocked(proxyURL); err != nil {
		return nil, err
	}
	defer e.scheduleIdleLocked()
	ctx, cancel := context.WithTimeout(e.root, timeout)
	defer cancel()
	browser := chromedp.FromContext(e.root).Browser
	var contextID cdp.BrowserContextID
	var connection *sessionListener
	if e.bezBrowser != "" {
		contexts, err := cdp.Call(ctx, browser, target.GetBrowserContexts, cdp.Empty{})
		if err != nil || contexts.DefaultBrowserContextID == "" {
			return nil, errors.New("missing dedicated Chrome profile")
		}
		contextID = contexts.DefaultBrowserContextID
	} else {
		dispose := true
		if public && allowed == nil {
			var err error
			connection, err = e.webProxy.sessionListener()
			if err != nil {
				return nil, err
			}
			proxyURL = "http://" + connection.Addr().String()
		}
		r, err := cdp.Call(ctx, browser, target.CreateBrowserContext, target.CreateBrowserContextParams{
			DisposeOnDetach: &dispose, ProxyServer: proxyURL, ProxyBypassList: "<-loopback>",
		})
		if err != nil {
			connection.Close()
			return nil, fmt.Errorf("create browser context: %w", err)
		}
		contextID = r.BrowserContextID
	}
	s := &Session{engine: e, id: contextID, root: e.root, pages: e.pages, rewriter: e.rewriter, frameRunner: e.frameRunner, helperCleanup: e.helperCleanup, tabs: make(map[*Tab]struct{}), public: public, origins: map[string]struct{}{}, allowedOrigins: allowed}
	s.connection = connection
	if environment != nil {
		s.environment = sanitizeEnvironment(*environment)
	}
	e.sessions[s] = struct{}{}
	s.pages.addSession(s)
	if state != nil {
		s.mu.Lock()
		err := s.importStorageLocked(*state)
		s.mu.Unlock()
		if err != nil {
			// Close may wait for CDP. Keep the failed context accounted for,
			// but let unrelated contexts proceed while cleanup is confirmed.
			e.mu.Unlock()
			closeErr := s.Close()
			e.mu.Lock()
			if closeErr != nil {
				return nil, &OpenCleanupError{Session: s, Err: errors.Join(err, closeErr)}
			}
			return nil, err
		}
	}
	return s, nil
}

func (s *Session) NewTab() (*Tab, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.newTabLocked("")
}

// newTabLocked reserves capacity before the browser target is created.
// The caller holds s.mu; popup instrumentation uses a separate reservation.
func (s *Session) newTabLocked(existing target.ID) (*Tab, error) {
	if s.contextClosed() {
		return nil, ErrClosed
	}
	if existing != "" {
		for tab := range s.tabs {
			if tab.frames.main.id == existing {
				return tab, nil
			}
		}
	}
	reservation, err := s.pages.reserve(s, "")
	if err != nil {
		return nil, err
	}
	defer reservation.release()
	tab, err := s.instrumentPage(existing, nil)
	if err != nil {
		return nil, err
	}
	if !reservation.publishGuard(tab) {
		tab.closeUnpublished()
		return nil, ErrClosed
	}
	s.tabs[tab] = struct{}{}
	s.tabsNotifyLocked()
	return tab, nil
}

// instrumentPage installs all target hooks before the caller resumes or
// publishes a popup. It uses only immutable session policy/configuration.
func (s *Session) instrumentPage(existing target.ID, bootstrap *popupBootstrap, sessionStorageBaseline ...*SessionStorageState) (*Tab, error) {
	owner, err := s.helperCleanup.reserve()
	if err != nil {
		return nil, err
	}
	ready := false
	defer func() {
		if !ready {
			owner.close()
		}
	}()
	// The baseline receipt is supplied only by NewTabWithSessionStorage after
	// creating, restoring and verifying this unpublished scriptless native tab.
	// An adopted popup has no such receipt and remains an untrusted app realm.
	knownInitialBlank := existing == "" || (bootstrap == nil && s.sessionStorageVersion == SessionStorageTransferVersion && len(sessionStorageBaseline) == 1 && sessionStorageBaseline[0] != nil)
	t := &Tab{committedCreated: knownInitialBlank, helperOwner: owner, session: s, rewriter: s.rewriter, bootstrap: bootstrap, width: 920, height: 650, frames: newFrameRegistry()}
	if s.sessionStorageVersion == SessionStorageTransferVersion {
		var initial *SessionStorageState
		if len(sessionStorageBaseline) > 0 {
			initial = sessionStorageBaseline[0]
		}
		t.sessionStorage = newTabSessionStorage(s.pages.bootstrap, existing == "", initial)
	}
	ref := &frameTarget{ready: make(chan struct{})}
	t.frames.main = ref
	contextOptions := []chromedp.ContextOption{chromedp.WithListener(func(event any) { t.onFrameTargetEvent(ref, event) })}
	if existing == "" {
		contextOptions = append(contextOptions, chromedp.WithExistingBrowserContext(s.id))
	} else {
		contextOptions = append(contextOptions, chromedp.WithTargetID(existing))
	}
	if existing == "" {
		defer s.expectPage()()
	}
	ctx, cancel := chromedp.NewContext(s.root, contextOptions...)
	t.ctx, t.cancel = ctx, cancel
	ref.ctx, ref.cancel = ctx, cancel
	if s.public && s.rewriter != nil {
		tok, err := NewCapability(s.engine.routeID, 24)
		if err != nil {
			cancel()
			return nil, err
		}
		t.resourceToken = tok
		t.assetSlots = make(chan struct{}, 8)
		t.assetCapture = newResourceCapture(t)
	}
	if s.rewriter != nil || s.frameRunner != nil {
		t.recorderQueue = &recorderQueue{wake: make(chan struct{}, 1)}
	}
	err = initializeWithDeadline(ctx, cancel, func() error {
		if existing != "" {
			return initializePausedTarget(ctx)
		}
		return chromedp.Do(ctx)
	})
	if err == nil {
		ref.client = chromedp.FromContext(ctx).Target
		ref.id = ref.client.TargetID
		if !owner.bind(string(ref.id), t.helperResourceKey()) {
			err = ErrClosed
		}
	}
	close(ref.ready)
	if err != nil {
		cancel()
		return nil, err
	}
	t.frames.mu.Lock()
	t.frames.mainID = cdp.FrameID(ref.id)
	t.frames.targets[ref.id] = ref
	if d := t.frames.documentLocked(t.frames.mainID, true); d != nil {
		d.key = ""
	}
	t.frames.mu.Unlock()
	if err = chromedp.ListenBrowser(ctx, func(event any) {
		if gone, ok := event.(*target.EventTargetDestroyed); ok {
			go t.forgetFrameTarget(gone.TargetID)
		}
	}); err != nil {
		cancel()
		return nil, err
	}
	err = t.run(chromedp.EmulateViewport(920, 650), chromedp.Func(func(ctx context.Context, client *chromedp.Target) error {
		if err := t.configureFrameTarget(ctx, client); err != nil {
			return err
		}
		if err := t.configureViewerTabPolicy(ctx, ref); err != nil {
			return err
		}
		tree, err := cdp.Call(ctx, client, page.GetFrameTree, cdp.Empty{})
		if err == nil {
			t.observeStorageTree(ref, tree.FrameTree)
		}
		return err
	}))
	if err != nil {
		cancel()
		t.closeFrames()
		return nil, err
	}

	if bootstrap != nil {
		if err = bootstrap.bind(t); err != nil {
			t.closeUnpublished()
			return nil, err
		}
	}
	if t.resourceToken != "" {
		s.engine.assets.register(t.resourceToken)
		go t.captureResources()
	}
	if t.recorderQueue != nil && t.helperOwner.beginWorker() {
		go t.processMirror()
	}
	s.committedNetwork.addTab(t)
	ready = true
	return t, nil
}

func (t *Tab) answer(p *fetch.EventRequestPaused) {
	t.answerOn(t.ctx, chromedp.FromContext(t.ctx).Target, p)
}
func (t *Tab) answerOn(parent context.Context, client cdp.Session, p *fetch.EventRequestPaused) {
	if t.session.allowedOrigins != nil {
		t.fulfillPolicyOn(parent, client, p)
		return
	}
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()

	if _, configured := t.session.engine.fixtureResources[p.Request.URL]; configured {
		byteRange := ""
		for name, value := range p.Request.Headers {
			if strings.EqualFold(name, "Range") {
				byteRange, _ = value.(string)
			}
		}
		if response, ok := t.session.engine.fixtureResponse(p.Request.URL, p.Request.Method, byteRange); ok && !t.session.public {
			headers := make([]*fetch.HeaderEntry, 0, len(response.headers))
			for name, value := range response.headers {
				headers = append(headers, &fetch.HeaderEntry{Name: name, Value: value})
			}
			if _, err := cdp.Call(ctx, client, fetch.FulfillRequest, fetch.FulfillRequestParams{
				RequestID: p.RequestID, ResponseCode: int64(response.status), ResponseHeaders: headers, Body: response.body,
			}); err == nil {
				return
			}
		}
		_, _ = cdp.Call(ctx, client, fetch.FailRequest, fetch.FailRequestParams{RequestID: p.RequestID, ErrorReason: network.ErrorReasonBlockedByClient})
		return
	}

	if body, ok := t.session.engine.fixtures[p.Request.URL]; ok && p.Request.Method == "GET" {
		_, err := cdp.Call(ctx, client, fetch.FulfillRequest, fetch.FulfillRequestParams{
			RequestID: p.RequestID, ResponseCode: 200,
			ResponseHeaders: []*fetch.HeaderEntry{
				{Name: "Content-Type", Value: "text/html; charset=utf-8"},
				{Name: "Content-Security-Policy", Value: "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; worker-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'"},
			}, Body: body,
		})
		if err == nil {
			return
		}
	}
	_, _ = cdp.Call(ctx, client, fetch.FailRequest, fetch.FailRequestParams{
		RequestID: p.RequestID, ErrorReason: network.ErrorReasonBlockedByClient,
	})
}

func (t *Tab) run(actions ...chromedp.Action[chromedp.Void]) error {
	ctx, cancel := context.WithTimeout(t.ctx, timeout)
	defer cancel()
	return chromedp.Do(ctx, actions...)
}

func (t *Tab) withTab(fn func() error) error {
	s := t.session
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || t.ctx.Err() != nil {
		return ErrClosed
	}
	if _, ok := s.tabs[t]; !ok {
		return ErrClosed
	}
	return fn()
}

func (t *Tab) Navigate(url string) error {
	if !t.session.AllowsURL(url) {
		return errors.New("address outside session policy")
	}
	if t.session.public {
		if url == "about:blank" {
			return t.withTab(func() error { return t.run(chromedp.Navigate(url)) })
		}
		u, err := parsePublicURL(url)
		if err != nil {
			return err
		}
		return t.withTab(func() error {
			ctx, cancel := context.WithTimeout(t.ctx, 8*time.Second)
			defer cancel()
			if _, err := t.session.engine.webProxy.resolve(ctx, u.Hostname()); err != nil {
				return err
			}
			return t.run(chromedp.Navigate(u.String()))
		})
	}
	if _, ok := t.session.engine.fixtures[url]; !ok && url != "about:blank" {
		return errors.New("fixture-only engine: address not allowed")
	}
	return t.withTab(func() error { return t.run(chromedp.Navigate(url)) })
}

func (t *Tab) Click(selector string) error {
	return t.withTab(func() error { return t.run(chromedp.Click(chromedp.CSS(selector))) })
}

func (t *Tab) Type(selector, text string) error {
	return t.withTab(func() error { return t.run(chromedp.SendKeys(chromedp.CSS(selector), text)) })
}

func (t *Tab) Snapshot() (Snapshot, error) {
	var out Snapshot
	err := t.withTab(func() error {
		return t.run(chromedp.Func(func(ctx context.Context, client *chromedp.Target) error {
			ax, err := cdp.Call(ctx, client, accessibility.GetFullAXTree, accessibility.GetFullAXTreeParams{})
			if err != nil {
				return err
			}
			out.AX = ax.Nodes
			img, err := cdp.Call(ctx, client, page.CaptureScreenshot, page.CaptureScreenshotParams{Format: page.CaptureScreenshotFormatJpeg})
			if err != nil {
				return err
			}
			out.JPEG = img.Data
			out.URL, err = chromedp.Location()(ctx, client)
			if err != nil {
				return err
			}
			out.Title, err = chromedp.Title()(ctx, client)
			return err
		}))
	})
	return out, err
}

func (t *Tab) Close() {
	s := t.session
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.tabs[t]; ok {
		s.pages.dropTab(t)
		t.cancel()
		t.closeFrames()
		t.mirror.close()
		t.releaseAssets()
		delete(s.tabs, t)
		s.tabsNotifyLocked()
	}
}

// Close disposes the complete browser context, including unexpected popups.
// A failed disposal stays accounted for until retry or engine shutdown.
func (s *Session) Close() error {
	// Never wait for this session's disposal while holding Engine.mu.
	// Engine shutdown takes Engine.mu then Session.mu, and must remain able
	// to cancel the old browser generation while a CDP call is pending.
	s.closeMu.Lock()
	defer s.closeMu.Unlock()
	e := s.engine
	e.mu.Lock()
	_, accounted := e.sessions[s]
	if accounted && e.bezBrowser != "" {
		e.stopBrowserLocked()
		e.mu.Unlock()
		s.committedNetwork.close()
		return nil
	}
	e.mu.Unlock()
	if !accounted {
		return nil
	}
	s.mu.Lock()
	s.closed = true
	s.connection.Close()
	s.pages.closeSession(s)
	s.tabsNotifyLocked()
	for t := range s.tabs {
		t.cancel()
		t.closeFrames()
		t.mirror.close()
		t.releaseAssets()
		delete(s.tabs, t)
	}
	s.mu.Unlock()
	// The slot remains reserved, but no shared state mutex is held across
	// the remote disposal or its confirmation query.
	ctx, cancel := context.WithTimeout(s.root, timeout)
	defer cancel()
	browser := chromedp.FromContext(s.root).Browser
	_, err := cdp.Call(ctx, browser, target.DisposeBrowserContext, target.DisposeBrowserContextParams{BrowserContextID: s.id})
	if err != nil && ctx.Err() == nil {
		// The first disposal may have succeeded before its response was lost.
		// Confirm absence on the same live browser instead of interpreting
		// arbitrary CDP errors as success. An expired deadline stays a failure
		// until the caller can retry with a responsive browser.
		contexts, checkErr := cdp.Call(ctx, browser, target.GetBrowserContexts, cdp.Empty{})
		if checkErr == nil {
			present := false
			for _, id := range contexts.BrowserContextIDs {
				if id == s.id {
					present = true
					break
				}
			}
			if !present {
				err = nil
			}
		}
	}
	if err == nil || s.root.Err() != nil {
		s.committedNetwork.close()
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if err == nil || s.root.Err() != nil {
		s.pages.storageDisposed(s)
		if _, present := e.sessions[s]; present {
			delete(e.sessions, s)
			if e.root == s.root {
				e.scheduleIdleLocked()
			}
		}
		return nil
	}
	return err
}

func (e *Engine) Close() {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.closed {
		return
	}
	e.closed = true
	e.stopBrowserLocked()
	if e.webProxy != nil {
		e.webProxy.Close()
	}
	clear(e.sessions)
}
