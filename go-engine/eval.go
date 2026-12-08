package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
)

// Evaluate runs in the owned Chromium page, not in the host or server. Only
// MCP's authenticated owner can invoke it. Cap expression, time and result.
func (t *Tab) Evaluate(expression string) (string, error) {
	if expression == "" || len(expression) > 16384 {
		return "", errors.New("invalid JavaScript expression size")
	}
	script := "(async()=>{const v=await (" + expression + ");const s=JSON.stringify(v);return typeof s==='string'?s.slice(0,50000):'null'})()"
	var out string
	err := t.withTab(func() error {
		return t.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
			yes := true
			r, err := cdp.Call(ctx, c, runtime.Evaluate, runtime.EvaluateParams{Expression: script, AwaitPromise: &yes, ReturnByValue: &yes, Timeout: 3000})
			if err != nil {
				return err
			}
			if r.ExceptionDetails != nil {
				return fmt.Errorf("JavaScript exception: %s", r.ExceptionDetails.Text)
			}
			if r.Result == nil {
				return errors.New("missing JavaScript result")
			}
			return json.Unmarshal([]byte(r.Result.Value), &out)
		}))
	})
	return out, err
}
