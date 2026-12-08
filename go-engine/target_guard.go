package engine

import (
	"context"
	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

// All browser contexts belong to this engine. Explicit NewTab registers its
// page under the session lock; unexpected popup pages are closed. No auto-
// attaching popup or sharing them with other owners until the full tab
// lifecycle is migrated.
func (e *Engine) startTargetGuard() error {
	if err := chromedp.ListenBrowser(e.root, func(ev any) {
		created, ok := ev.(*target.EventTargetCreated)
		if !ok || created.TargetInfo == nil || created.TargetInfo.Type != "page" || created.TargetInfo.BrowserContextID == "" {
			return
		}
		info := *created.TargetInfo
		go e.guardPage(info)
	}); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(e.root, timeout)
	defer cancel()
	_, err := cdp.Call(ctx, chromedp.FromContext(e.root).Browser, target.SetDiscoverTargets, target.SetDiscoverTargetsParams{Discover: true})
	return err
}
func (e *Engine) guardPage(info target.Info) {
	e.mu.Lock()
	var session *Session
	for s := range e.sessions {
		if s.id == info.BrowserContextID {
			session = s
			break
		}
	}
	e.mu.Unlock()
	if session == nil {
		return
	}
	session.mu.Lock()
	for tab := range session.tabs {
		c := chromedp.FromContext(tab.ctx)
		if c.Target != nil && c.Target.TargetID == info.TargetID {
			session.mu.Unlock()
			return
		}
	}
	closed := session.closed
	session.mu.Unlock()
	if closed {
		return
	}
	ctx, cancel := context.WithTimeout(e.root, timeout)
	defer cancel()
	_, _ = cdp.Call(ctx, chromedp.FromContext(e.root).Browser, target.CloseTarget, target.CloseTargetParams{TargetID: info.TargetID})
}
