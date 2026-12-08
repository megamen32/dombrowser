package engine

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"strings"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/dom"
	"github.com/chromedp/cdproto/input"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
)

func firstFrame(frame []string) string {
	if len(frame) > 0 {
		return frame[0]
	}
	return ""
}

func (t *Tab) ReadBackend(id cdp.BackendNodeID, frame ...string) (string, error) {
	var text string
	err := t.withNativeTarget(firstFrame(frame), func(ctx context.Context, c *chromedp.Target) error {
		obj, err := backendObject(ctx, c, id)
		if err != nil {
			return err
		}
		defer cdp.Call(ctx, c, runtime.ReleaseObject, runtime.ReleaseObjectParams{ObjectID: obj})
		raw, err := invokeNode(ctx, c, obj, `function(){return (this.innerText||this.textContent||'').slice(0,1000000)}`)
		if err != nil {
			return err
		}
		return json.Unmarshal(raw, &text)
	})
	return text, err
}

func clickOptions(button string, double bool) (string, int, int, error) {
	if button == "" {
		button = "left"
	}
	buttons := map[string]int{"left": 1, "right": 2, "middle": 4}
	mask, ok := buttons[button]
	if !ok {
		return "", 0, 0, errors.New("button must be left, right or middle")
	}
	count := 1
	if double {
		count = 2
	}
	return button, mask, count, nil
}

func dispatchClickOptions(ctx context.Context, c *chromedp.Target, x, y float64, button string, mask, count int) error {
	// Playwright moves the pointer before pressing. That also establishes the
	// compositor's target surface when the destination belongs to an OOPIF.
	if err := c.Call(ctx, input.DispatchMouseEvent.Method, map[string]any{"type": "mouseMoved", "x": x, "y": y, "button": "none", "buttons": 0}, nil); err != nil {
		return err
	}
	for i := 1; i <= count; i++ {
		for _, event := range []string{"mousePressed", "mouseReleased"} {
			buttons := mask
			if event == "mouseReleased" {
				buttons = 0
			}
			if err := c.Call(ctx, input.DispatchMouseEvent.Method, map[string]any{"type": event, "x": x, "y": y, "button": button, "buttons": buttons, "clickCount": i}, nil); err != nil {
				return err
			}
		}
	}
	return nil
}

func (t *Tab) ClickAtWithOptions(x, y float64, button string, double bool) error {
	button, mask, count, err := clickOptions(button, double)
	if err != nil {
		return err
	}
	return t.withNativeTarget("", func(ctx context.Context, c *chromedp.Target) error {
		if !t.validPoint(x, y) {
			return errors.New("point outside viewport")
		}
		return dispatchClickOptions(ctx, nativeInputTarget(ctx, c), x, y, button, mask, count)
	})
}

func (t *Tab) ClickBackendWithOptions(id cdp.BackendNodeID, button string, double bool, frame ...string) error {
	if firstFrame(frame) != "" {
		return errors.New("right/double click inside a frame requires viewport coordinates")
	}
	button, mask, count, err := clickOptions(button, double)
	if err != nil {
		return err
	}
	return t.withNativeTarget("", func(ctx context.Context, c *chromedp.Target) error {
		obj, err := backendObject(ctx, c, id)
		if err != nil {
			return err
		}
		defer cdp.Call(ctx, c, runtime.ReleaseObject, runtime.ReleaseObjectParams{ObjectID: obj})
		x, y, err := nativeClickablePoint(ctx, c, obj)
		if err != nil {
			return err
		}
		return dispatchClickOptions(ctx, nativeInputTarget(ctx, c), x, y, button, mask, count)
	})
}

func (t *Tab) ScrollElementBackend(id cdp.BackendNodeID, direction string, pages float64, frame ...string) error {
	if pages == 0 {
		pages = .8
	}
	if math.IsNaN(pages) || math.IsInf(pages, 0) || pages < .1 || pages > 20 {
		return errors.New("pages must be 0.1–20")
	}
	if direction == "" {
		return t.ScrollBackend(id, frame...)
	}
	if !strings.Contains("|down|up|left|right|top|bottom|", "|"+direction+"|") {
		return errors.New("invalid scroll direction")
	}
	return t.withNativeTarget(firstFrame(frame), func(ctx context.Context, c *chromedp.Target) error {
		obj, err := backendObject(ctx, c, id)
		if err != nil {
			return err
		}
		defer cdp.Call(ctx, c, runtime.ReleaseObject, runtime.ReleaseObjectParams{ObjectID: obj})
		_, err = invokeNode(ctx, c, obj, `function(dir,pages){
const h=this.clientHeight*pages,w=this.clientWidth*pages;
if(dir==='top')this.scrollTo({top:0,behavior:'instant'});
else if(dir==='bottom')this.scrollTo({top:this.scrollHeight,behavior:'instant'});
else {const d={down:[0,h],up:[0,-h],left:[-w,0],right:[w,0]}[dir];this.scrollBy({left:d[0],top:d[1],behavior:'instant'});}
return true;}`, direction, pages)
		return err
	})
}

type ScreenshotOptions struct {
	Backend  cdp.BackendNodeID
	FrameID  string
	FullPage bool
	Quality  int
}

func (t *Tab) Screenshot(o ScreenshotOptions) ([]byte, error) {
	if o.Quality == 0 {
		o.Quality = 60
	}
	if o.Quality < 10 || o.Quality > 95 {
		return nil, errors.New("quality must be 10–95")
	}
	if o.Backend != 0 && o.FrameID != "" {
		return nil, errors.New("element screenshots inside frames require a viewport screenshot")
	}
	var data []byte
	err := t.withNativeTarget("", func(ctx context.Context, c *chromedp.Target) error {
		var clip *page.Viewport
		if o.Backend != 0 {
			if _, err := cdp.Call(ctx, c, dom.ScrollIntoViewIfNeeded, dom.ScrollIntoViewIfNeededParams{BackendNodeID: o.Backend}); err != nil {
				return err
			}
			r, err := cdp.Call(ctx, c, dom.GetBoxModel, dom.GetBoxModelParams{BackendNodeID: o.Backend})
			if err != nil {
				return err
			}
			if r.Model == nil || len(r.Model.Border) != 8 {
				return errors.New("element has no visible box")
			}
			q := r.Model.Border
			left, right, top, bottom := q[0], q[0], q[1], q[1]
			for i := 0; i < 8; i += 2 {
				left = math.Min(left, q[i])
				right = math.Max(right, q[i])
				top = math.Min(top, q[i+1])
				bottom = math.Max(bottom, q[i+1])
			}
			scroll, err := chromedp.Evaluate[[]float64](`[scrollX,scrollY]`)(ctx, c)
			if err != nil || len(scroll) != 2 {
				return errors.New("could not read screenshot viewport")
			}
			clip = &page.Viewport{X: math.Max(0, left) + scroll[0], Y: math.Max(0, top) + scroll[1], Width: math.Max(1, right-left), Height: math.Max(1, bottom-top), Scale: 1}
		} else if o.FullPage {
			var layout struct {
				Content struct {
					X      float64 `json:"x"`
					Y      float64 `json:"y"`
					Width  float64 `json:"width"`
					Height float64 `json:"height"`
				} `json:"cssContentSize"`
			}
			if err := c.Call(ctx, page.GetLayoutMetrics.Method, map[string]any{}, &layout); err != nil {
				return err
			}
			clip = &page.Viewport{X: layout.Content.X, Y: layout.Content.Y, Width: layout.Content.Width, Height: layout.Content.Height, Scale: 1}
		}
		if clip != nil && (clip.Width <= 0 || clip.Height <= 0 || clip.Width > 32768 || clip.Height > 32768 || clip.Width*clip.Height > 48_000_000) {
			return errors.New("screenshot area too large; use a smaller region or the viewport")
		}
		quality := int64(o.Quality)
		yes := true
		r, err := cdp.Call(ctx, c, page.CaptureScreenshot, page.CaptureScreenshotParams{Format: page.CaptureScreenshotFormatJpeg, Quality: &quality, Clip: clip, CaptureBeyondViewport: &yes})
		if err != nil {
			return err
		}
		if len(r.Data) > 16*1024*1024 {
			return errors.New("screenshot exceeds the image budget")
		}
		data = r.Data
		return nil
	})
	return data, err
}
