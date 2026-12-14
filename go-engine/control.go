package engine

import (
	"context"
	"errors"
	"math"

	"github.com/chromedp/cdproto/accessibility"
	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/input"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

func (t *Tab) validPoint(x, y float64) bool {
	return !math.IsNaN(x) && !math.IsNaN(y) && x >= 0 && y >= 0 && x < float64(t.width) && y < float64(t.height)
}

func (t *Tab) ClickAt(x, y float64) error {
	return t.withTab(func() error {
		if !t.validPoint(x, y) {
			return errors.New("point outside viewport")
		}
		return t.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
			return dispatchClickOptions(ctx, c, x, y, "left", 1, 1)
		}))
	})
}
func (t *Tab) ScrollAt(x, y, dx, dy float64) error {
	return t.withTab(func() error {
		if !t.validPoint(x, y) || math.IsNaN(dx) || math.IsNaN(dy) || math.Abs(dx) > 3000 || math.Abs(dy) > 3000 {
			return errors.New("invalid scroll")
		}
		return t.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
			return dispatchWheel(ctx, c, x, y, dx, dy)
		}))
	})
}
func (t *Tab) InsertText(text string) error {
	if len(text) > 8192 {
		return errors.New("input too large")
	}
	return t.withTab(func() error {
		return t.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
			_, err := cdp.Call(ctx, c, input.InsertText, input.InsertTextParams{Text: text})
			return err
		}))
	})
}

func (t *Tab) Key(key string) error {
	action, err := keyAction(key)
	if err != nil {
		return err
	}
	return t.withTab(func() error { return t.run(action) })
}

// Activate selects an already managed tab in Chromium. Only an explicit
// viewer selection calls this; publishing or capturing a background tab does not.
func (t *Tab) Activate() error {
	return t.withTab(func() error {
		ctx, cancel := context.WithTimeout(t.ctx, timeout)
		defer cancel()
		_, err := cdp.Call(ctx, chromedp.FromContext(t.ctx).Browser, target.ActivateTarget,
			target.ActivateTargetParams{TargetID: t.frames.main.id})
		if err == nil && t.session.ViewerTabPolicy() != "" {
			t.session.nativeTabFocus(t, true)
		}
		return err
	})
}

func (t *Tab) JPEG() ([]byte, error) {
	var data []byte
	err := t.withTab(func() error {
		return t.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
			q := int64(65)
			r, err := cdp.Call(ctx, c, page.CaptureScreenshot, page.CaptureScreenshotParams{Format: page.CaptureScreenshotFormatJpeg, Quality: &q})
			data = r.Data
			return err
		}))
	})
	return data, err
}

func (t *Tab) AX() ([]*accessibility.Node, error) {
	var data []*accessibility.Node
	err := t.withTab(func() error {
		return t.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
			r, err := cdp.Call(ctx, c, accessibility.GetFullAXTree, accessibility.GetFullAXTreeParams{})
			data = r.Nodes
			return err
		}))
	})
	return data, err
}

// The generated CDP struct omits zero deltas, but Chromium requires both
// fields for mouseWheel. Explicit JSON fields preserve a stationary axis.
func dispatchWheel(ctx context.Context, c *chromedp.Target, x, y, dx, dy float64) error {
	return c.Call(ctx, input.DispatchMouseEvent.Method, map[string]any{"type": "mouseWheel", "x": x, "y": y, "deltaX": dx, "deltaY": dy}, nil)
}
