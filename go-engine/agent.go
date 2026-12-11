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
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
)

func (t *Tab) ClickBackend(id cdp.BackendNodeID, frameID ...string) error {
	if id == 0 {
		return errors.New("invalid element")
	}
	return t.withOptionalNativeTarget(frameID, func(ctx context.Context, c *chromedp.Target) error {
		obj, err := backendObject(ctx, c, id)
		if err != nil {
			return err
		}
		defer cdp.Call(ctx, c, runtime.ReleaseObject, runtime.ReleaseObjectParams{ObjectID: obj})
		x, y, err := nativeClickablePoint(ctx, c, obj)
		if err != nil {
			return err
		}
		if !t.validPoint(x, y) {
			return errors.New("element outside viewport")
		}
		return dispatchClickOptions(ctx, nativeInputTarget(ctx, c), x, y, "left", 1, 1)
	})
}

func (t *Tab) FocusBackend(id cdp.BackendNodeID, frameID ...string) error {
	if id == 0 {
		return errors.New("invalid element")
	}
	return t.withOptionalNativeTarget(frameID, func(ctx context.Context, c *chromedp.Target) error {
		_, err := cdp.Call(ctx, c, dom.Focus, dom.FocusParams{BackendNodeID: id})
		return err
	})
}

func (t *Tab) ScrollBackend(id cdp.BackendNodeID, frameID ...string) error {
	if id == 0 {
		return errors.New("invalid element")
	}
	return t.withOptionalNativeTarget(frameID, func(ctx context.Context, c *chromedp.Target) error {
		_, err := cdp.Call(ctx, c, dom.ScrollIntoViewIfNeeded, dom.ScrollIntoViewIfNeededParams{BackendNodeID: id})
		return err
	})
}

func (t *Tab) TypeBackend(id cdp.BackendNodeID, text string, clear, submit bool, frameID ...string) error {
	if len(text) > 8192 {
		return errors.New("input too large")
	}
	return t.withOptionalNativeTarget(frameID, func(ctx context.Context, c *chromedp.Target) error {
		var obj runtime.RemoteObjectID
		if id != 0 {
			var err error
			obj, err = backendObject(ctx, c, id)
			if err != nil {
				return err
			}
		} else {
			r, err := cdp.Call(ctx, c, runtime.Evaluate, runtime.EvaluateParams{Expression: "document.activeElement", ContextID: nativeExecutionContext(ctx)})
			if err != nil {
				return err
			}
			if r.Result == nil || r.Result.ObjectID == "" {
				return errors.New("no editable focused element")
			}
			obj = r.Result.ObjectID
		}
		defer cdp.Call(ctx, c, runtime.ReleaseObject, runtime.ReleaseObjectParams{ObjectID: obj})
		tag, err := invokeNode(ctx, c, obj, `function(){return this.tagName}`)
		if err != nil {
			return err
		}
		if string(tag) == `"SELECT"` {
			raw, err := invokeNode(ctx, c, obj, `function(value){
                 const all=[...this.options].filter(o=>!o.disabled&&!o.parentElement?.disabled);
                 const option=all.find(o=>o.value===value)||all.find(o=>o.label===value||o.textContent.trim()===value)||all.find(o=>(o.label||o.textContent).toLowerCase().includes(value.toLowerCase()));
                 if(!option)throw Error('Option is not available');
                 return option.value;
                }`, text)
			if err != nil {
				return err
			}
			var value string
			if err = json.Unmarshal(raw, &value); err != nil {
				return err
			}
			if err = selectNode(ctx, c, obj, value); err != nil {
				return err
			}
		} else if clear {
			if err := fillNode(ctx, c, obj, text); err != nil {
				return err
			}
		} else {
			if err := validateNode(ctx, c, obj, true); err != nil {
				return err
			}
			if _, err := cdp.Call(ctx, c, dom.Focus, dom.FocusParams{ObjectID: obj}); err != nil {
				return err
			}
			if id != 0 {
				action, _ := keyAction("End")
				if _, err := action(ctx, nativeInputTarget(ctx, c)); err != nil {
					return err
				}
			}
			if text != "" {
				if _, err := cdp.Call(ctx, nativeInputTarget(ctx, c), input.InsertText, input.InsertTextParams{Text: text}); err != nil {
					return err
				}
			}
		}
		if submit {
			_, err := chromedp.KeyEvent("\r")(ctx, nativeInputTarget(ctx, c))
			return err
		}
		return nil
	})
}

func (t *Tab) PageText() (string, error) {
	var out string
	err := t.withTab(func() error {
		return t.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
			var err error
			out, err = chromedp.Evaluate[string]("document.body?.innerText || ''")(ctx, c)
			return err
		}))
	})
	return out, err
}

func (t *Tab) URL() (string, error) {
	var out string
	err := t.withTab(func() error {
		return t.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
			var err error
			out, err = chromedp.Location()(ctx, c)
			return err
		}))
	})
	return out, err
}

func (t *Tab) HistoryAction(goTo string) error {
	if (goTo == "back" || goTo == "forward") && t.session.ViewerTabPolicy() != "" {
		return t.viewerHistoryAction(goTo)
	}
	var a chromedp.Action[chromedp.Void]
	switch goTo {
	case "back":
		a = chromedp.NavigateBack()
	case "forward":
		a = chromedp.NavigateForward()
	case "reload":
		a = chromedp.Reload()
	default:
		return errors.New("invalid history action")
	}
	return t.withTab(func() error { return t.run(a) })
}

func (t *Tab) ScrollPage(direction string, pages float64) error {
	if pages == 0 {
		pages = .8
	}
	if math.IsNaN(pages) || pages < .1 || pages > 20 {
		return errors.New("pages must be 0.1–20")
	}
	var width, height int64
	if err := t.withTab(func() error { width, height = t.width, t.height; return nil }); err != nil {
		return err
	}
	x, y := float64(width)/2, float64(height)/2
	delta := pages * float64(height)
	if strings.EqualFold(direction, "left") || strings.EqualFold(direction, "right") {
		delta = pages * float64(width)
	}
	wheel := func(dx, dy float64) error {
		return t.withTab(func() error {
			return t.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error { return dispatchWheel(ctx, c, x, y, dx, dy) }))
		})
	}
	switch strings.ToLower(direction) {
	case "down":
		return wheel(0, delta)
	case "up":
		return wheel(0, -delta)
	case "left":
		return wheel(-delta, 0)
	case "right":
		return wheel(delta, 0)
	case "top":
		return t.withTab(func() error {
			return t.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
				_, err := chromedp.Evaluate[bool]("window.scrollTo(0,0),true")(ctx, c)
				return err
			}))
		})
	case "bottom":
		return t.withTab(func() error {
			return t.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
				_, err := chromedp.Evaluate[bool]("window.scrollTo(0,document.documentElement.scrollHeight),true")(ctx, c)
				return err
			}))
		})
	default:
		return errors.New("invalid scroll direction")
	}
}
