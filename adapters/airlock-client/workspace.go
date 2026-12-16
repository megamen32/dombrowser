package dombrowser

import (
	"context"
	"crypto/sha256"
	_ "embed"
	"errors"
	"fmt"
	"html/template"
	"net/http"
	"net/url"
	"regexp"
	"strings"

	"github.com/airlockrun/agentsdk"
	"github.com/airlockrun/goai/tool"
	"github.com/megamen32/dombrowser/adapters/airlock-client/internal/accounts"
)

// SiteResolver maps a caller's site selection to an authorized home and account namespace.
type SiteResolver func(context.Context, string) (OpenInput, error)

type SiteQuery struct {
	SiteID string `json:"site_id,omitempty" description:"Site ID from list_sites when multiple workspaces are available. Omit for a single site."`
	Query  string `json:"query,omitempty" description:"Optional text filter on visible page elements, not a search request to the website."`
}

type account struct {
	profile string
	Names   []string
}

type workspace struct {
	call     func(context.Context, string, any) (*agentsdk.MCPToolCallResponse, error)
	resolve  SiteResolver
	accounts func(context.Context, string, string) (account, error)
}

//go:embed embed.js
var embedJS []byte

//go:embed bezbrowser-webmcp.js
var coreJS []byte

var coreScript = fmt.Sprintf("bezbrowser.%x.js", sha256.Sum256(coreJS))

var script = fmt.Sprintf("dombrowser.%x.js", sha256.Sum256(embedJS))

//go:embed workspace.html
var layout string

var viewer = template.Must(template.New("viewer").Parse(layout))

//go:embed shell.html
var shellHTML string

var shell = template.Must(template.New("shell").Parse(shellHTML))

// RegisterAppTab mounts the original HTTP handler as a separately navigable document.
func RegisterAppTab(app *agentsdk.Agent, label string, page agentsdk.RouteHandlerFunc) {
	app.RegisterRoute(&agentsdk.Route{Method: "GET", Path: "/", Handler: appShell(label), Access: agentsdk.AccessUser, Description: "Open the browser workspace"})
	app.RegisterRoute(&agentsdk.Route{Method: "GET", Path: "/app", Handler: page, Access: agentsdk.AccessUser, Description: label})
}

func appShell(label string) agentsdk.RouteHandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) error {
		page := url.URL{Path: "/app", RawQuery: r.URL.RawQuery}
		browser := url.URL{Path: "/browser"}
		if site := r.URL.Query().Get("site"); site != "" {
			browser.RawQuery = url.Values{"site": {site}}.Encode()
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "private, no-store")
		return shell.Execute(w, struct{ Label, Page, Browser string }{label, page.String(), browser.String()})
	}
}

var accountName = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,47}$`)

// RegisterWorkspace embeds the engine directly in the authenticated app.
// Install 00001_browser.sql in the app's migrations before deploying.
func RegisterWorkspace(app *agentsdk.Agent, resolve SiteResolver) {
	engine := app.RegisterMCP(&agentsdk.MCP{Slug: "dombrowser", Name: "DOMBrowser Go", URL: engineOrigin + "/mcp",
		AuthMode: agentsdk.MCPAuthToken, AuthInjection: agentsdk.AuthInjection{Type: agentsdk.AuthInjectBearer}, BindingMode: agentsdk.BindingShared})
	w := workspace{engine.CallTool, resolve, accountStore(accounts.New(app.DB()))}
	app.RegisterStaticAsset(&agentsdk.StaticAsset{Name: script, ContentType: "application/javascript", Data: embedJS})
	app.RegisterStaticAsset(&agentsdk.StaticAsset{Name: coreScript, ContentType: "application/javascript", Data: coreJS})
	app.RegisterRoute(&agentsdk.Route{Method: "GET", Path: "/browser", Handler: w.view, Access: agentsdk.AccessUser, Logging: agentsdk.LoggingOff, Description: "Open the current user's website tab"})
	app.RegisterRoute(&agentsdk.Route{Method: "POST", Path: "/browser", Handler: w.selectAccount, Access: agentsdk.AccessUser, Logging: agentsdk.LoggingOff, Description: "Select a personal browser connection for this site"})
	app.RegisterTool(tool.Typed[SiteQuery, Page]("read_site").Description("Read the current user's original website tab. Use the app's domain tools for structured data.").Execute(w.read).Build(), agentsdk.AccessUser)
}

func accountStore(db *accounts.Queries) func(context.Context, string, string) (account, error) {
	return func(ctx context.Context, site, choice string) (account, error) {
		user, ok := agentsdk.CallerFromContext(ctx).User()
		if !ok || user.ID == "" || site == "" {
			return account{}, errors.New("no personal browser context")
		}
		if choice != "" {
			if err := db.SelectAccount(ctx, accounts.SelectAccountParams{Person: user.ID, Site: site, Name: choice}); err != nil {
				return account{}, err
			}
		} else if err := db.EnsureDefault(ctx, accounts.EnsureDefaultParams{Person: user.ID, Site: site}); err != nil {
			return account{}, err
		}
		rows, err := db.List(ctx, accounts.ListParams{Person: user.ID, Site: site})
		if err != nil {
			return account{}, err
		}
		return currentAccount(rows)
	}
}

func currentAccount(rows []accounts.ListRow) (account, error) {
	if len(rows) == 0 || rows[0].Profile == "" {
		return account{}, errors.New("no browser profile")
	}
	a := account{profile: rows[0].Profile}
	for _, row := range rows {
		a.Names = append(a.Names, row.Name)
	}
	return a, nil
}

func (w workspace) selectAccount(rw http.ResponseWriter, r *http.Request) error {
	name := strings.TrimSpace(r.PostFormValue("connection"))
	if !accountName.MatchString(name) {
		http.Error(rw, "Проверьте название подключения", http.StatusBadRequest)
		return nil
	}
	site := r.URL.Query().Get("site")
	in, err := w.resolve(r.Context(), site)
	if err == nil {
		_, err = w.accounts(r.Context(), in.Connection, name)
	}
	if err != nil {
		http.Error(rw, "Подключение недоступно", http.StatusForbidden)
		return nil
	}
	http.Redirect(rw, r, "/browser?site="+url.QueryEscape(site), http.StatusSeeOther)
	return nil
}

func (w workspace) view(rw http.ResponseWriter, r *http.Request) error {
	rw.Header().Set("Cache-Control", "private, no-store")
	rw.Header().Set("Content-Type", "text/html; charset=utf-8")
	tab, a, err := w.open(r.Context(), r.URL.Query().Get("site"))
	if err != nil {
		rw.WriteHeader(http.StatusBadGateway)
	}
	return viewer.Execute(rw, struct {
		Core, Script, Viewer string
		Names          []string
	}{coreScript, script, tab.Viewer, a.Names})
}
