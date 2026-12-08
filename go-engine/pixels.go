package engine

import (
	"context"
	"encoding/json"
	"errors"
	"math"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/chromedp"
)

// Shared geometry comes from the original Node engine, at build time.
// Only capture, byte budgeting and transport are implemented in Go.
func WithPixelGeometry(source []byte) Option {
	return func(e *Engine) error {
		if len(source) == 0 || len(source) > 32768 {
			return errors.New("invalid pixel geometry source")
		}
		e.pixelGeometry = string(source)
		return nil
	}
}

type PixelRegion struct {
	X            int64   `json:"x"`
	Y            int64   `json:"y"`
	Width        int64   `json:"width"`
	Height       int64   `json:"height"`
	NodeID       int64   `json:"nodeId,omitempty"`
	LayoutWidth  float64 `json:"layoutWidth,omitempty"`
	LayoutHeight float64 `json:"layoutHeight,omitempty"`
	JPEG         []byte  `json:"-"`
}
type pixelGeometry struct {
	Regions []PixelRegion `json:"regions"`
	Width   int64         `json:"W"`
	Height  int64         `json:"H"`
	ScrollX float64       `json:"scrollX"`
	ScrollY float64       `json:"scrollY"`
}

// Only actual graphical regions are captured in DOM mode; the rest of the
// page remains the original rrweb replay. Keep a bounded byte and region
// budget and discard a frame captured after the DOM generation has changed.
func (t *Tab) PixelRegions() ([]PixelRegion, error) {
	out := []PixelRegion{}
	if t.session.engine.pixelGeometry == "" {
		return out, nil
	}
	err := t.withTab(func() error {
		gen := t.MirrorGeneration()
		return t.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
			semantic, fallback := t.framePixelPolicy(ctx, gen)
			args, _ := json.Marshal(map[string]any{"whole": false, "resourceMode": true, "frameMode": true, "semanticIds": semantic, "fallbackIds": fallback, "nativeMedia": t.readyNativeMedia(gen)})
			g, err := chromedp.Evaluate[pixelGeometry]("("+t.session.engine.pixelGeometry+")("+string(args)+")")(ctx, c)
			if err != nil {
				return err
			}
			if g.Width < 1 || g.Height < 1 || g.Width > 3840 || g.Height > 2160 ||
				math.IsNaN(g.ScrollX) || math.IsNaN(g.ScrollY) || math.Abs(g.ScrollX) > 1e7 || math.Abs(g.ScrollY) > 1e7 {
				return errors.New("invalid graphical geometry")
			}
			remaining := 225000 // 300 KB of the old base64 budget, in raw bytes
			for i, r := range g.Regions {
				if i >= 8 || remaining < 3000 {
					break
				}
				if r.NodeID <= 0 || r.X < 0 || r.Y < 0 || r.Width < 2 || r.Height < 2 ||
					r.X >= g.Width || r.Y >= g.Height || r.Width > g.Width-r.X || r.Height > g.Height-r.Y {
					continue
				}
				clip := &page.Viewport{X: g.ScrollX + float64(r.X), Y: g.ScrollY + float64(r.Y), Width: float64(r.Width), Height: float64(r.Height), Scale: 1}
				q := int64(60)
				surface, beyond := true, false
				p := page.CaptureScreenshotParams{Format: page.CaptureScreenshotFormatJpeg, Quality: &q, Clip: clip, FromSurface: &surface, CaptureBeyondViewport: &beyond}
				shot, err := cdp.Call(ctx, c, page.CaptureScreenshot, p)
				if err != nil {
					continue
				}
				if len(shot.Data) > remaining {
					q = 35
					clip.Scale = .65
					shot, err = cdp.Call(ctx, c, page.CaptureScreenshot, p)
				}
				if err != nil || len(shot.Data) < 4 || len(shot.Data) > remaining {
					continue
				}
				remaining -= len(shot.Data)
				r.JPEG = shot.Data
				out = append(out, r)
			}
			if t.MirrorGeneration() != gen {
				out = []PixelRegion{}
			}
			return nil
		}))
	})
	return out, err
}
