package engine

import (
	"context"
	"errors"
	"math"

	"github.com/chromedp/cdproto/accessibility"
	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/input"
	"github.com/chromedp/cdproto/page"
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
		return t.run(chromedp.MouseClickXY(x, y))
	})
}
func (t *Tab) ScrollAt(x, y, dx, dy float64) error {
	return t.withTab(func() error {
		if !t.validPoint(x, y) || math.IsNaN(dx) || math.IsNaN(dy) || math.Abs(dx) > 3000 || math.Abs(dy) > 3000 {
			return errors.New("invalid scroll")
		}
		return t.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
			_, err := cdp.Call(ctx, c, input.DispatchMouseEvent, input.DispatchMouseEventParams{Type: input.DispatchMouseEventTypeMouseWheel, X: x, Y: y, DeltaX: dx, DeltaY: dy})
			return err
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
	// Use native Chrome keyboard dispatch, never execute viewer-supplied JS.
	switch key {
	case "Enter", "Backspace", "Delete", "Tab", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", " ":
	default:
		return errors.New("unsupported key")
	}
	return t.withTab(func() error {
		return t.run(chromedp.KeyEvent(keyToCDP(key)))
	})
}

func keyToCDP(key string) string {
	switch key {
	case "Enter":
		return "\r"
	case "Backspace":
		return "\b"
	case "Delete":
		return "\x7f"
	case "Tab":
		return "\t"
	case "Escape":
		return "\x1b"
	case "ArrowLeft":
		return "\u2190"
	case "ArrowRight":
		return "\u2192"
	case "ArrowUp":
		return "\u2191"
	case "ArrowDown":
		return "\u2193"
	case "Home":
		return "\u21f1"
	case "End":
		return "\u21f2"
	}
	return key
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
