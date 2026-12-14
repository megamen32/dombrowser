package engine

import (
	"context"
	"errors"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

// restoreStorageVisibilityLocked is used only for a page visible before its
// storage lease. Chrome's frozen lifecycle calls WasHidden, while active merely
// unfreezes; activating an already selected tab does not call WasShown. A real
// selection transition through an owned empty target restores native visibility
// without a persistent focus override, navigation, or replacement of the source.
// The caller holds Session.mu, serializing the explicit helper permit.
func (s *Session) restoreStorageVisibilityLocked(tab *Tab) (result error) {
	if s.contextClosed() || tab == nil || tab.session != s || tab.ctx == nil || tab.ctx.Err() != nil {
		return ErrClosed
	}
	browserContext, pageContext := chromedp.FromContext(s.root), chromedp.FromContext(tab.ctx)
	if browserContext == nil || browserContext.Browser == nil || pageContext == nil || pageContext.Target == nil {
		return ErrClosed
	}
	original := pageContext.Target.TargetID
	browser := browserContext.Browser
	defer s.expectPage()()
	ctx, stop := context.WithTimeout(s.root, timeout)
	defer stop()
	no := false
	created, err := cdp.Call(ctx, browser, target.CreateTarget, target.CreateTargetParams{
		URL: "about:blank", BrowserContextID: s.id, Background: &no, NewWindow: &no,
	})
	if err != nil {
		return err
	}
	defer func() {
		// Activation can time out independently of target creation. Cleanup gets
		// its own deadline on this exact browser generation and target ID.
		cleanup, cancel := context.WithTimeout(s.root, timeout)
		defer cancel()
		_, closeErr := cdp.Call(cleanup, browser, target.CloseTarget, target.CloseTargetParams{TargetID: created.TargetID})
		// The pinned binding returns cdp.Empty, so a reply does not prove that
		// the exact helper disappeared. Read back this immutable generation
		// with a fresh deadline, including after a lost close response.
		verify, done := context.WithTimeout(s.root, timeout)
		defer done()
		for {
			list, verifyErr := cdp.Call(verify, browser, target.GetTargets, target.GetTargetsParams{})
			if verifyErr != nil {
				result = errors.Join(result, closeErr, verifyErr)
				return
			}
			present := false
			for _, info := range list.TargetInfos {
				if info != nil && info.TargetID == created.TargetID {
					present = true
					break
				}
			}
			if !present {
				return
			}
			select {
			case <-verify.Done():
				result = errors.Join(result, closeErr, errors.New("temporary visibility target was not closed"), verify.Err())
				return
			case <-time.After(20 * time.Millisecond):
			}
		}
	}()
	for _, id := range []target.ID{created.TargetID, original} {
		if _, err := cdp.Call(ctx, browser, target.ActivateTarget, target.ActivateTargetParams{TargetID: id}); err != nil {
			return err
		}
	}
	return nil
}
