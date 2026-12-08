// Package engine implements isolated Chromedp browser contexts and a bounded preview.
package engine

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/chromedp/cdproto/accessibility"
	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/fetch"
	"github.com/chromedp/cdproto/network"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

const FixtureURL = "https://demo.invalid/fixture"
const NextURL = FixtureURL + "/next"
const proxy = "http://127.0.0.1:9"
const timeout = 15 * time.Second

var ErrClosed = errors.New("browser engine or session is closed")

type Engine struct {
	mu             sync.Mutex
	root           context.Context
	stop           func()
	closed         bool
	sessions       map[*Session]struct{}
	maxSessions    int
	maxTabs        int
	fixtures       map[string][]byte
	recorder       string
	allowPublic    bool
	webProxy       *publicProxy
	rewriter       *resourceRewriter
	rewriteSource  []byte
	pixelGeometry  string
	resourceOrigin string
	assets         *resourceCache
}

type Session struct {
	mu     sync.Mutex
	engine *Engine
	id     cdp.BrowserContextID
	tabs   map[*Tab]struct{}
	closed bool
	public bool
}

func (s *Session) Public() bool { return s.public }

type Tab struct {
	session       *Session
	ctx           context.Context
	cancel        func()
	mirror        history
	lastRefresh   time.Time
	recorderQueue *recorderQueue
	resourceToken string
	assetSlots    chan struct{}
	width, height int64
}

type Snapshot struct {
	URL   string
	Title string
	AX    []*accessibility.Node
	JPEG  []byte
}

// New owns exactly one sandboxed Chrome process tree. Each session gets an
// independent incognito BrowserContext. Public browsing requires WithPublicWeb.
func New(parent context.Context, chrome string, fixture []byte, maxSessions, maxTabs int, options ...Option) (*Engine, error) {
	if chrome == "" || len(fixture) == 0 || maxSessions < 1 || maxTabs < 1 {
		return nil, errors.New("invalid engine configuration")
	}
	e := &Engine{sessions: make(map[*Session]struct{}), maxSessions: maxSessions, maxTabs: maxTabs, fixtures: map[string][]byte{FixtureURL: append([]byte(nil), fixture...)}}
	for _, option := range options {
		if err := option(e); err != nil {
			return nil, err
		}
	}
	if e.allowPublic {
		var err error
		e.webProxy, err = startPublicProxy()
		if err != nil {
			return nil, err
		}
	}
	opts := append([]chromedp.ExecAllocatorOption{}, chromedp.DefaultExecAllocatorOptions[:]...)
	opts = append(opts, chromedp.ExecPath(chrome),
		chromedp.Flag("no-sandbox", false),
		chromedp.Flag("disable-popup-blocking", false),
		chromedp.Flag("proxy-server", proxy),
		chromedp.Flag("proxy-bypass-list", "<-loopback>"),
		chromedp.Flag("disable-quic", true),
		chromedp.Flag("force-webrtc-ip-handling-policy", "disable_non_proxied_udp"))
	alloc, stopAlloc := chromedp.NewExecAllocator(parent, opts...)
	root, stopRoot := chromedp.NewContext(alloc)
	stop := func() { stopRoot(); stopAlloc() }
	// The initial Run must use the long-lived context, not an action timeout.
	if err := chromedp.Do(root); err != nil {
		stop()
		if e.webProxy != nil {
			e.webProxy.Close()
		}
		return nil, fmt.Errorf("start Chrome: %w", err)
	}
	e.root, e.stop = root, stop
	if len(e.rewriteSource) > 0 {
		var err error
		e.rewriter, err = newResourceRewriter(root, e.rewriteSource)
		if err != nil {
			e.Close()
			return nil, fmt.Errorf("load shared resource parser: %w", err)
		}
		e.rewriteSource = nil
	}
	if err := e.startTargetGuard(); err != nil {
		e.Close()
		return nil, err
	}
	return e, nil
}

func (e *Engine) Open() (*Session, error)       { return e.open(false) }
func (e *Engine) OpenPublic() (*Session, error) { return e.open(true) }
func WithPublicWeb() Option                     { return func(e *Engine) error { e.allowPublic = true; return nil } }
func (e *Engine) open(public bool) (*Session, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.closed || e.root.Err() != nil {
		return nil, ErrClosed
	}
	if len(e.sessions) >= e.maxSessions {
		return nil, errors.New("session limit reached")
	}
	ctx, cancel := context.WithTimeout(e.root, timeout)
	defer cancel()
	browser := chromedp.FromContext(e.root).Browser
	dispose := true
	proxyURL := proxy
	if public {
		if e.webProxy == nil {
			return nil, errors.New("public web is not enabled")
		}
		proxyURL = e.webProxy.addr
	}
	r, err := cdp.Call(ctx, browser, target.CreateBrowserContext, target.CreateBrowserContextParams{
		DisposeOnDetach: &dispose, ProxyServer: proxyURL, ProxyBypassList: "<-loopback>",
	})
	if err != nil {
		return nil, fmt.Errorf("create browser context: %w", err)
	}
	s := &Session{engine: e, id: r.BrowserContextID, tabs: make(map[*Tab]struct{}), public: public}
	e.sessions[s] = struct{}{}
	return s, nil
}

func (s *Session) NewTab() (*Tab, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.engine.root.Err() != nil {
		return nil, ErrClosed
	}
	if len(s.tabs) >= s.engine.maxTabs {
		return nil, errors.New("tab limit reached")
	}
	ctx, cancel := chromedp.NewContext(s.engine.root, chromedp.WithExistingBrowserContext(s.id))
	t := &Tab{session: s, ctx: ctx, cancel: cancel, width: 920, height: 650}
	if s.public && s.engine.rewriter != nil {
		tok, err := assetToken()
		if err != nil {
			cancel()
			return nil, err
		}
		t.resourceToken = tok
		t.assetSlots = make(chan struct{}, 8)
		t.recorderQueue = &recorderQueue{wake: make(chan struct{}, 1)}
	}
	// A paused request must be answered outside the synchronous listener.
	// Only the registered in-memory fixture is served. Never continue a request.
	if err := chromedp.Do(ctx); err != nil {
		cancel()
		return nil, err
	}
	if err := chromedp.Listen(ctx, func(event any) {
		switch p := event.(type) {
		case *fetch.EventRequestPaused:
			go t.answer(p)
		case *runtime.EventBindingCalled:
			if p.Name == mirrorBinding {
				t.enqueueMirror(p.Payload)
			}
		}
	}); err != nil {
		cancel()
		return nil, err
	}
	err := t.run(chromedp.EmulateViewport(920, 650), chromedp.Func(func(ctx context.Context, client *chromedp.Target) error {
		var err error
		if !s.public {
			_, err = cdp.Call(ctx, client, fetch.Enable, fetch.EnableParams{})
			if err != nil {
				return err
			}
		} else if s.engine.rewriter == nil {
			return nil
		}
		if s.engine.recorder != "" {
			if _, err = cdp.Call(ctx, client, runtime.AddBinding, runtime.AddBindingParams{Name: mirrorBinding}); err != nil {
				return err
			}
			_, err = cdp.Call(ctx, client, page.AddScriptToEvaluateOnNewDocument, page.AddScriptToEvaluateOnNewDocumentParams{Source: s.engine.recorder})
		}
		return err
	}))
	if err != nil {
		cancel()
		return nil, err
	}
	s.tabs[t] = struct{}{}
	if t.recorderQueue != nil {
		s.engine.assets.register(t.resourceToken)
		go t.processMirror()
	}
	return t, nil
}

func (t *Tab) answer(p *fetch.EventRequestPaused) {
	ctx, cancel := context.WithTimeout(t.ctx, timeout)
	defer cancel()
	client := chromedp.FromContext(t.ctx).Target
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
		t.cancel()
		t.releaseAssets()
		delete(s.tabs, t)
	}
}

// Close disposes the complete browser context, including unexpected popups.
// A failed disposal stays accounted for until retry or engine shutdown.
func (s *Session) Close() error {
	e := s.engine
	e.mu.Lock()
	defer e.mu.Unlock()
	return s.closeLocked()
}

func (s *Session) closeLocked() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.engine.sessions[s]; !ok {
		return nil
	}
	s.closed = true
	for t := range s.tabs {
		t.cancel()
		t.releaseAssets()
		delete(s.tabs, t)
	}
	ctx, cancel := context.WithTimeout(s.engine.root, timeout)
	defer cancel()
	browser := chromedp.FromContext(s.engine.root).Browser
	_, err := cdp.Call(ctx, browser, target.DisposeBrowserContext, target.DisposeBrowserContextParams{BrowserContextID: s.id})
	if err == nil {
		delete(s.engine.sessions, s)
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
	for s := range e.sessions {
		s.mu.Lock()
		s.closed = true
		for t := range s.tabs {
			t.cancel()
			t.releaseAssets()
			delete(s.tabs, t)
		}
		s.mu.Unlock()
	}
	e.stop()
	if e.webProxy != nil {
		e.webProxy.Close()
	}
	clear(e.sessions)
}
