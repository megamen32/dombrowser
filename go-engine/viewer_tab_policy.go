package engine

// User-facing server sessions keep native selection authoritative, and change
// ordinary link navigation without replacing window.open or closing a popup.
import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
)

const viewerTabWorld = "dombrowser-viewer-tabs-v1"
const viewerFocusBinding = "__dombrowserNativeTabFocus"

const viewerTabSource = `(single=>{
 globalThis.__dbSingleTab=single;
 if(globalThis.__dbViewerTabsInstalled)return;
 globalThis.__dbViewerTabsInstalled=true;
 if(window!==window.top)return;
 // Do not replace window.open: many authentication flows need opener,
 // postMessage and self-close. Downloads and intentional modified clicks
 // also retain Chromium's normal behavior.
 document.addEventListener('click',event=>{
  if(!globalThis.__dbSingleTab||!event.isTrusted||event.defaultPrevented||event.button!==0||
    event.ctrlKey||event.metaKey||event.shiftKey||event.altKey)return;
  const anchor=event.composedPath().find(node=>node instanceof HTMLAnchorElement&&node.hasAttribute('href'));
  if(!anchor||anchor.hasAttribute('download'))return;
  const target=(anchor.getAttribute('target')??document.querySelector('base[target]')?.getAttribute('target')??'').trim().toLowerCase();
  if(target!=='_blank')return;
  if(!/^https?:$/.test(anchor.protocol))return;
  const previous=anchor.getAttribute('target');
  anchor.setAttribute('target','_self');
  // Keep the real browser default navigation, including the click's own
  // handlers, referrer policy and history; restore the attribute if still ours.
  setTimeout(()=>{
   if(anchor.getAttribute('target')!=='_self')return;
   if(previous===null)anchor.removeAttribute('target');else anchor.setAttribute('target',previous);
  },0);
 },true);
 let previous;
 const report=()=>{
  const focused=document.visibilityState==='visible'&&document.hasFocus();
  if(focused===previous)return;
  try{globalThis.__dombrowserNativeTabFocus(focused?'1':'0');previous=focused}catch{}
 };
 window.addEventListener('focus',report);window.addEventListener('blur',report);
 document.addEventListener('visibilitychange',report);
 report();
})(`

// EnableViewerTabPolicy is called on a newly allocated user-facing session,
// before creating its first target. MCP and handoff sessions are unchanged.
func (s *Session) EnableViewerTabPolicy() {
	s.viewerTabMu.Lock()
	defer s.viewerTabMu.Unlock()
	s.viewerTabEnabled = true
	s.viewerSingleTab = true
	s.viewerTabTargets = make(map[*frameTarget]struct{})
}

func (s *Session) ViewerTabPolicy() string {
	s.viewerTabMu.Lock()
	defer s.viewerTabMu.Unlock()
	if !s.viewerTabEnabled {
		return ""
	}
	if s.viewerSingleTab {
		return "single"
	}
	return "multi"
}

// Target registration and policy changes share a lock. A concurrently
// bootstrapping popup installs the last accepted policy before publication.
func (t *Tab) configureViewerTabPolicy(ctx context.Context, ref *frameTarget) error {
	s := t.session
	s.viewerTabMu.Lock()
	defer s.viewerTabMu.Unlock()
	if !s.viewerTabEnabled {
		return nil
	}
	if ref != t.frames.main {
		return nil
	} // preserve embedded frame navigation semantics
	if _, err := cdp.Call(ctx, ref.client, runtime.AddBinding, runtime.AddBindingParams{Name: viewerFocusBinding, ExecutionContextName: viewerTabWorld}); err != nil {
		return err
	}
	if err := setViewerTabScript(ctx, ref, s.viewerSingleTab); err != nil {
		return err
	}
	s.viewerTabTargets[ref] = struct{}{}
	context.AfterFunc(ref.ctx, func() {
		s.viewerTabMu.Lock()
		delete(s.viewerTabTargets, ref)
		s.viewerTabMu.Unlock()
	})
	return nil
}

func setViewerTabScript(ctx context.Context, ref *frameTarget, single bool) error {
	yes := true
	// Reuse a single isolated world and idempotent handlers. Run immediately
	// for the existing document as well as future navigations.
	result, err := cdp.Call(ctx, ref.client, page.AddScriptToEvaluateOnNewDocument, page.AddScriptToEvaluateOnNewDocumentParams{Source: viewerTabSource + strconv.FormatBool(single) + ");", WorldName: viewerTabWorld, RunImmediately: &yes})
	if err != nil {
		return err
	}
	if result.Identifier == "" {
		return errors.New("viewer tab policy script was not registered")
	}
	if ref.viewerTabScript != "" {
		if _, err = cdp.Call(ctx, ref.client, page.RemoveScriptToEvaluateOnNewDocument, page.RemoveScriptToEvaluateOnNewDocumentParams{Identifier: ref.viewerTabScript}); err != nil {
			_, _ = cdp.Call(ctx, ref.client, page.RemoveScriptToEvaluateOnNewDocument, page.RemoveScriptToEvaluateOnNewDocumentParams{Identifier: result.Identifier})
			return err
		}
	}
	ref.viewerTabScript = result.Identifier
	return nil
}

func (s *Session) SetViewerTabPolicy(value string) error {
	if value != "single" && value != "multi" {
		return errors.New("invalid tab policy")
	}
	s.viewerTabMu.Lock()
	defer s.viewerTabMu.Unlock()
	if !s.viewerTabEnabled {
		return errors.New("viewer tab policy unavailable")
	}
	single := value == "single"
	if s.viewerSingleTab == single {
		return nil
	}
	updated := []*frameTarget{}
	for ref := range s.viewerTabTargets {
		if ref.ctx.Err() != nil {
			continue
		}
		ctx, cancel := context.WithTimeout(ref.ctx, timeout)
		err := setViewerTabScript(ctx, ref, single)
		cancel()
		if err != nil {
			// Restore already changed targets. Do not acknowledge a partially
			// installed preference. The normal navigation path remains intact.
			var rollback error
			for _, changed := range append(updated, ref) {
				if changed.ctx.Err() != nil {
					continue
				}
				ctx, cancel := context.WithTimeout(changed.ctx, timeout)
				rollback = errors.Join(rollback, setViewerTabScript(ctx, changed, s.viewerSingleTab))
				cancel()
			}
			return fmt.Errorf("viewer tab policy update failed: %w", errors.Join(err, rollback))
		}
		updated = append(updated, ref)
	}
	s.viewerSingleTab = single
	return nil
}

func (s *Session) nativeTabFocus(tab *Tab, focused bool) {
	s.viewerFocusMu.Lock()
	defer s.viewerFocusMu.Unlock()
	old := s.viewerFocusedTab
	if focused {
		s.viewerFocusedTab = tab
	} else if old == tab {
		s.viewerFocusedTab = nil
	}
	if old == s.viewerFocusedTab {
		return
	}
	if s.viewerFocusChanged != nil {
		close(s.viewerFocusChanged)
	}
	s.viewerFocusChanged = make(chan struct{})
}
func (s *Session) ViewerFocusedTab() *Tab {
	s.viewerFocusMu.Lock()
	defer s.viewerFocusMu.Unlock()
	return s.viewerFocusedTab
}
func (s *Session) ViewerFocusSignal() <-chan struct{} {
	s.viewerFocusMu.Lock()
	defer s.viewerFocusMu.Unlock()
	if s.viewerFocusChanged == nil {
		s.viewerFocusChanged = make(chan struct{})
	}
	return s.viewerFocusChanged
}

// A back/forward traversal can restore a document from BFCache and therefore
// produce no ordinary load event. Send the exact history command once and
// confirm the target entry instead of waiting for an event that may not fire.
func (t *Tab) viewerHistoryAction(direction string) error {
	return t.withTab(func() error {
		return t.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
			h, err := cdp.Call(ctx, c, page.GetNavigationHistory, cdp.Empty{})
			if err != nil {
				return err
			}
			index := h.CurrentIndex
			if direction == "back" {
				index--
			} else {
				index++
			}
			if index < 0 || index >= int64(len(h.Entries)) {
				return errors.New("invalid navigation entry")
			}
			entry := h.Entries[index]
			if _, err = cdp.Call(ctx, c, page.NavigateToHistoryEntry, page.NavigateToHistoryEntryParams{EntryID: entry.ID}); err != nil {
				return err
			}
			timer := time.NewTicker(50 * time.Millisecond)
			defer timer.Stop()
			for {
				current, e := cdp.Call(ctx, c, page.GetNavigationHistory, cdp.Empty{})
				if e == nil && current.CurrentIndex >= 0 && current.CurrentIndex < int64(len(current.Entries)) && current.Entries[current.CurrentIndex].ID == entry.ID {
					u, e := chromedp.Location()(ctx, c)
					if e == nil && u == entry.URL {
						// A restored document keeps its original recorder, but
						// the Runtime context registry and binding epoch may
						// have been replaced by the intervening navigation.
						// Rebind the authenticated recorder for the live document
						// rather than navigating again or replaying cached events.
						if t.hasOwnedRecorder() {
							if err := t.rebindDocumentRecorder(ctx, c); err != nil {
								return fmt.Errorf("history recorder restoration: %w", err)
							}
						}
						return nil
					}
				}
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-timer.C:
				}
			}
		}))
	})
}
