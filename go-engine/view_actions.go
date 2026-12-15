package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/dom"
	"github.com/chromedp/cdproto/input"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
)

func (t *Tab) MicrophoneRequests() uint64 { return t.microphoneRequests.Load() }

func (t *Tab) PaintLayout(raw json.RawMessage) (json.RawMessage, error) {
	var rendered json.RawMessage
	err := t.withTab(func() error {
		return t.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
			var err error
			rendered, err = evalPageJSON(ctx, c, `(()=>{const nodes=`+string(raw)+`;document.body.style.cssText='margin:0;overflow:hidden;background:white';document.body.replaceChildren(...nodes.map(({text,style})=>{const el=document.createElement('div');el.style.cssText=style;el.textContent=text;return el}));return Array.from(document.body.children,el=>({text:el.textContent,style:el.style.cssText}))})()`)
			return err
		}))
	})
	return rendered, err
}

type TabInfo struct {
	URL        string `json:"url"`
	Title      string `json:"title"`
	CanBack    bool   `json:"can_back"`
	CanForward bool   `json:"can_forward"`
	Width      int64  `json:"-"`
	Height     int64  `json:"-"`
}

func (t *Tab) Info() (TabInfo, error) {
	var out TabInfo
	err := t.withTab(func() error {
		out.Width, out.Height = t.width, t.height
		return t.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
			var err error
			out.URL, err = chromedp.Location()(ctx, c)
			if err != nil {
				return err
			}
			out.Title, err = chromedp.Title()(ctx, c)
			if err != nil {
				return err
			}
			h, err := cdp.Call(ctx, c, page.GetNavigationHistory, cdp.Empty{})
			if err == nil {
				out.CanBack = h.CurrentIndex > 0
				out.CanForward = int(h.CurrentIndex)+1 < len(h.Entries)
			}
			return nil
		}))
	})
	return out, err
}

func (t *Tab) Resize(width, height int64) error {
	if width < 1 || height < 1 || width > 3840 || height > 2160 {
		return errors.New("invalid viewport")
	}
	return t.withTab(func() error {
		if t.width == width && t.height == height {
			return nil
		}
		if err := t.run(chromedp.EmulateViewport(width, height)); err != nil {
			return err
		}
		t.width, t.height = width, height
		return nil
	})
}

func (t *Tab) Pointer(kind string, x, y float64) error {
	return t.withTab(func() error {
		if !t.validPoint(x, y) {
			return errors.New("point outside viewport")
		}
		return t.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
			p := input.DispatchMouseEventParams{X: x, Y: y}
			switch kind {
			case "move":
				p.Type = input.DispatchMouseEventTypeMouseMoved
			case "down":
				p.Type = input.DispatchMouseEventTypeMousePressed
				p.Button = input.MouseButtonLeft
				p.Buttons = 1
				p.ClickCount = 1
			case "up":
				p.Type = input.DispatchMouseEventTypeMouseReleased
				p.Button = input.MouseButtonLeft
				p.ClickCount = 1
			default:
				return errors.New("invalid pointer action")
			}
			_, err := cdp.Call(ctx, c, input.DispatchMouseEvent, p)
			return err
		}))
	})
}

// The rrweb IDs are independent of AX backend node IDs. Resolve through
// the existing recorder's mirror and execute a bounded native CDP action.
func (t *Tab) DOMAction(kind string, id int64, value, key, edit string, x, y float64) (map[string]any, error) {
	if id < 1 || id > 1<<31 || len(value) > 8192 || len(edit) > 96 {
		return nil, errors.New("invalid DOM action")
	}
	originalID := id
	frameID, localID, err := t.resolveMirrorNode(id)
	if err != nil {
		return nil, err
	}
	id = localID
	out := map[string]any{}
	err = t.withNativeTarget(frameID, func(ctx context.Context, c *chromedp.Target) error {
		nodeExpr := fmt.Sprintf(mirrorNodeExpression, id)
		if kind == "scroll_to" {
			if math.IsNaN(x) || math.IsNaN(y) || math.Abs(x) > 1e7 || math.Abs(y) > 1e7 {
				return errors.New("invalid scroll")
			}
			a, _ := json.Marshal(map[string]any{"id": id, "x": x, "y": y, "edit_id": edit})
			expr := `(async a=>{const w=` + mirrorWindowExpression + `;const n=w.rrweb.record.mirror.getNode(a.id);if(!n)throw Error('Stale DOM node');const target=n.nodeType===9?n.defaultView:n;target.scrollTo({left:a.x,top:a.y,behavior:'instant'});await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));const actual={id:a.id,x:n.nodeType===9?target.scrollX:target.scrollLeft,y:n.nodeType===9?target.scrollY:target.scrollTop,edit_id:a.edit_id};if(a.edit_id)w.__mirrorEmit({type:5,timestamp:Date.now(),data:{tag:'dom-mirror-scroll-ack',payload:actual}});return actual})(` + string(a) + ")"
			v, err := evalPageJSON(ctx, c, expr)
			if err != nil {
				return err
			}
			var scroll map[string]any
			if err = json.Unmarshal(v, &scroll); err != nil {
				return err
			}
			scroll["id"] = originalID
			out["scroll"] = scroll
			return nil
		}
		r, err := cdp.Call(ctx, c, runtime.Evaluate, runtime.EvaluateParams{Expression: nodeExpr, ContextID: nativeExecutionContext(ctx)})
		if err != nil {
			return err
		}
		if r.Result == nil || r.Result.ObjectID == "" || r.ExceptionDetails != nil {
			return errors.New("stale DOM node")
		}
		obj := r.Result.ObjectID
		defer cdp.Call(ctx, c, runtime.ReleaseObject, runtime.ReleaseObjectParams{ObjectID: obj})
		desc, err := cdp.Call(ctx, c, dom.DescribeNode, dom.DescribeNodeParams{ObjectID: obj})
		if err != nil || desc.Node == nil {
			return errors.New("stale DOM node")
		}
		backend := desc.Node.BackendNodeID
		if err = validateNode(ctx, c, obj, kind == "fill"); err != nil {
			return err
		}
		switch kind {
		case "click":
			xx, yy, err := nativeClickablePoint(ctx, c, obj)
			if err != nil {
				return err
			}
			if !t.validPoint(xx, yy) {
				return errors.New("element outside viewport")
			}
			return dispatchClickOptions(ctx, nativeInputTarget(ctx, c), xx, yy, "left", 1, 1)
		case "focus", "press", "fill":
			if _, err = cdp.Call(ctx, c, dom.Focus, dom.FocusParams{BackendNodeID: backend}); err != nil {
				return err
			}
			if kind == "focus" {
				return nil
			}
			if kind == "press" {
				action, e := keyAction(key)
				if e != nil {
					return e
				}
				_, err = action(ctx, nativeInputTarget(ctx, c))
				return err
			}
			if err = fillNode(ctx, c, obj, value); err != nil {
				return err
			}
			if edit != "" {
				a, _ := json.Marshal(map[string]any{"id": id, "edit_id": edit})
				expr := `(async a=>{await new Promise(r=>setTimeout(r,0));const w=` + mirrorWindowExpression + `;const n=w.rrweb.record.mirror.getNode(a.id);if(!n)return null;const p={id:a.id,edit_id:a.edit_id};if(n.tagName==='INPUT'&&n.type==='password')p.masked=true;else p.value=String(n.value??n.textContent??'');w.__mirrorEmit({type:5,timestamp:Date.now(),data:{tag:'dom-mirror-input-ack',payload:p}});return p})(` + string(a) + ")"
				if _, err = evalPageJSON(ctx, c, expr); err != nil {
					return err
				}
				out["edit_id"] = edit
			}
			return nil
		case "select":
			return selectNode(ctx, c, obj, value)
		default:
			return errors.New("unsupported DOM action")
		}
	})
	return out, err
}

func evalPageJSON(ctx context.Context, c *chromedp.Target, expression string) ([]byte, error) {
	yes := true
	r, err := cdp.Call(ctx, c, runtime.Evaluate, runtime.EvaluateParams{Expression: expression, ContextID: nativeExecutionContext(ctx), AwaitPromise: &yes, ReturnByValue: &yes, Timeout: 3000})
	if err != nil {
		return nil, err
	}
	if r.ExceptionDetails != nil || r.Result == nil {
		return nil, errors.New("page action failed")
	}
	return []byte(r.Result.Value), nil
}
