package engine

import (
	"context"
	"errors"
	"math"
	"strings"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/dom"
	"github.com/chromedp/cdproto/input"
	"github.com/chromedp/chromedp"
)

func (t *Tab) ClickBackend(id cdp.BackendNodeID) error {
	if id == 0 {
		return errors.New("invalid element")
	}
	return t.withTab(func() error {
		return t.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
			if _, err := cdp.Call(ctx, c, dom.ScrollIntoViewIfNeeded, dom.ScrollIntoViewIfNeededParams{BackendNodeID: id}); err != nil {
				return err
			}
			r, err := cdp.Call(ctx, c, dom.GetBoxModel, dom.GetBoxModelParams{BackendNodeID: id})
			if err != nil {
				return err
			}
			if r.Model == nil || len(r.Model.Border) != 8 {
				return errors.New("element has no visible box")
			}
			q := r.Model.Border
			x := (q[0] + q[2] + q[4] + q[6]) / 4
			y := (q[1] + q[3] + q[5] + q[7]) / 4
			if !t.validPoint(x, y) {
				return errors.New("element outside viewport")
			}
			_, err = chromedp.MouseClickXY(x, y)(ctx, c)
			return err
		}))
	})
}

func (t *Tab) FocusBackend(id cdp.BackendNodeID) error {
	if id == 0 {
		return errors.New("invalid element")
	}
	return t.withTab(func() error {
		return t.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
			_, err := cdp.Call(ctx, c, dom.Focus, dom.FocusParams{BackendNodeID: id})
			return err
		}))
	})
}

func (t *Tab) ScrollBackend(id cdp.BackendNodeID) error {
	if id == 0 {
		return errors.New("invalid element")
	}
	return t.withTab(func() error {
		return t.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
			_, err := cdp.Call(ctx, c, dom.ScrollIntoViewIfNeeded, dom.ScrollIntoViewIfNeededParams{BackendNodeID: id})
			return err
		}))
	})
}

func (t *Tab) TypeBackend(id cdp.BackendNodeID, text string, clear, submit bool) error {
	if len(text) > 8192 {
		return errors.New("input too large")
	}
	return t.withTab(func() error {
		return t.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
			if id != 0 {
				if _, err := cdp.Call(ctx, c, dom.Focus, dom.FocusParams{BackendNodeID: id}); err != nil {
					return err
				}
				if clear {
					if _, err := chromedp.KeyEvent("a", chromedp.KeyModifiers(chromedp.ModifierCtrl))(ctx, c); err != nil {
						return err
					}
					if text == "" {
						if _, err := chromedp.KeyEvent("\b")(ctx, c); err != nil {
							return err
						}
					}
				}
			}
			if text != "" {
				if _, err := cdp.Call(ctx, c, input.InsertText, input.InsertTextParams{Text: text}); err != nil {
					return err
				}
			}
			if submit {
				_, err := chromedp.KeyEvent("\r")(ctx, c)
				return err
			}
			return nil
		}))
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
	delta := math.Min(pages*650, 3000)
	switch strings.ToLower(direction) {
	case "down":
		return t.ScrollAt(460, 325, 0, delta)
	case "up":
		return t.ScrollAt(460, 325, 0, -delta)
	case "left":
		return t.ScrollAt(460, 325, -delta, 0)
	case "right":
		return t.ScrollAt(460, 325, delta, 0)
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
