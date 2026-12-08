package engine

import (
	"context"
	"encoding/json"
	"errors"
	"sync"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/fetch"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

// Noopener navigation can have no renderer while its original autoattached
// session owns a browser-side startup throttle. Match the existing Playwright
// initializer: send all controls in order, send Run, then await their replies.
// The same control session keeps Fetch/child-target ownership until tab close,
// so no in-flight request or nested startup waiter needs to be transferred.
type popupBootstrap struct {
	ctx     context.Context
	cancel  context.CancelFunc
	root    context.Context
	control *bootstrapControl
	target  target.ID
	policy  *Tab
	parent  *frameTarget
	scripts []page.ScriptIdentifier
	mu      sync.Mutex
	tab     *Tab
	frames  []*target.EventAttachedToTarget
	closed  bool
	once    sync.Once
}
type queuedBootstrapCall struct {
	method string
	future bootstrapFuture
	result any
}
type popupBatch struct {
	*bootstrapControl
	calls []queuedBootstrapCall
}

func (b *popupBatch) Call(ctx context.Context, method string, params, result any) error {
	future, err := b.wire.send(ctx, b.session, method, params)
	if err == nil {
		b.calls = append(b.calls, queuedBootstrapCall{method, future, result})
	}
	return err
}
func (g *pageGuard) startNoopener(s *Session, event *target.EventAttachedToTarget) (*popupBootstrap, error) {
	if g.bootstrap == nil {
		return nil, errors.New("missing browser bootstrap transport")
	}
	ctx, cancel := context.WithCancel(g.root)
	b := &popupBootstrap{ctx: ctx, cancel: cancel, root: g.root, target: event.TargetInfo.TargetID, policy: &Tab{session: s, rewriter: s.rewriter}}
	control, err := g.bootstrap.control(event.SessionID, b.close)
	if err != nil {
		cancel()
		return nil, err
	}
	b.control = control
	if err = control.claimManagedTarget(event.TargetInfo.TargetID); err != nil {
		control.close()
		cancel()
		return nil, err
	}
	ready := make(chan struct{})
	close(ready)
	b.parent = &frameTarget{ctx: ctx, bootstrap: control, ready: ready}
	b.listen()
	call, stop := context.WithTimeout(ctx, timeout)
	defer stop()
	batch := &popupBatch{bootstrapControl: control}
	success := false
	defer func() {
		for _, c := range batch.calls {
			c.future.cancel()
		}
		if !success {
			b.close()
		}
	}()
	// These are sent synchronously. Awaiting Runtime/Page before Run deadlocks
	// renderer-less startup; starting goroutines would lose wire ordering.
	if err = batch.Call(call, "Page.enable", map[string]any{}, nil); err != nil {
		return nil, err
	}
	if err = batch.Call(call, "Runtime.enable", map[string]any{}, nil); err != nil {
		return nil, err
	}
	if err = batch.Call(call, "Emulation.setDeviceMetricsOverride", map[string]any{"width": 920, "height": 650, "deviceScaleFactor": 1, "mobile": false}, nil); err != nil {
		return nil, err
	}
	if err = b.policy.configureFrameTarget(call, batch); err != nil {
		return nil, err
	}
	if err = batch.Call(call, "Runtime.runIfWaitingForDebugger", map[string]any{}, nil); err != nil {
		return nil, err
	}
	for _, command := range batch.calls {
		raw, e := command.future.wait()
		if e != nil {
			return nil, e
		}
		if command.result != nil && json.Unmarshal(raw, command.result) != nil {
			return nil, errors.New("invalid bootstrap reply")
		}
		if command.method == page.AddScriptToEvaluateOnNewDocument.Method {
			var added struct {
				Identifier page.ScriptIdentifier `json:"identifier"`
			}
			if json.Unmarshal(raw, &added) != nil || added.Identifier == "" {
				return nil, errors.New("missing bootstrap init script")
			}
			b.scripts = append(b.scripts, added.Identifier)
		}
	}
	success = true
	return b, nil
}
func (b *popupBootstrap) listen() {
	requests, stopRequests := b.control.Subscribe(fetch.RequestPaused.Method)
	attached, stopAttached := b.control.Subscribe(target.AttachedToTarget.Method)
	navigated, stopNavigated := b.control.Subscribe(page.FrameNavigated.Method)
	for i := 0; i < 8; i++ {
		go func() {
			for {
				select {
				case <-b.ctx.Done():
					return
				case raw, ok := <-requests:
					if !ok {
						return
					}
					var paused fetch.EventRequestPaused
					if json.Unmarshal(raw, &paused) != nil {
						b.close()
						return
					}
					b.policy.answerOn(b.ctx, b.control, &paused)
				}
			}
		}()
	}
	go func() {
		defer stopRequests()
		defer stopAttached()
		defer stopNavigated()
		for {
			select {
			case <-b.ctx.Done():
				return
			case raw, ok := <-navigated:
				if !ok {
					return
				}
				var event page.EventFrameNavigated
				if json.Unmarshal(raw, &event) == nil && event.Frame != nil {
					b.policy.session.rememberOrigin(event.Frame.URL, event.Frame.ParentID == "")
				}
			case raw, ok := <-attached:
				if !ok {
					return
				}
				var event target.EventAttachedToTarget
				if json.Unmarshal(raw, &event) != nil || event.TargetInfo == nil || event.TargetInfo.Type != "iframe" {
					continue
				}
				b.mu.Lock()
				tab := b.tab
				if b.closed {
					b.mu.Unlock()
					return
				}
				if tab == nil {
					if len(b.frames) >= maxSemanticFrames {
						b.mu.Unlock()
						b.close()
						return
					}
					b.frames = append(b.frames, &event)
				}
				b.mu.Unlock()
				if tab != nil {
					go tab.attachFrame(b.parent, &event)
				}
			}
		}
	}()
}
func (b *popupBootstrap) bind(tab *Tab) error {
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return ErrClosed
	}
	b.tab = tab
	frames := b.frames
	b.frames = nil
	b.mu.Unlock()
	for _, event := range frames {
		go tab.attachFrame(b.parent, event)
	}
	go func() { <-tab.ctx.Done(); b.close() }()
	ctx, cancel := context.WithTimeout(tab.ctx, timeout)
	defer cancel()
	// The managed init script is installed already. Remove the bootstrap's
	// source/binding first, then start a fresh managed recorder/document epoch.
	for _, identifier := range b.scripts {
		if _, err := cdp.Call(ctx, b.control, page.RemoveScriptToEvaluateOnNewDocument, page.RemoveScriptToEvaluateOnNewDocumentParams{Identifier: identifier}); err != nil {
			return err
		}
	}
	if len(b.scripts) == 0 {
		return nil
	}
	if _, err := cdp.Call(ctx, b.control, runtime.RemoveBinding, runtime.RemoveBindingParams{Name: mirrorBinding}); err != nil {
		return err
	}
	if _, err := cdp.Call(ctx, tab.frames.main.client, runtime.AddBinding, runtime.AddBindingParams{Name: mirrorBinding}); err != nil {
		return err
	}
	source := tab.session.engine.recorder
	if len(tab.session.engine.frameSource) > 0 {
		source = "globalThis.__dombrowserFrameDOM=true;\n" + source
	}
	evaluation, err := cdp.Call(ctx, tab.frames.main.client, runtime.Evaluate, runtime.EvaluateParams{Expression: "globalThis.__dombrowserStopRecorder?.();globalThis.__dombrowserRecorderDocument=null;" + source})
	if err == nil && evaluation.ExceptionDetails != nil {
		return errors.New("managed popup recorder initialization failed")
	}
	return err
}
func (b *popupBootstrap) close() {
	b.once.Do(func() {
		b.mu.Lock()
		b.closed = true
		b.frames = nil
		b.mu.Unlock()
		b.cancel()
		ctx, cancel := context.WithTimeout(b.root, timeout)
		defer cancel()
		// Close before detach: Chrome152 otherwise leaves nested startup
		// throttles orphaned when their owning control session disappears.
		browser := chromedp.FromContext(b.root).Browser
		_, _ = cdp.Call(ctx, browser, target.CloseTarget, target.CloseTargetParams{TargetID: b.target})
		_, _ = cdp.Call(ctx, browser, target.DetachFromTarget, target.DetachFromTargetParams{SessionID: b.control.session})
		b.control.close()
	})
}
