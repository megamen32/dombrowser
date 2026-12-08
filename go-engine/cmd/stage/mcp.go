package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/chromedp/cdproto/accessibility"
	"github.com/chromedp/cdproto/cdp"
	engine "github.com/megamen32/dombrowser/go-engine"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type toolArgs struct {
	Expression  string  `json:"expression,omitempty"`
	Target      string  `json:"target,omitempty"`
	Value       string  `json:"value,omitempty"`
	ExpectedTab string  `json:"expected_tab,omitempty"`
	UIAck       bool    `json:"ui_ack,omitempty"`
	DX          float64 `json:"dx,omitempty"`
	DY          float64 `json:"dy,omitempty"`

	SessionID string   `json:"session_id,omitempty"`
	Service   string   `json:"service,omitempty"`
	URL       string   `json:"url,omitempty"`
	View      string   `json:"view,omitempty"`
	Query     string   `json:"query,omitempty"`
	Role      string   `json:"role,omitempty"`
	Ref       string   `json:"ref,omitempty"`
	Find      string   `json:"find,omitempty"`
	Offset    int      `json:"offset,omitempty"`
	Limit     int      `json:"limit,omitempty"`
	MaxChars  int      `json:"max_chars,omitempty"`
	After     *int     `json:"after,omitempty"`
	EditID    string   `json:"edit_id,omitempty"`
	Width     int64    `json:"width,omitempty"`
	Height    int64    `json:"height,omitempty"`
	X         *float64 `json:"x,omitempty"`
	Y         *float64 `json:"y,omitempty"`
	Text      string   `json:"text,omitempty"`
	Clear     *bool    `json:"clear,omitempty"`
	Submit    bool     `json:"submit,omitempty"`
	Key       string   `json:"key,omitempty"`
	Repeat    int      `json:"repeat,omitempty"`
	Direction string   `json:"direction,omitempty"`
	Pages     float64  `json:"pages,omitempty"`
	Go        string   `json:"go,omitempty"`
	Action    string   `json:"action,omitempty"`
	TabID     string   `json:"tab_id,omitempty"`
	Observe   string   `json:"observe,omitempty"`
	Gone      string   `json:"gone,omitempty"`
	TimeoutMS int      `json:"timeout_ms,omitempty"`
}

type axLine struct {
	Ref   string `json:"ref,omitempty"`
	Role  string `json:"role"`
	Name  string `json:"name"`
	Value string `json:"value,omitempty"`
}

func val(v *accessibility.Value) string {
	if v == nil {
		return ""
	}
	var s string
	if json.Unmarshal([]byte(v.Value), &s) == nil {
		return s
	}
	return string(v.Value)
}
func lines(tab *engine.Tab) ([]axLine, error) {
	nodes, err := tab.AX()
	if err != nil {
		return nil, err
	}
	out := make([]axLine, 0, len(nodes))
	for _, n := range nodes {
		if n == nil || n.Ignored {
			continue
		}
		role := val(n.Role)
		name := val(n.Name)
		value := val(n.Value)
		if role == "" {
			continue
		}
		ref := ""
		if n.BackendDOMNodeID != 0 {
			ref = fmt.Sprintf("e%d", n.BackendDOMNodeID)
		}
		out = append(out, axLine{Ref: ref, Role: role, Name: name, Value: value})
	}
	return out, nil
}
func filterAX(all []axLine, query, role string) []axLine {
	out := make([]axLine, 0, len(all))
	q := strings.ToLower(query)
	for _, n := range all {
		if role != "" && !strings.EqualFold(n.Role, role) {
			continue
		}
		if q != "" && !strings.Contains(strings.ToLower(n.Name+" "+n.Value), q) {
			continue
		}
		out = append(out, n)
	}
	return out
}
func compact(all []axLine) string {
	var b strings.Builder
	for _, n := range all {
		fmt.Fprintf(&b, "%s %s %q", n.Ref, n.Role, n.Name)
		if n.Value != "" {
			fmt.Fprintf(&b, " = %q", n.Value)
		}
		b.WriteByte('\n')
		if b.Len() > 24000 {
			break
		}
	}
	return b.String()
}
func paginate(all []axLine, offset, limit int) []axLine {
	if offset < 0 {
		offset = 0
	}
	if offset > len(all) {
		offset = len(all)
	}
	if limit < 1 || limit > 200 {
		limit = 80
	}
	return all[offset:min(offset+limit, len(all))]
}
func locate(tab *engine.Tab, a toolArgs) (cdp.BackendNodeID, error) {
	if a.Ref == "" && a.Find == "" {
		return 0, nil
	}
	all, err := lines(tab)
	if err != nil {
		return 0, err
	}
	if a.Ref != "" {
		for _, n := range all {
			if n.Ref == a.Ref {
				v, err := strconv.ParseInt(strings.TrimPrefix(n.Ref, "e"), 10, 64)
				return cdp.BackendNodeID(v), err
			}
		}
		return 0, errors.New("stale or unknown element ref; read browser_snapshot")
	}
	hits := filterAX(all, a.Find, a.Role)
	var exact, partial []axLine
	for _, n := range hits {
		if n.Ref == "" {
			continue
		}
		partial = append(partial, n)
		if strings.EqualFold(n.Name, a.Find) {
			exact = append(exact, n)
		}
	}
	if len(exact) > 0 {
		partial = exact
	}
	if len(partial) != 1 {
		return 0, fmt.Errorf("find matched %d elements; use a ref from browser_snapshot", len(partial))
	}
	v, err := strconv.ParseInt(strings.TrimPrefix(partial[0].Ref, "e"), 10, 64)
	return cdp.BackendNodeID(v), err
}
func result(v any, txt string) *mcp.CallToolResult {
	if txt == "" {
		b, _ := json.Marshal(v)
		txt = string(b)
	}
	return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: txt}}, StructuredContent: v}
}
func textPage(txt string, offset, limit int) (string, int) {
	r := []rune(txt)
	if offset < 0 {
		offset = 0
	}
	if offset > len(r) {
		offset = len(r)
	}
	if limit < 1 || limit > 20000 {
		limit = 4000
	}
	return string(r[offset:min(offset+limit, len(r))]), len(r)
}
func (s *stage) lockMCP(id string) (*session, error) {
	s.mu.Lock()
	st := s.sessions[id]
	s.mu.Unlock()
	if st == nil || !st.mcpOwned {
		return nil, errors.New("unknown or expired MCP session")
	}
	st.mu.Lock()
	if st.closed {
		st.mu.Unlock()
		return nil, errors.New("session closed")
	}
	st.last = time.Now()
	return st, nil
}
func tabState(id string, st *session) map[string]any {
	return map[string]any{"session_id": id, "active_tab": st.active, "tabs": append([]string(nil), st.order...), "public": st.browser.Public()}
}
func observation(id string, st *session, a toolArgs) (*mcp.CallToolResult, error) {
	tab := st.tabs[st.active]
	v := tabState(id, st)
	if a.Observe == "none" {
		return result(v, "ok"), nil
	}
	all, err := lines(tab)
	if err != nil {
		return nil, err
	}
	if st.observed == nil {
		st.observed = map[string][]axLine{}
	}
	old := st.observed[st.active]
	st.observed[st.active] = append([]axLine(nil), all...)
	if a.Observe == "diff" && old != nil {
		before, after := map[axLine]int{}, map[axLine]int{}
		for _, n := range old {
			before[n]++
		}
		for _, n := range all {
			after[n]++
		}
		added, removed := []axLine{}, []axLine{}
		for _, n := range all {
			if before[n] > 0 {
				before[n]--
			} else {
				added = append(added, n)
			}
		}
		for _, n := range old {
			if after[n] > 0 {
				after[n]--
			} else {
				removed = append(removed, n)
			}
		}
		v["added"], v["removed"] = paginate(added, 0, 80), paginate(removed, 0, 80)
		return result(v, "session_id="+id+"\n+ "+compact(paginate(added, 0, 80))+"\n- "+compact(paginate(removed, 0, 80))), nil
	}
	all = filterAX(all, a.Query, a.Role)
	page := paginate(all, a.Offset, a.Limit)
	v["ax"] = page
	v["total"] = len(all)
	return result(v, "session_id="+id+"\n"+compact(page)), nil
}
func (s *stage) tool(ctx context.Context, name string, a toolArgs) (*mcp.CallToolResult, error) {
	if name == "browser_open" {
		if a.Service != "" && a.Service != "demo" && a.Service != "public" {
			return nil, errors.New("supported service aliases: demo, public")
		}
		if a.URL == "" {
			if a.Service == "public" {
				a.URL = "https://example.com/"
			} else {
				a.URL = engine.FixtureURL
			}
		}
		if a.Service == "demo" && !fixtureURL(a.URL) || a.Service == "public" && fixtureURL(a.URL) {
			return nil, errors.New("URL is outside the selected service")
		}
		id, st, err := s.createSession(true, a.URL)
		if err != nil {
			return nil, err
		}
		st.mu.Lock()
		defer st.mu.Unlock()
		r, err := observation(id, st, a)
		if err != nil {
			return nil, err
		}
		if len(s.viewPage) > 0 {
			if v, ok := r.StructuredContent.(map[string]any); ok {
				v["viewer_url"] = "/view#" + s.viewToken(id, "control")
				v["watch_url"] = "/view#" + s.viewToken(id, "watch")
			}
		}
		if len(s.appPage) > 0 {
			r.Meta = mcp.Meta{"services": []map[string]string{{"id": "demo", "start": engine.FixtureURL}}}
		}
		return r, nil
	}
	if name == "browser_wait" {
		return s.waitTool(ctx, a)
	}
	st, err := s.lockMCP(a.SessionID)
	if err != nil {
		return nil, err
	}
	defer st.mu.Unlock()
	if a.ExpectedTab != "" && a.ExpectedTab != st.active {
		return nil, errors.New("active tab changed")
	}
	tab := st.tabs[st.active]
	if tab == nil {
		return nil, errors.New("no active tab")
	}
	if name == "browser_action" {
		// Use the canonical viewer actions for the MCP App, not a second
		// interpretation of rrweb IDs and input acknowledgements.
		if a.Action != "close" && (domRef.MatchString(a.Target) || (a.UIAck && a.Target == "") || a.Action == "display" || a.Action == "resize" || a.Action == "scroll_to" || a.Action == "select" || a.Action == "move" || a.Action == "down" || a.Action == "up") {
			v := viewArgs{SessionID: a.SessionID, Action: a.Action, Target: a.Target, TabID: a.TabID, ExpectedTab: a.ExpectedTab, Value: a.Value, Key: a.Key, URL: a.URL, EditID: a.EditID, DX: a.DX, DY: a.DY, Width: a.Width, Height: a.Height}
			if a.X != nil {
				v.X = *a.X
			}
			if a.Y != nil {
				v.Y = *a.Y
			}
			reply, err := st.viewAction(a.SessionID, v)
			if err != nil {
				return nil, err
			}
			return result(reply, "ok"), nil
		}
		if a.UIAck {
			a.Observe = "none"
		}
		a.Ref = a.Target
		switch a.Action {
		case "click", "click_at":
			name = "browser_click"
		case "fill", "type":
			name = "browser_type"
			a.Text = a.Value
		case "press", "key":
			name = "browser_key"
		case "focus":
			id, err := locate(tab, a)
			if err != nil {
				return nil, err
			}
			if err = tab.FocusBackend(id); err != nil {
				return nil, err
			}
			return observation(a.SessionID, st, a)
		case "wheel":
			if a.X == nil || a.Y == nil {
				return nil, errors.New("x and y are required")
			}
			if err := tab.ScrollAt(*a.X, *a.Y, a.DX, a.DY); err != nil {
				return nil, err
			}
			return observation(a.SessionID, st, a)
		case "navigate":
			name = "browser_navigate"
		case "back", "forward", "reload":
			name = "browser_navigate"
			a.Go = a.Action
		case "close":
			name = "browser_tabs"
			a.Action = "close_session"
		case "tab_new":
			name = "browser_tabs"
			a.Action = "new"
		case "tab_select":
			name = "browser_tabs"
			a.Action = "select"
		case "tab_close":
			name = "browser_tabs"
			a.Action = "close"
		default:
			return nil, errors.New("unsupported preview viewer action")
		}
	}
	if a.Observe == "" && name != "browser_snapshot" && name != "browser_read" && name != "browser_eval" && name != "browser_screenshot" {
		a.Observe = "diff"
	}
	switch name {
	case "browser_eval":
		raw, err := tab.Evaluate(a.Expression)
		if err != nil {
			return nil, err
		}
		txt, total := textPage(raw, 0, a.MaxChars)
		var value any
		if len([]rune(txt)) == total && json.Unmarshal([]byte(txt), &value) == nil {
			return result(map[string]any{"value": value}, txt), nil
		}
		return result(map[string]any{"text": txt, "truncated": len([]rune(txt)) < total}, txt), nil
	case "browser_snapshot":
		switch a.View {
		case "dom":
			f, err := s.batch(a.SessionID, st, a.After, s.engine.ResourceOrigin())
			if err != nil {
				return nil, err
			}
			if err = packEvents(&f); err != nil {
				return nil, err
			}
			r := result(map[string]any{"session_id": f.SessionID, "generation": f.Generation, "tabs": f.Tabs, "active_tab": f.ActiveTab}, "rrweb DOM snapshot")
			r.Meta = mcp.Meta{"mirror": jsonFrame(f)}
			return r, nil
		case "visual":
			v, err := observation(a.SessionID, st, a)
			if err != nil {
				return nil, err
			}
			jpeg, err := tab.JPEG()
			if err != nil {
				return nil, err
			}
			v.Content = append(v.Content, &mcp.ImageContent{Data: jpeg, MIMEType: "image/jpeg"})
			return v, nil
		case "", "ax":
			return observation(a.SessionID, st, a)
		default:
			return nil, errors.New("unsupported snapshot view")
		}
	case "browser_click":
		if a.X != nil && a.Y != nil {
			err = tab.ClickAt(*a.X, *a.Y)
		} else {
			var id cdp.BackendNodeID
			id, err = locate(tab, a)
			if err == nil {
				err = tab.ClickBackend(id)
			}
		}
	case "browser_type":
		var id cdp.BackendNodeID
		id, err = locate(tab, a)
		if err == nil {
			clear := a.Clear == nil || *a.Clear
			err = tab.TypeBackend(id, a.Text, clear, a.Submit)
		}
	case "browser_key":
		var id cdp.BackendNodeID
		id, err = locate(tab, a)
		if err != nil {
			break
		}
		if id != 0 {
			if err = tab.FocusBackend(id); err != nil {
				break
			}
		}
		n := a.Repeat
		if n == 0 {
			n = 1
		}
		if n < 1 || n > 10 {
			return nil, errors.New("repeat must be 1–10")
		}
		for i := 0; i < n; i++ {
			if err = tab.Key(a.Key); err != nil {
				break
			}
		}
	case "browser_scroll":
		var id cdp.BackendNodeID
		id, err = locate(tab, a)
		if err != nil {
			break
		}
		if id != 0 {
			if err = tab.ScrollBackend(id); err != nil {
				break
			}
			if a.Direction == "" {
				break
			}
		}
		err = tab.ScrollPage(a.Direction, a.Pages)
	case "browser_navigate":
		if a.Go != "" {
			err = tab.HistoryAction(a.Go)
		} else {
			err = tab.Navigate(a.URL)
		}
	case "browser_read":
		txt, err := tab.PageText()
		if err != nil {
			return nil, err
		}
		page, total := textPage(txt, a.Offset, a.MaxChars)
		return result(map[string]any{"text": page, "total_chars": total}, page), nil
	case "browser_screenshot":
		jpeg, err := tab.JPEG()
		if err != nil {
			return nil, err
		}
		return &mcp.CallToolResult{Content: []mcp.Content{&mcp.ImageContent{Data: jpeg, MIMEType: "image/jpeg"}}}, nil
	case "browser_tabs":
		switch a.Action {
		case "", "list":
		case "new":
			u := a.URL
			if u == "" {
				if st.browser.Public() {
					u = "https://example.com/"
				} else {
					u = engine.FixtureURL
				}
			}
			id, err := st.addURL(u)
			if err != nil {
				return nil, err
			}
			st.active = id
		case "select":
			if st.tabs[a.TabID] == nil {
				return nil, errors.New("unknown tab")
			}
			st.active = a.TabID
		case "close":
			id := a.TabID
			if id == "" {
				id = st.active
			}
			if len(st.order) == 1 {
				return nil, errors.New("last tab; use close_session")
			}
			t := st.tabs[id]
			if t == nil {
				return nil, errors.New("unknown tab")
			}
			t.Close()
			delete(st.tabs, id)
			for i, k := range st.order {
				if k == id {
					st.order = append(st.order[:i], st.order[i+1:]...)
					break
				}
			}
			if st.active == id {
				st.active = st.order[0]
			}
		case "close_session":
			s.expire(a.SessionID, st)
			if !st.closed {
				return nil, errors.New("context disposal failed")
			}
			return result(map[string]any{"closed": true}, "session closed"), nil
		default:
			return nil, errors.New("unsupported tab action")
		}
		return observation(a.SessionID, st, a)
	default:
		return nil, errors.New("unsupported tool")
	}
	if err != nil {
		return nil, err
	}
	return observation(a.SessionID, st, a)
}

func (s *stage) waitTool(ctx context.Context, a toolArgs) (*mcp.CallToolResult, error) {
	n := a.TimeoutMS
	if n == 0 {
		n = 10000
	}
	if n < 100 || n > 20000 {
		return nil, errors.New("timeout must be 100–20000ms")
	}
	if a.Text == "" && a.Gone == "" && a.URL == "" {
		return nil, errors.New("set text, gone or url")
	}
	ctx, cancel := context.WithTimeout(ctx, time.Duration(n)*time.Millisecond)
	defer cancel()
	tick := time.NewTicker(200 * time.Millisecond)
	defer tick.Stop()
	for {
		st, err := s.lockMCP(a.SessionID)
		if err != nil {
			return nil, err
		}
		tab := st.tabs[st.active]
		text, err := tab.PageText()
		var url string
		if err == nil {
			url, err = tab.URL()
		}
		if err == nil && (a.Text == "" || strings.Contains(text, a.Text)) && (a.Gone == "" || !strings.Contains(text, a.Gone)) && (a.URL == "" || strings.Contains(url, a.URL)) {
			res, err := observation(a.SessionID, st, a)
			st.mu.Unlock()
			return res, err
		}
		st.mu.Unlock()
		if err != nil {
			return nil, err
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-tick.C:
		}
	}
}

func (s *stage) newMCP(secret string) (http.Handler, error) {
	secret = strings.TrimSpace(secret)
	if len(secret) < 32 {
		return nil, errors.New("dedicated MCP token must have at least 32 characters")
	}
	expected := sha256.Sum256([]byte("Bearer " + secret))
	srv := mcp.NewServer(&mcp.Implementation{Name: "dombrowser-go-preview", Version: "0.3.0"}, nil)
	if len(s.appPage) > 0 {
		s.addAppResource(srv)
	}
	// Use the official SDK for Streamable HTTP, initialize, schema validation
	// and tool results. The Go preview advertises only implemented operations.
	type spec struct {
		name, desc string
		fields     map[string]string
		required   []string
	}
	specs := []spec{
		{"browser_open", "Open an isolated browser. Demo or guarded public HTTP(S), if enabled.", map[string]string{"service": "string", "url": "string"}, nil},
		{"browser_snapshot", "Read compact AX refs, DOM events or JPEG.", map[string]string{"query": "string", "role": "string", "view": "string", "offset": "integer", "limit": "integer", "after": "integer"}, []string{"session_id"}},
		{"browser_click", "Click AX ref/find or viewport x,y.", map[string]string{"ref": "string", "find": "string", "role": "string", "x": "number", "y": "number"}, []string{"session_id"}},
		{"browser_type", "Type into focused field or AX ref/find.", map[string]string{"ref": "string", "find": "string", "role": "string", "text": "string", "clear": "boolean", "submit": "boolean"}, []string{"session_id", "text"}},
		{"browser_key", "Press a supported native key.", map[string]string{"ref": "string", "find": "string", "role": "string", "key": "string", "repeat": "integer"}, []string{"session_id", "key"}},
		{"browser_scroll", "Scroll page or bring an AX ref into view.", map[string]string{"ref": "string", "find": "string", "role": "string", "direction": "string", "pages": "number"}, []string{"session_id"}},
		{"browser_navigate", "Navigate within the session policy, or back/forward/reload.", map[string]string{"url": "string", "go": "string"}, []string{"session_id"}},
		{"browser_read", "Read visible page text, paginated.", map[string]string{"offset": "integer", "max_chars": "integer"}, []string{"session_id"}},
		{"browser_screenshot", "JPEG viewport screenshot.", map[string]string{}, []string{"session_id"}},
		{"browser_wait", "Wait for text, absence, or URL substring (max 20s).", map[string]string{"text": "string", "gone": "string", "url": "string", "timeout_ms": "integer"}, []string{"session_id"}},
		{"browser_eval", "Evaluate a bounded JavaScript expression in the owned page.", map[string]string{"expression": "string", "max_chars": "integer"}, []string{"session_id", "expression"}},
		{"browser_action", "Preview viewer input channel; supports click/fill/focus/press/navigate/close, wheel, key/type, history and tab actions.", map[string]string{"action": "string", "target": "string", "value": "string", "key": "string", "url": "string", "tab_id": "string", "expected_tab": "string", "ui_ack": "boolean", "x": "number", "y": "number", "dx": "number", "dy": "number", "width": "integer", "height": "integer", "edit_id": "string"}, []string{"session_id", "action"}},
		{"browser_tabs", "List/new/select/close tabs or close_session.", map[string]string{"action": "string", "tab_id": "string", "url": "string"}, []string{"session_id"}},
	}
	for _, sp := range specs {
		properties := map[string]any{}
		for k, v := range sp.fields {
			properties[k] = map[string]any{"type": v}
		}
		if sp.name != "browser_open" {
			properties["session_id"] = map[string]any{"type": "string"}
		}
		if sp.name != "browser_open" && sp.name != "browser_read" && sp.name != "browser_screenshot" && sp.name != "browser_snapshot" && sp.name != "browser_eval" {
			properties["observe"] = map[string]any{"type": "string", "enum": []string{"diff", "snapshot", "none"}}
		}
		required := sp.required
		if required == nil {
			required = []string{}
		}
		schema := map[string]any{"type": "object", "properties": properties, "required": required, "additionalProperties": false}
		name := sp.name
		tool := &mcp.Tool{Name: name, Description: sp.desc, InputSchema: schema}
		if len(s.appPage) > 0 {
			switch name {
			case "browser_open":
				tool.Meta = mcp.Meta{"ui": map[string]any{"resourceUri": appResourceURI, "visibility": []string{"app", "model"}}, "openai/outputTemplate": appResourceURI, "openai/widgetAccessible": true}
			case "browser_snapshot":
				tool.Meta = mcp.Meta{"ui": map[string]any{"visibility": []string{"app", "model"}}, "openai/widgetAccessible": true}
			case "browser_action":
				tool.Meta = mcp.Meta{"ui": map[string]any{"visibility": []string{"app"}}, "openai/widgetAccessible": true}
			default:
				tool.Meta = mcp.Meta{"ui": map[string]any{"visibility": []string{"model"}}}
			}
		}
		mcp.AddTool(srv, tool, func(ctx context.Context, _ *mcp.CallToolRequest, a toolArgs) (*mcp.CallToolResult, any, error) {
			r, err := s.tool(ctx, name, a)
			return r, nil, err
		})
	}
	handler := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return srv }, &mcp.StreamableHTTPOptions{Stateless: true, JSONResponse: true})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		actual := sha256.Sum256([]byte(r.Header.Get("Authorization")))
		if subtle.ConstantTimeCompare(actual[:], expected[:]) != 1 {
			w.Header().Set("WWW-Authenticate", "Bearer")
			http.Error(w, "unauthorized", 401)
			return
		}
		if r.Header.Get("Origin") != "" && !viewerOrigin(r) {
			http.Error(w, "invalid origin", 403)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 65536)
		handler.ServeHTTP(w, r)
	}), nil
}
