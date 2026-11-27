package panel

import (
	"agent/browser"
	"embed"
	"encoding/json"
	"errors"
	"github.com/airlockrun/agentsdk"
	"net/http"
	"strings"
)

//go:embed web/*
var assets embed.FS

type Panel struct {
	svc     *browser.Service
	streams chan struct{}
}

func New(s *browser.Service) *Panel { return &Panel{svc: s, streams: make(chan struct{}, 16)} }
func html(w http.ResponseWriter, name string) error {
	b, e := assets.ReadFile("web/" + name)
	if e != nil {
		return e
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	_, e = w.Write(b)
	return e
}
func (p *Panel) Home(w http.ResponseWriter, _ *http.Request) error   { return html(w, "index.html") }
func (p *Panel) Viewer(w http.ResponseWriter, _ *http.Request) error { return html(w, "viewer.html") }
func (p *Panel) RegisterAssets(a *agentsdk.Agent) {
	var manifest struct {
		JS    string
		Style string
		Host  string
	}
	data, e := assets.ReadFile("web/viewer-manifest.json")
	if e != nil {
		panic(e)
	}
	if e = json.Unmarshal(data, &manifest); e != nil {
		panic(e)
	}
	for _, name := range []string{manifest.JS, manifest.Style, manifest.Host} {
		b, e := assets.ReadFile("web/" + name)
		if e != nil {
			panic(e)
		}
		content := "application/javascript; charset=utf-8"
		if strings.HasSuffix(name, ".css") {
			content = "text/css; charset=utf-8"
		}
		a.RegisterStaticAsset(&agentsdk.StaticAsset{Name: name, ContentType: content, Data: b})
	}
}

type req struct {
	Kind      string         `json:"kind"`
	Name      string         `json:"name,omitempty"`
	Arguments map[string]any `json:"arguments,omitempty"`
}

func str(a map[string]any, k string) string { x, _ := a[k].(string); return x }
func (p *Panel) RPC(w http.ResponseWriter, r *http.Request) error {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "private, no-store")
	failure := func(e error) error {
		return json.NewEncoder(w).Encode(&browser.Reply{IsError: true, Content: []browser.Content{{Type: "text", Text: e.Error()}}})
	}
	if r.Header.Get("Sec-Fetch-Site") == "cross-site" || !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
		return failure(errors.New("Неверный запрос браузерной панели"))
	}
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 65536))
	d.DisallowUnknownFields()
	var in req
	if e := d.Decode(&in); e != nil {
		return failure(errors.New("Неверный запрос"))
	}
	var out *browser.Reply
	var e error
	ctx := r.Context()
	switch in.Kind {
	case "ensure":
		out, e = p.svc.Ensure(ctx)
	case "current":
		out, e = p.svc.Current(ctx)
	case "tool":
		a := in.Arguments
		if a == nil {
			a = map[string]any{}
		}
		id := str(a, "session_id")
		switch in.Name {
		case "browser_open":
			out, _, e = p.svc.Open(ctx, str(a, "url"))
		case "browser_snapshot":
			var after *int
			if n, ok := a["after"].(float64); ok && n >= 0 && n < 1e12 && float64(int(n)) == n {
				v := int(n)
				after = &v
			}
			if id == "" {
				return failure(errors.New("Не указана текущая вкладка"))
			}
			out, _, e = p.svc.Snapshot(ctx, id, str(a, "view"), after)
		case "browser_action":
			if id == "" {
				return failure(errors.New("Не указана текущая вкладка"))
			}
			allowed := map[string]any{}
			for _, k := range []string{"action", "target", "value", "key", "url", "x", "y", "dx", "dy", "edit_id", "width", "height", "tab_id", "expected_tab"} {
				if v, ok := a[k]; ok {
					allowed[k] = v
				}
			}
			out, _, e = p.svc.Action(ctx, id, allowed)
		default:
			return failure(errors.New("Неизвестный инструмент"))
		}
	default:
		return failure(errors.New("Неизвестный запрос"))
	}
	if e != nil {
		return failure(e)
	}
	return json.NewEncoder(w).Encode(out)
}
