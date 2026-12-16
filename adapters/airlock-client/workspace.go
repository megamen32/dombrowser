package dombrowser

import (
	"context"
	"crypto/sha256"
	_ "embed"
	"fmt"
	"html/template"
	"net/http"

	"github.com/airlockrun/agentsdk"
	"github.com/airlockrun/goai/tool"
)

// SiteResolver maps a caller's site selection to an authorized home and profile.
// Never pass a browser-supplied URL through as the home.
type SiteResolver func(context.Context, string) (OpenInput, error)

type SiteQuery struct {
	SiteID string `json:"site_id,omitempty" description:"Site ID from list_sites when multiple workspaces are available. Omit for a single site."`
	Query  string `json:"query,omitempty" description:"Optional text filter on visible page elements, not a search request to the website."`
}

type workspace struct {
	client  Client
	resolve SiteResolver
}

//go:embed embed.js
var embedJS []byte

var script = fmt.Sprintf("dombrowser.%x.js", sha256.Sum256(embedJS))

// RegisterWorkspace adds a private /browser frame and a read-only chat tool.
// Keep the app's original page mounted alongside the frame.
func RegisterWorkspace(app *agentsdk.Agent, resolve SiteResolver) {
	w := workspace{Register(app), resolve}
	app.RegisterStaticAsset(&agentsdk.StaticAsset{Name: script, ContentType: "application/javascript", Data: embedJS})
	app.RegisterRoute(&agentsdk.Route{Method: "GET", Path: "/browser", Handler: w.view, Access: agentsdk.AccessUser, Logging: agentsdk.LoggingOff, Description: "Open the original site in the current user's browser"})
	app.RegisterTool(tool.Typed[SiteQuery, Page]("read_site").Description("Read the current user's original website tab. Use the app's domain tools for structured data.").Execute(w.read).Build(), agentsdk.AccessUser)
}

func (w workspace) open(ctx context.Context, site string) (Opened, error) {
	in, err := w.resolve(ctx, site)
	if err != nil {
		return Opened{}, err
	}
	in.Resume = true
	return w.client.Open(ctx, in)
}

func (w workspace) read(ctx context.Context, q SiteQuery) (Page, error) {
	tab, err := w.open(ctx, q.SiteID)
	if err != nil {
		return Page{}, err
	}
	return w.client.Snapshot(ctx, ReadInput{Handle: tab.Handle, Query: q.Query})
}

var viewer = template.Must(template.New("viewer").Parse(`<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer">
<title>DOMBrowser</title><script defer src="/static/` + script + `"></script>
<style>body{margin:0;color-scheme:light dark;font:16px system-ui}iframe,section{position:fixed;inset:0;border:0;width:100%;height:100%}section{z-index:1;background:Canvas;color:CanvasText;text-align:center;padding-top:12vh}a{padding:10px;display:inline-block}</style></head>
<body>{{if .}}<section id="signin" hidden><p>Для первого входа откройте DOMBrowser в отдельной вкладке.</p>
<a href="{{.}}" target="_blank" rel="noopener noreferrer">Открыть DOMBrowser</a><a href="">Я вошёл, продолжить</a></section>
<iframe id="provider" title="DOMBrowser" src="{{.}}" allow="fullscreen; autoplay"></iframe>
{{else}}<section>Не удалось открыть сайт. Проверьте подключение и выбор проекта.<br><a href="">Повторить</a></section>{{end}}</body></html>`))

func (w workspace) view(rw http.ResponseWriter, r *http.Request) error {
	rw.Header().Set("Cache-Control", "private, no-store")
	rw.Header().Set("Content-Type", "text/html; charset=utf-8")
	tab, err := w.open(r.Context(), r.URL.Query().Get("site"))
	if err != nil {
		rw.WriteHeader(http.StatusBadGateway)
		return viewer.Execute(rw, "")
	}
	return viewer.Execute(rw, tab.ViewerURL)
}
