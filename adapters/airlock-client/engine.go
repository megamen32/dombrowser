package dombrowser

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"

	"github.com/airlockrun/agentsdk"
)

const engineOrigin = "https://dombrowser.bezrabotnyi.com"

type tab struct {
	ID     string `json:"session_id"`
	Viewer string `json:"viewer_url"`
	URL    string `json:"url"`
	Title  string `json:"title"`
}

func validViewer(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && u.User == nil && u.Scheme+"://"+u.Host == engineOrigin && u.EscapedPath() == "/view" && u.RawQuery == "" && u.Fragment != ""
}

func decode(r *agentsdk.MCPToolCallResponse, out any) error {
	if r != nil && !r.IsError {
		if len(r.StructuredContent) > 0 && string(r.StructuredContent) != "null" {
			return json.Unmarshal(r.StructuredContent, out)
		}
		for _, v := range r.Content {
			if v.Type == "text" && json.Valid([]byte(v.Text)) {
				return json.Unmarshal([]byte(v.Text), out)
			}
		}
	}
	return errors.New("DOMBrowser did not return a result")
}

func (w workspace) open(ctx context.Context, site string) (tab, account, error) {
	in, err := w.resolve(ctx, site)
	if err != nil {
		return tab{}, account{}, err
	}
	a, err := w.accounts(ctx, in.Connection, "")
	if err != nil {
		return tab{}, account{}, err
	}
	r, err := w.call(ctx, "browser_open", map[string]any{"url": in.URL, "profile": a.profile, "resume": true})
	if err != nil {
		return tab{}, account{}, err
	}
	var t tab
	if err := decode(r, &t); err != nil {
		return tab{}, account{}, err
	}
	if t.ID == "" || !validViewer(t.Viewer) {
		return tab{}, account{}, errors.New("invalid DOMBrowser viewer")
	}
	return t, a, nil
}

func (w workspace) read(ctx context.Context, q SiteQuery) (Page, error) {
	t, _, err := w.open(ctx, q.SiteID)
	if err != nil {
		return Page{}, err
	}
	r, err := w.call(ctx, "browser_snapshot", map[string]any{"session_id": t.ID, "view": "ax", "limit": 200, "query": q.Query})
	if err != nil {
		return Page{}, err
	}
	var snapshot struct {
		Page
		AX []Node `json:"ax"`
	}
	if err := decode(r, &snapshot); err != nil {
		return Page{}, err
	}
	if len(snapshot.Nodes) == 0 {
		snapshot.Nodes = snapshot.AX
	}
	if snapshot.Nodes == nil {
		snapshot.Nodes = []Node{}
	}
	if snapshot.Title == "" {
		snapshot.Title = t.Title
	}
	if snapshot.URL == "" {
		snapshot.URL = t.URL
	}
	snapshot.Revision = fmt.Sprintf("%x", sha256.Sum256([]byte(t.ID+"\x00"+snapshot.URL)))
	return snapshot.Page, nil
}
