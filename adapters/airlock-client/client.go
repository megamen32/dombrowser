// Package dombrowser connects Airlock applications to an administrator-selected
// browser deployment. The host supplies identity and checks consent on each call.
package dombrowser

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"

	"github.com/airlockrun/agentsdk"
	"github.com/airlockrun/goai/tool"
)

type Client struct {
	call func(context.Context, string, any) (tool.Result, error)
}

func Register(app *agentsdk.Agent) Client {
	h := app.RegisterApp(&agentsdk.App{Slug: "dombrowser", Name: "DOMBrowser", Description: "Open and inspect original websites in personal persistent browser profiles."})
	return Client{call: h.CallTool}
}

type OpenInput struct {
	URL        string `json:"url"`
	Connection string `json:"connection,omitempty"`
	Resume     bool   `json:"resume,omitempty"`
}

type Opened struct {
	Handle    string `json:"handle"`
	ViewerURL string `json:"viewer_url"`
	URL       string `json:"url"`
	Title     string `json:"title"`
}

type ReadInput struct {
	Handle string `json:"handle"`
	Query  string `json:"query,omitempty"`
	Offset int    `json:"offset,omitempty"`
}
type Node struct {
	Ref  string `json:"ref"`
	Role string `json:"role"`
	Name string `json:"name"`
}
type Page struct {
	URL      string `json:"url"`
	Title    string `json:"title"`
	Nodes    []Node `json:"nodes"`
	Total    int    `json:"total"`
	Revision string `json:"revision"`
}
type ClickInput struct {
	Handle   string `json:"handle"`
	Revision string `json:"revision"`
	Ref      string `json:"ref"`
	Name     string `json:"name"`
}
type Receipt struct {
	Clicked bool `json:"clicked"`
}

func invoke[T any](ctx context.Context, c Client, name string, input any) (T, error) {
	var out T
	r, err := c.call(ctx, name, input)
	if err != nil {
		return out, err
	}
	err = json.Unmarshal([]byte(r.Output), &out)
	return out, err
}

func (c Client) Open(ctx context.Context, in OpenInput) (Opened, error) {
	out, err := invoke[Opened](ctx, c, "browser_open", in)
	if err != nil {
		return Opened{}, err
	}
	u, err := url.Parse(out.ViewerURL)
	if err != nil || out.Handle == "" || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.EscapedPath() != "/view" || u.RawQuery != "handle="+url.QueryEscape(out.Handle) || u.Fragment != "" {
		return Opened{}, errors.New("invalid DOMBrowser viewer link")
	}
	return out, nil
}

func (c Client) Snapshot(ctx context.Context, in ReadInput) (Page, error) {
	return invoke[Page](ctx, c, "browser_snapshot", in)
}
func (c Client) Click(ctx context.Context, in ClickInput) (Receipt, error) {
	return invoke[Receipt](ctx, c, "browser_click", in)
}
