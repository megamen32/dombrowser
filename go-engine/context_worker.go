package engine

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

func boundWorker(infos []*target.Info, id cdp.BrowserContextID, page target.ID, url string) target.ID {
	if id == "" || page == "" || url == "" {
		return ""
	}
	var worker target.ID
	found := false
	for _, info := range infos {
		if info == nil || info.BrowserContextID != id {
			continue
		}
		if info.Type == "page" && info.TargetID == page {
			found = true
		}
		if info.Type == "service_worker" && info.URL == url {
			if worker != "" {
				return ""
			}
			worker = info.TargetID
		}
	}
	if !found {
		return ""
	}
	return worker
}

func (g *pageGuard) ownsWorker(info *target.Info) bool {
	return g != nil && g.workerURL != "" && info.Type == "service_worker" && info.URL == g.workerURL
}
func (t *Tab) HasContextWorker() bool {
	return t != nil && t.session != nil && t.session.pages != nil && t.session.pages.workerURL != ""
}
func (t *Tab) ContextAction(parent context.Context, command any) (json.RawMessage, error) {
	if !t.HasContextWorker() || t.ctx.Err() != nil {
		return nil, ErrClosed
	}
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	stop := context.AfterFunc(t.ctx, cancel)
	defer stop()
	s := t.session
	browser := chromedp.FromContext(s.root).Browser
	page := chromedp.FromContext(t.ctx).Target.TargetID
	var worker target.ID
	for worker == "" {
		list, err := cdp.Call(ctx, browser, target.GetTargets, target.GetTargetsParams{})
		if err != nil {
			return nil, err
		}
		worker = boundWorker(list.TargetInfos, s.id, page, s.pages.workerURL)
		if worker == "" {
			select {
			case <-ctx.Done():
				return nil, errors.New("no private BezBrowser worker")
			case <-time.After(50 * time.Millisecond):
			}
		}
	}
	flat := true
	attached, err := cdp.Call(ctx, browser, target.AttachToTarget, target.AttachToTargetParams{TargetID: worker, Flatten: &flat})
	if err != nil {
		return nil, err
	}
	defer func() {
		cleanup, done := s.contextTimeout()
		defer done()
		_, _ = cdp.Call(cleanup, browser, target.DetachFromTarget, target.DetachFromTargetParams{SessionID: attached.SessionID})
	}()
	args, err := json.Marshal([]any{s.id, page, command})
	if err != nil {
		return nil, err
	}
	var reply struct {
		Result           struct{ Value json.RawMessage }
		ExceptionDetails *struct{}
	}
	var ready struct{ Result struct{ Value bool } }
	for !ready.Result.Value {
		if err = s.pages.bootstrap.call(ctx, attached.SessionID, "Runtime.evaluate", map[string]any{"expression": "typeof globalThis.contextAction==='function'", "returnByValue": true}, &ready); err != nil {
			return nil, err
		}
		if !ready.Result.Value {
			select {
			case <-ctx.Done():
				return nil, errors.New("worker not ready")
			case <-time.After(50 * time.Millisecond):
			}
		}
	}
	params := map[string]any{"expression": "globalThis.contextAction(..." + string(args) + ")", "awaitPromise": true, "returnByValue": true}
	if err = s.pages.bootstrap.call(ctx, attached.SessionID, "Runtime.evaluate", params, &reply); err != nil {
		return nil, err
	}
	if reply.ExceptionDetails != nil || len(reply.Result.Value) == 0 {
		return nil, errors.New("BezBrowser action unconfirmed")
	}
	return reply.Result.Value, nil
}
