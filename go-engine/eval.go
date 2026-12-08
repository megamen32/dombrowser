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

// Evaluate runs in the owned Chromium page. Compile before execution so a
// statement fallback never repeats side effects after a runtime SyntaxError.
func (t *Tab) Evaluate(expression string) (string, error) {
	if expression == "" || len(expression) > 16384 {
		return "", errors.New("invalid JavaScript expression size")
	}
	var out string
	err := t.withTab(func() error {
		return t.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
			expressionBody := "(async()=> (" + expression + "\n))()"
			statementBody := "(async()=> {" + expression + "\n})()"
			body := expressionBody
			var parsed struct {
				ExceptionDetails *runtime.ExceptionDetails `json:"exceptionDetails"`
			}
			if err := c.Call(ctx, runtime.CompileScript.Method, map[string]any{"expression": body, "sourceURL": "", "persistScript": false}, &parsed); err != nil {
				return err
			}
			if parsed.ExceptionDetails != nil {
				body = statementBody
			}
			script := "(async()=>{const v=await " + body + ";const s=JSON.stringify(v);return typeof s==='string'?s.slice(0,50000):'undefined'})()"
			yes := true
			r, err := cdp.Call(ctx, c, runtime.Evaluate, runtime.EvaluateParams{Expression: script, AwaitPromise: &yes, ReturnByValue: &yes, Timeout: 3000})
			if err != nil {
				return err
			}
			if r.ExceptionDetails != nil {
				message := r.ExceptionDetails.Text
				if r.ExceptionDetails.Exception != nil && r.ExceptionDetails.Exception.Description != "" {
					message = r.ExceptionDetails.Exception.Description
				}
				if len(message) > 800 {
					message = message[:800]
				}
				return fmt.Errorf("JavaScript exception: %s", message)
			}
			if r.Result == nil {
				return errors.New("missing JavaScript result")
			}
			return json.Unmarshal([]byte(r.Result.Value), &out)
		}))
	})
	return out, err
}
