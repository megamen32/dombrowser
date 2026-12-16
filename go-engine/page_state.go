package engine

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/chromedp"
)

// Reuse the same page codec as Local, in a world isolated from site scripts.
func (t *Tab) pageStateLocked(url string, saved json.RawMessage) (json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(t.ctx, timeout)
	defer cancel()
	c := chromedp.FromContext(t.ctx).Target
	world, err := cdp.Call(ctx, c, page.CreateIsolatedWorld, page.CreateIsolatedWorldParams{FrameID: cdp.FrameID(c.TargetID), WorldName: "DOMBrowser page state"})
	if err != nil {
		return nil, err
	}
	expected, _ := json.Marshal(url)
	data, _ := json.Marshal(string(saved))
	expr := `(()=>{if(location.href!==` + string(expected) + `)throw Error('Document changed');const codec=` + t.session.engine.storageSource + `;const raw=` + string(data) + `;return codec.pageState(document,location.href,raw?JSON.parse(raw):undefined)})()`
	state, err := storageEval(ctx, c, expr, world.ExecutionContextID)
	if err != nil || len(state) > 256*1024 {
		return nil, errors.New("page state could not be verified in the current document")
	}
	return state, nil
}

func (t *Tab) RestorePageState(url string, saved json.RawMessage) error {
	if len(saved) == 0 {
		return nil
	}
	return t.withTab(func() error { _, err := t.pageStateLocked(url, saved); return err })
}
