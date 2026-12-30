package engine

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/chromedp/chromedp"
	"github.com/chromedp/chromedp/remote"
)

// WithBrowserIdleTimeout releases the shared Chromium after the last context
// closes. Zero releases immediately; an opening context cancels the timer.
func WithBrowserIdleTimeout(d time.Duration) Option {
	return func(e *Engine) error {
		if d < 0 || d > 24*time.Hour {
			return errors.New("invalid Chromium idle duration")
		}
		e.browserIdle = d
		return nil
	}
}

// Each immutable snapshot belongs to one launch. Reading it never waits for a
// browser operation that holds Engine.mu; a canceled old launch cannot clear a
// new generation's state.
type browserGeneration struct{ ctx context.Context }

// BrowserRunning is an observation only; it never starts Chromium.
func (e *Engine) BrowserRunning() bool {
	if e == nil {
		return false
	}
	generation := e.running.Load()
	return generation != nil && generation.ctx.Err() == nil
}

// launchLocked binds every context and rewriter to this exact browser launch.
// Stale contexts never inherit a newly launched browser.
func (e *Engine) launchLocked(sessionProxy string) error {
	if e.closed || e.parent.Err() != nil {
		return ErrClosed
	}
	if e.idleTimer != nil {
		e.idleTimer.Stop()
		e.idleTimer = nil
	}
	if e.root != nil && e.root.Err() == nil {
		return nil
	}
	if e.root != nil {
		e.stopBrowserLocked()
	}
	opts := append([]chromedp.ExecAllocatorOption{}, chromedp.DefaultExecAllocatorOptions[:]...)
	opts = append(opts, chromedp.ExecPath(e.chrome),
		chromedp.Flag("no-sandbox", false),
		chromedp.Flag("disable-popup-blocking", false),
		chromedp.Flag("proxy-server", proxy),
		chromedp.Flag("proxy-bypass-list", "<-loopback>"),
		chromedp.Flag("disable-quic", true),
		chromedp.Flag("force-webrtc-ip-handling-policy", "disable_non_proxied_udp"))

	if e.bezBrowser != "" {
		extension, err := resolveBezBrowser(e.bezBrowser, e.maxSessions)
		if err != nil {
			return err
		}
		opts = append(opts, chromedp.Flag("disable-extensions", false),
			chromedp.Flag("disable-extensions-except", extension), chromedp.Flag("load-extension", extension),
			chromedp.Flag("enable-features", "NetworkService,NetworkServiceInProcess,WebMCP"), chromedp.Flag("proxy-server", sessionProxy))
	}
	var pipe *extensionPipe
	if e.contextExtension != "" {
		var err error
		pipe, err = newExtensionPipe()
		if err != nil {
			return err
		}
		opts = append(opts, chromedp.Flag("disable-extensions", false), chromedp.Flag("disable-component-extensions-with-background-pages", true), chromedp.Flag("enable-unsafe-extension-debugging", true), chromedp.Flag("remote-debugging-pipe", true), chromedp.ModifyCmdFunc(pipe.configure))
	}
	startupBudget := e.browserStartupTimeout
	deadline := time.Now().Add(startupBudget)
	var bootstrap *bootstrapTransport
	opts = append(opts, chromedp.WSURLReadTimeout(startupBudget), chromedp.Flag("remote-debugging-address", "127.0.0.1"),
		chromedp.WithDialer(func(ctx context.Context, address string) (chromedp.Transport, error) {
			// Give the WebSocket handshake the same deadline, not another full
			// budget or the steady-state command timeout.
			dial, stopDial := context.WithDeadline(ctx, deadline)
			defer stopDial()
			connection, err := remote.DialContext(dial, address)
			if err != nil {
				return nil, err
			}
			bootstrap = newBootstrapTransport(connection)
			return bootstrap, nil
		}))
	// A deadline may fire before Allocate takes ownership of Chrome. Only
	// cancel the lifetime from the timer: Chromedp's stopRoot also waits on
	// the allocation semaphore and must run once, after initialization returns.
	lifetime, cancelLaunch := context.WithCancel(e.parent)
	alloc, stopAlloc := chromedp.NewExecAllocator(lifetime, opts...)
	root, stopRoot := chromedp.NewContext(alloc)
	stop := func() {
		cancelLaunch()
		stopRoot()
		stopAlloc()
		if pipe != nil {
			pipe.close()
		}
	}
	initErr := initializeBy(root, cancelLaunch, deadline, func() error { return chromedp.Do(root) })
	if err := chromeStartupFailure(initErr, startupBudget); err != nil {
		stop()
		return err
	}
	if pipe != nil {
		url, err := pipe.load(e.contextExtension, timeout)
		if err != nil {
			stop()
			return fmt.Errorf("Не удалось загрузить расширение Chrome: %w", err)
		}
		e.workerURL = url
	}
	if e.bezBrowser != "" {
		if err := waitBezBrowser(root); err != nil {
			stop()
			return err
		}
	}
	e.root, e.stop, e.bootstrap = root, stop, bootstrap
	if len(e.rewriteSource) > 0 {
		r, err := newResourceRewriter(root, e.rewriteSource)
		if err != nil {
			e.stopBrowserLocked()
			return fmt.Errorf("load shared resource parser: %w", err)
		}
		e.rewriter = r
	}
	if len(e.frameSource) > 0 {
		runner, err := newFrameRunner(root, e.frameSource, e.rewriter != nil)
		if err != nil {
			e.stopBrowserLocked()
			return fmt.Errorf("load shared frame remapper: %w", err)
		}
		e.frameRunner = runner
	}
	if e.rewriter != nil || e.frameRunner != nil {
		e.helperCleanup = newHelperCleanup(root, e.frameRunner, e.rewriter, e.helperLimit)
	}
	if err := e.startTargetGuard(); err != nil {
		e.stopBrowserLocked()
		return fmt.Errorf("Не удалось настроить вкладки Chrome: %w", err)
	}
	e.running.Store(&browserGeneration{ctx: root})
	go func() {
		<-root.Done()
		e.mu.Lock()
		defer e.mu.Unlock()
		if e.root == root {
			e.stopBrowserLocked()
		}
	}()
	return nil
}

// Requires e.mu. Closing an empty browser is serialized against a new Open.
func (e *Engine) scheduleIdleLocked() {
	if e.closed || len(e.sessions) != 0 || e.root == nil || e.idleTimer != nil {
		return
	}
	if e.bezBrowser != "" {
		e.stopBrowserLocked()
		return
	}
	root := e.root
	e.idleTimer = time.AfterFunc(e.browserIdle, func() {
		e.mu.Lock()
		defer e.mu.Unlock()
		e.idleTimer = nil
		if e.root == root && len(e.sessions) == 0 {
			e.stopBrowserLocked()
		}
	})
}

func (e *Engine) stopBrowserLocked() {
	e.running.Store(nil)
	if e.idleTimer != nil {
		e.idleTimer.Stop()
		e.idleTimer = nil
	}
	for s := range e.sessions {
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
	}
	clear(e.sessions)
	stop := e.stop
	e.helperCleanup = nil
	e.root, e.stop, e.rewriter, e.frameRunner, e.bootstrap = nil, nil, nil, nil, nil
	if stop != nil {
		stop()
	}
}

// Session cancellation belongs to its launch, not to the engine's next launch.
func (s *Session) contextClosed() bool {
	return s.closed || s.root == nil || s.root.Err() != nil
}

func (s *Session) contextTimeout() (context.Context, context.CancelFunc) {
	return context.WithTimeout(s.root, timeout)
}

// Alive reports whether this context still belongs to a running launch.
func (s *Session) Alive() bool { s.mu.Lock(); defer s.mu.Unlock(); return !s.contextClosed() }
