package engine

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/url"
	"strings"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
)

// Reuse V8 in the browser's existing, trusted about:blank root target.
// This target is never navigated to user pages; it has no public network
// route and is not one of the user's isolated BrowserContexts. No Node
// service, interpreted CSS parser, or additional Chromium is required.
type resourceRewriter struct {
	root context.Context
	slot chan struct{}
}

func parseResourceURL(raw, base string) *url.URL {
	if len(raw) > 24576 || strings.ContainsAny(raw, "\\\x00\r\n\t") {
		return nil
	}
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return nil
	}
	if !u.IsAbs() {
		b, err := url.Parse(base)
		if err != nil {
			return nil
		}
		u = b.ResolveReference(u)
	}
	if u.Host == "" || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Opaque != "" {
		return nil
	}
	if _, err := parsePublicURL(u.String()); err != nil {
		return nil
	}
	return u
}

func resourceURL(prefix, raw string) string {
	u := parseResourceURL(raw, "")
	if u == nil {
		return "about:blank"
	}
	hash := u.EscapedFragment()
	u.Fragment = ""
	u.RawFragment = ""
	result := prefix + base64.RawURLEncoding.EncodeToString([]byte(u.String()))
	if hash != "" {
		result += "#" + hash
	}
	return result
}

func newResourceRewriter(root context.Context, source []byte) (*resourceRewriter, error) {
	if len(source) == 0 || len(source) > 1024*1024 {
		return nil, errors.New("invalid generated rewrite bundle")
	}
	r := &resourceRewriter{root: root, slot: make(chan struct{}, 1)}
	ctx, cancel := context.WithTimeout(root, 10*time.Second)
	defer cancel()
	var ok bool
	err := chromedp.Do(ctx, chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
		var err error
		ok, err = chromedp.Evaluate[bool](string(source)+"\n;typeof rewriteEventJSON==='function'")(ctx, c)
		return err
	}))
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, errors.New("missing generated resource rewriter")
	}
	return r, nil
}

// Only fixed function names are used. Arguments are JSON values encoded
// by Go, never interpolated as executable source from an untrusted page.
func (r *resourceRewriter) invoke(caller context.Context, name string, args ...any) (string, error) {
	select {
	case <-caller.Done():
		return "", caller.Err()
	case <-r.root.Done():
		return "", r.root.Err()
	case r.slot <- struct{}{}:
	}
	defer func() { <-r.slot }()
	ctx, cancel := context.WithTimeout(r.root, 5*time.Second)
	defer cancel()
	stop := context.AfterFunc(caller, cancel)
	defer stop()
	encoded, err := json.Marshal(args)
	if err != nil {
		return "", err
	}
	expr := name + ".apply(null," + string(encoded) + ")"
	var result string
	err = chromedp.Do(ctx, chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
		yes := true
		v, e := cdp.Call(ctx, c, runtime.Evaluate, runtime.EvaluateParams{Expression: expr, ReturnByValue: &yes, Timeout: 3000})
		if e != nil {
			return e
		}
		if v.ExceptionDetails != nil || v.Result == nil {
			return errors.New("resource transformation failed")
		}
		return json.Unmarshal([]byte(v.Result.Value), &result)
	}))
	return result, err
}

func (r *resourceRewriter) rewrite(ctx context.Context, raw, base, prefix, key string, reset bool) (string, error) {
	out, err := r.invoke(ctx, "rewriteEventJSON", raw, base, prefix, key, reset)
	if err != nil {
		return "", err
	}
	if len(out) > maxHistoryBytes || !json.Valid([]byte(out)) {
		return "", errors.New("invalid rewritten DOM event")
	}
	return out, nil
}
func (r *resourceRewriter) rewriteCSS(ctx context.Context, css, base, prefix string) (string, error) {
	out, err := r.invoke(ctx, "rewriteCSSValue", css, base, prefix)
	if err != nil {
		return "", err
	}
	if len(out) > 8*1024*1024 {
		return "", errors.New("rewritten CSS too large")
	}
	return out, nil
}
func (r *resourceRewriter) release(key string) error {
	ctx, cancel := context.WithTimeout(r.root, time.Second)
	defer cancel()
	_, err := r.invoke(ctx, "releaseRewriteIndex", key)
	return err
}

func WithResourceRewrite(bundle []byte, origin string) Option {
	return func(e *Engine) error {
		if origin != "" {
			u, err := url.Parse(origin)
			if err != nil || u.Host == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" || (u.Scheme != "https" && !(u.Scheme == "http" && (u.Hostname() == "localhost" || u.Hostname() == "127.0.0.1"))) {
				return errors.New("invalid resource origin")
			}
		}
		if len(bundle) == 0 || len(bundle) > 1024*1024 {
			return errors.New("invalid generated rewrite bundle")
		}
		e.rewriteSource = append([]byte(nil), bundle...)
		e.resourceOrigin = origin
		e.assets = newResourceCache()
		return nil
	}
}
