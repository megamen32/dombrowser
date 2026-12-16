package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/chromedp/cdproto/accessibility"
	"github.com/chromedp/cdproto/cdp"
	engine "github.com/megamen32/dombrowser/go-engine"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type toolArgs struct {
	OperationID string `json:"operation_id,omitempty"`
	Connection  string `json:"connection,omitempty"`
	grants      connections
	viewGrant   string
	Profile     string `json:"profile,omitempty"`
	Resume      *bool  `json:"resume,omitempty"`
	boundSite   string
	Expression  string  `json:"expression,omitempty"`
	Target      string  `json:"target,omitempty"`
	Value       string  `json:"value,omitempty"`
	ExpectedTab string  `json:"expected_tab,omitempty"`
	UIAck       bool    `json:"ui_ack,omitempty"`
	DX          float64 `json:"dx,omitempty"`
	DY          float64 `json:"dy,omitempty"`

	SessionID   string   `json:"session_id,omitempty"`
	Service     string   `json:"service,omitempty"`
	URL         string   `json:"url,omitempty"`
	View        string   `json:"view,omitempty"`
	Query       string   `json:"query,omitempty"`
	Role        string   `json:"role,omitempty"`
	Ref         string   `json:"ref,omitempty"`
	Find        string   `json:"find,omitempty"`
	Offset      int      `json:"offset,omitempty"`
	Limit       int      `json:"limit,omitempty"`
	MaxChars    int      `json:"max_chars,omitempty"`
	After       *int     `json:"after,omitempty"`
	EditID      string   `json:"edit_id,omitempty"`
	Width       int64    `json:"width,omitempty"`
	Height      int64    `json:"height,omitempty"`
	X           *float64 `json:"x,omitempty"`
	Y           *float64 `json:"y,omitempty"`
	Text        string   `json:"text,omitempty"`
	Clear       *bool    `json:"clear,omitempty"`
	Submit      bool     `json:"submit,omitempty"`
	Key         string   `json:"key,omitempty"`
	Repeat      int      `json:"repeat,omitempty"`
	Direction   string   `json:"direction,omitempty"`
	Pages       float64  `json:"pages,omitempty"`
	Go          string   `json:"go,omitempty"`
	Action      string   `json:"action,omitempty"`
	TabID       string   `json:"tab_id,omitempty"`
	Observe     string   `json:"observe,omitempty"`
	Gone        string   `json:"gone,omitempty"`
	TimeoutMS   int      `json:"timeout_ms,omitempty"`
	Button      string   `json:"button,omitempty"`
	Double      bool     `json:"double,omitempty"`
	FullPage    bool     `json:"full_page,omitempty"`
	Quality     int      `json:"quality,omitempty"`
	MediaTime   *float64 `json:"media_time,omitempty"`
	MediaRate   *float64 `json:"media_rate,omitempty"`
	MediaVolume *float64 `json:"media_volume,omitempty"`
	MediaMuted  *bool    `json:"media_muted,omitempty"`
}

type axLine struct {
	Ref     string   `json:"ref,omitempty"`
	Role    string   `json:"role"`
	Name    string   `json:"name"`
	Value   string   `json:"value,omitempty"`
	Level   string   `json:"level,omitempty"`
	Flags   []string `json:"flags,omitempty"`
	backend cdp.BackendNodeID
	frame   string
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
	docs, err := tab.AXDocuments()
	if err != nil {
		return nil, err
	}
	out := []axLine{}
	for _, doc := range docs {
		for _, n := range axTreeOrder(doc.Nodes) {
			if n == nil || n.Ignored {
				continue
			}
			role := val(n.Role)
			name := cleanAX(val(n.Name))
			value := cleanAX(val(n.Value))
			if role == "" || strings.Contains("|none|generic|InlineTextBox|LineBreak|RootWebArea|presentation|ignored|", "|"+role+"|") {
				continue
			}
			props := map[string]string{}
			for _, p := range n.Properties {
				if p != nil {
					props[string(p.Name)] = val(p.Value)
				}
			}
			if props["protected"] == "true" {
				value = ""
			}
			ref := ""
			if n.BackendDOMNodeID != 0 && props["disabled"] != "true" && strings.Contains("|button|link|textbox|searchbox|checkbox|radio|switch|combobox|listbox|option|menuitem|menuitemcheckbox|menuitemradio|slider|spinbutton|tab|treeitem|textarea|", "|"+role+"|") {
				ref = fmt.Sprintf("e%d", n.BackendDOMNodeID)
				if doc.Key != "" {
					ref += "@" + doc.Key
				}
			}
			if ref == "" && name == "" && value == "" {
				continue
			}
			flags := []string{}
			for _, k := range []string{"checked", "selected", "expanded", "disabled", "pressed", "required", "focused"} {
				if props[k] == "true" {
					flags = append(flags, k)
				} else if props[k] == "mixed" {
					flags = append(flags, k+"=mixed")
				}
			}
			out = append(out, axLine{Ref: ref, Role: role, Name: name, Value: value, Level: props["level"], Flags: flags, backend: n.BackendDOMNodeID, frame: doc.FrameID})
		}
	}
	filtered := make([]axLine, 0, len(out))
	said := func(i int) string {
		if i < 0 || i >= len(out) || out[i].Role == "StaticText" {
			return ""
		}
		return out[i].Name + " " + out[i].Value
	}
	for i, n := range out {
		if n.Role == "StaticText" && (strings.Contains(said(i-1), n.Name) || strings.Contains(said(i+1), n.Name)) {
			continue
		}
		filtered = append(filtered, n)
	}
	return filtered, nil
}

func cleanAX(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	r := []rune(s)
	if len(r) > 200 {
		return string(r[:199]) + "…"
	}
	return s
}
func axTreeOrder(nodes []*accessibility.Node) []*accessibility.Node {
	byID := map[accessibility.NodeID]*accessibility.Node{}
	children := map[accessibility.NodeID]bool{}
	for _, n := range nodes {
		if n == nil {
			continue
		}
		byID[n.NodeID] = n
		for _, id := range n.ChildIDs {
			children[id] = true
		}
	}
	stack := []*accessibility.Node{}
	for i := len(nodes) - 1; i >= 0; i-- {
		if n := nodes[i]; n != nil && !children[n.NodeID] {
			stack = append(stack, n)
		}
	}
	seen := map[accessibility.NodeID]bool{}
	out := make([]*accessibility.Node, 0, len(nodes))
	for len(stack) > 0 {
		n := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if n == nil || seen[n.NodeID] {
			continue
		}
		seen[n.NodeID] = true
		out = append(out, n)
		for i := len(n.ChildIDs) - 1; i >= 0; i-- {
			stack = append(stack, byID[n.ChildIDs[i]])
		}
	}
	for _, n := range nodes {
		if n != nil && !seen[n.NodeID] {
			out = append(out, n)
		}
	}
	return out
}
func axKey(n axLine) string { b, _ := json.Marshal(n); return string(b) }
func filterAX(all []axLine, query, role string) []axLine {
	out := make([]axLine, 0, len(all))
	q := strings.ToLower(strings.Join(strings.Fields(query), " "))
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
		for _, flag := range n.Flags {
			fmt.Fprintf(&b, " [%s]", flag)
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

type nativeRef struct {
	id    cdp.BackendNodeID
	frame string
}

func locate(tab *engine.Tab, a toolArgs) (nativeRef, error) {
	a.Ref = strings.TrimSpace(a.Ref)
	a.Find = strings.Join(strings.Fields(a.Find), " ")
	if a.Ref == "" && a.Find == "" {
		return nativeRef{}, nil
	}
	all, err := lines(tab)
	if err != nil {
		return nativeRef{}, err
	}
	if a.Ref != "" {
		for _, n := range all {
			if n.Ref == a.Ref {
				return nativeRef{n.backend, n.frame}, nil
			}
		}
		return nativeRef{}, errors.New("stale or unknown element ref; read browser_snapshot")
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
		return nativeRef{}, fmt.Errorf("find matched %d elements; use a ref from browser_snapshot", len(partial))
	}
	return nativeRef{partial[0].backend, partial[0].frame}, nil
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
func (st *session) checkMCPTransfer() error {
	st.clearExpiredReturn()
	if st.returning != nil || st.activationPending() {
		return errors.New("browser ownership is being transferred")
	}
	return nil
}

func (s *stage) lockMCP(id string) (*session, error) {
	return s.lockGrantedMCP(id, nil)
}
func (s *stage) lockGrantedMCP(id string, grants connections) (*session, error) {
	s.mu.Lock()
	st := s.sessions[id]
	s.mu.Unlock()
	if st == nil || !st.mcpOwned {
		return nil, errors.New("unknown or expired MCP session")
	}
	st.mu.Lock()
	if grants != nil && !grants.allows(st.profile, st.profileScope) {
		st.mu.Unlock()
		return nil, errors.New("unknown or expired MCP session")
	}
	if st.closed {
		st.mu.Unlock()
		return nil, errors.New("session closed")
	}
	if err := st.checkMCPTransfer(); err != nil {
		st.mu.Unlock()
		return nil, err
	}
	st.syncTabs()
	st.touch()
	return st, nil
}
func tabState(id string, st *session) map[string]any {
	tabs, info, _ := st.tabInfo()
	return map[string]any{"session_id": id, "service": st.siteName, "active_tab": st.active, "tabs": tabs, "url": info.URL, "title": info.Title, "public": st.browser.Public(), "allowedModes": st.allowedModes()}
}
func observation(id string, st *session, a toolArgs) (*mcp.CallToolResult, error) {
	st.syncTabs()
	tab := st.tabs[st.active]
	if tab == nil {
		return nil, errors.New("no live browser tab")
	}
	v := tabState(id, st)
	if a.Observe == "none" {
		return result(v, "ok"), nil
	}
	var all []axLine
	var err error
	if tab.HasContextWorker() {
		v["driver"] = "BezBrowser"
		if v["url"] != "about:blank" {
			all, err = st.core.snapshot(context.Background(), tab, st.active)
			v["truncated"] = st.core.last.Truncated
		}
	} else {
		all, err = lines(tab)
	}
	if err != nil {
		return nil, err
	}
	if st.observed == nil {
		st.observed = map[string][]axLine{}
	}
	old := st.observed[st.active]
	st.observed[st.active] = append([]axLine(nil), all...)
	if a.Observe == "diff" && old != nil {
		before, after := map[string]int{}, map[string]int{}
		for _, n := range old {
			before[axKey(n)]++
		}
		for _, n := range all {
			after[axKey(n)]++
		}
		added, removed := []axLine{}, []axLine{}
		for _, n := range all {
			if before[axKey(n)] > 0 {
				before[axKey(n)]--
			} else {
				added = append(added, n)
			}
		}
		for _, n := range old {
			if after[axKey(n)] > 0 {
				after[axKey(n)]--
			} else {
				removed = append(removed, n)
			}
		}
		v["added"], v["removed"] = paginate(added, 0, 80), paginate(removed, 0, 80)
		return result(v, "session_id="+id+"\n+ "+compact(paginate(added, 0, 80))+"\n- "+compact(paginate(removed, 0, 80))), nil
	}
	all = filterAX(all, a.Query, a.Role)
	page := paginate(all, a.Offset, a.Limit)
	// Keep the original MCP response field consumed by the JavaScript App
	// and external clients. Preserve ax for existing Go-engine consumers.
	v["nodes"], v["ax"] = page, page
	v["total"] = len(all)
	return result(v, "session_id="+id+"\n"+compact(page)), nil
}
func (s *stage) tool(ctx context.Context, name string, a toolArgs) (*mcp.CallToolResult, error) {
	if name == "browser_open" {
		if a.boundSite != "" {
			if (a.Service != "" && a.Service != a.boundSite) || a.Profile != "" || a.Resume != nil {
				return nil, errors.New("this MCP is bound to the registered site")
			}
			a.Service = a.boundSite
		}
		if a.Profile != "" && a.Resume != nil && *a.Resume && (a.Service == "" || a.Service == "public") && s.profiles != nil {
			s.mu.Lock()
			var source string
			for _, lease := range s.localProfiles {
				if lease.source != "" && lease.profile == a.Profile && lease.operation == "" && time.Now().Before(lease.until) {
					source = lease.source
					break
				}
			}
			s.mu.Unlock()
			if source != "" {
				return result(map[string]any{"session_id": source, "viewer_url": s.viewerURL(source, "control"), "allowedModes": s.modes.allowedModes(), "display_mode": "scramjet"}, "Profile active in Local"), nil
			}
		}
		id, st, err := s.openMCP(a)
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
				v["viewer_url"] = s.grantedViewerURL(id, "control", a.viewGrant)
				v["watch_url"] = s.grantedViewerURL(id, "watch", a.viewGrant)
			}
		}
		if len(s.appPage) > 0 && a.grants == nil {
			services := []map[string]string{{"id": "demo", "start": engine.FixtureURL}}
			if s.sites != nil {
				if list, err := s.sites.services(a.boundSite); err == nil {
					services = list
				}
			}
			r.Meta = mcp.Meta{"services": services}
		}
		return r, nil
	}
	if name == "browser_wait" {
		return s.waitTool(ctx, a)
	}
	if a.boundSite == "" && a.SessionID != "" && (name == "browser_snapshot" || name == "browser_click" || name == "browser_type" || name == "browser_key" || name == "browser_scroll" || name == "browser_navigate" || name == "browser_tabs") {
		if v, err := s.localTool(ctx, name, a); v != nil || err != nil {
			return v, err
		}
	}
	st, err := s.lockGrantedMCP(a.SessionID, a.grants)
	if err != nil {
		return nil, err
	}
	defer st.mu.Unlock()
	if a.boundSite != "" && st.siteName != a.boundSite {
		return nil, errors.New("session is outside this registered site")
	}
	if st.profile != "" && name != "browser_snapshot" && name != "browser_screenshot" && name != "browser_read" {
		st.profileDirty = true
	}
	tab := st.tabs[st.active]
	// A script may close its last window while the client still owns the
	// context. Listing, creating a replacement, and closing the context need
	// no live tab. Keep stale-tab protection whenever a page still exists.
	tabIndependent := (name == "browser_tabs" && (a.Action == "" || a.Action == "list" || a.Action == "new" || a.Action == "close_session")) ||
		(name == "browser_action" && (a.Action == "tab_new" || a.Action == "close"))
	recovering := tab == nil && tabIndependent
	if a.ExpectedTab != "" && a.ExpectedTab != st.active && !recovering {
		return nil, errors.New("active tab changed")
	}
	if tab == nil && !tabIndependent {
		return nil, errors.New("no active tab")
	}
	if name == "browser_action" {
		// Use the canonical viewer actions for the MCP App, not a second
		// interpretation of rrweb IDs and input acknowledgements.
		if a.Action != "close" && (domRef.MatchString(a.Target) || (a.UIAck && a.Target == "") || a.Action == "display" || a.Action == "resize" || a.Action == "scroll_to" || a.Action == "select" || a.Action == "move" || a.Action == "down" || a.Action == "up") {
			v := viewArgs{SessionID: a.SessionID, Action: a.Action, Target: a.Target, TabID: a.TabID, ExpectedTab: a.ExpectedTab, Value: a.Value, Key: a.Key, URL: a.URL, EditID: a.EditID, DX: a.DX, DY: a.DY, Width: a.Width, Height: a.Height, MediaTime: a.MediaTime, MediaRate: a.MediaRate, MediaVolume: a.MediaVolume, MediaMuted: a.MediaMuted}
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
			if err = tab.FocusBackend(id.id, id.frame); err != nil {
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
	if tab.HasContextWorker() {
		switch name {
		case "browser_click", "browser_type", "browser_key", "browser_scroll":
			status, err := st.coreAction(ctx, name, a)
			if err != nil {
				return nil, err
			}
			r, err := observation(a.SessionID, st, a)
			if err != nil {
				return result(map[string]any{"status": status, "observation": "unavailable"}, status), nil
			}
			if v, ok := r.StructuredContent.(map[string]any); ok {
				v["status"] = status
			}
			return r, nil
		}
	}
	switch name {
	case "browser_eval":
		raw, err := tab.Evaluate(a.Expression)
		if err != nil {
			return nil, err
		}
		maxChars := a.MaxChars
		if maxChars == 0 {
			maxChars = 4000
		}
		if maxChars < 100 || maxChars > 50000 {
			return nil, errors.New("max_chars must be 100–50000")
		}
		runes := []rune(raw)
		total := len(runes)
		txt := string(runes[:min(total, maxChars)])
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
			err = tab.ClickAtWithOptions(*a.X, *a.Y, a.Button, a.Double)
		} else {
			var id nativeRef
			id, err = locate(tab, a)
			if err == nil {
				if a.Button != "" || a.Double {
					err = tab.ClickBackendWithOptions(id.id, a.Button, a.Double, id.frame)
				} else {
					err = tab.ClickBackend(id.id, id.frame)
				}
			}
		}
	case "browser_type":
		var id nativeRef
		id, err = locate(tab, a)
		if err == nil {
			if id.id == 0 {
				err = tab.InsertText(a.Text)
				if err == nil && a.Submit {
					err = tab.Key("Enter")
				}
			} else {
				clear := a.Clear == nil || *a.Clear
				err = tab.TypeBackend(id.id, a.Text, clear, a.Submit, id.frame)
			}
		}
	case "browser_key":
		var id nativeRef
		id, err = locate(tab, a)
		if err != nil {
			break
		}
		if id.id != 0 {
			if err = tab.FocusBackend(id.id, id.frame); err != nil {
				break
			}
		}
		n := a.Repeat
		if n == 0 {
			n = 1
		}
		if n < 1 || n > 50 {
			return nil, errors.New("repeat must be 1–50")
		}
		for i := 0; i < n; i++ {
			if err = tab.Key(a.Key); err != nil {
				break
			}
		}
	case "browser_scroll":
		var id nativeRef
		id, err = locate(tab, a)
		if err != nil {
			break
		}
		if id.id != 0 {
			err = tab.ScrollElementBackend(id.id, a.Direction, a.Pages, id.frame)
		} else {
			dir := a.Direction
			if dir == "" {
				dir = "down"
			}
			err = tab.ScrollPage(dir, a.Pages)
		}
	case "browser_navigate":
		if a.Go != "" {
			err = tab.HistoryAction(a.Go)
		} else {
			err = tab.Navigate(a.URL)
		}
	case "browser_read":
		id, err := locate(tab, a)
		if err != nil {
			return nil, err
		}
		var txt string
		if id.id != 0 {
			txt, err = tab.ReadBackend(id.id, id.frame)
		} else {
			txt, err = tab.PageText()
		}
		if err != nil {
			return nil, err
		}
		page, total := textPage(txt, a.Offset, a.MaxChars)
		return result(map[string]any{"text": page, "total_chars": total}, page), nil
	case "browser_screenshot":
		id, err := locate(tab, a)
		if err != nil {
			return nil, err
		}
		jpeg, err := tab.Screenshot(engine.ScreenshotOptions{Backend: id.id, FrameID: id.frame, FullPage: a.FullPage, Quality: a.Quality})
		if err != nil {
			return nil, err
		}
		return &mcp.CallToolResult{Content: []mcp.Content{&mcp.ImageContent{Data: jpeg, MIMEType: "image/jpeg"}}}, nil
	case "browser_tabs":
		switch a.Action {
		case "", "list":
			if tab == nil {
				return result(tabState(a.SessionID, st), "no open tabs"), nil
			}
		case "new":
			u := a.URL
			if u == "" {
				u = st.startURL
			}
			if u == "" {
				if st.browser.Public() {
					u = "about:blank"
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
	if n < 100 || n > 60000 {
		return nil, errors.New("timeout must be 100–60000ms")
	}
	if a.Text == "" && a.Gone == "" && a.URL == "" {
		return nil, errors.New("set text, gone or url")
	}
	ctx, cancel := context.WithTimeout(ctx, time.Duration(n)*time.Millisecond)
	defer cancel()
	tick := time.NewTicker(200 * time.Millisecond)
	defer tick.Stop()
	for {
		st, err := s.lockGrantedMCP(a.SessionID, a.grants)
		if err != nil {
			return nil, err
		}
		if a.boundSite != "" && st.siteName != a.boundSite {
			st.mu.Unlock()
			return nil, errors.New("session is outside this registered site")
		}
		tab := st.tabs[st.active]
		if tab == nil {
			st.mu.Unlock()
			return nil, errors.New("no live browser tab")
		}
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

func (s *stage) newMCP(secret string, bound ...string) (http.Handler, error) {
	if err := validatePublicBase(s.publicBase); err != nil {
		return nil, err
	}
	siteName := ""
	if len(bound) > 0 {
		siteName = bound[0]
	}
	secret = strings.TrimSpace(secret)
	if len(secret) < 32 {
		return nil, errors.New("dedicated MCP token must have at least 32 characters")
	}
	if err := s.pool.validateMCPSecret(secret); err != nil {
		return nil, err
	}
	if s.clientEnabled && s.clientKey == sha256.Sum256([]byte("Engine "+secret)) {
		return nil, errors.New("MCP and client adapter credentials must be distinct")
	}
	s.mcpKey = sha256.Sum256([]byte(secret))
	s.viewKey = sha256.Sum256([]byte("dombrowser:view-key:v1\n" + secret))
	expected := sha256.Sum256([]byte("Bearer " + secret))
	handler, publicHost := s.mcpTransport(siteName, false)
	return s.bearerHandler(handler, publicHost, expected, siteName), nil
}

func (s *stage) mcpTransport(siteName string, scoped bool) (http.Handler, string) {
	srv := mcp.NewServer(&mcp.Implementation{Name: "dom-mirror", Version: "1.0.0"}, nil)
	if len(s.appPage) > 0 && !scoped {
		s.addAppResource(srv, siteName)
	}
	if scoped {
		mcp.AddTool(srv, &mcp.Tool{Name: "browser_connections", Description: "List available connection names for browser_open."}, func(ctx context.Context, _ *mcp.CallToolRequest, _ struct{}) (*mcp.CallToolResult, any, error) {
			access, _ := ctx.Value(grantKey{}).(approvedAccess)
			ids := make([]string, len(access.grants))
			for i, c := range access.grants {
				ids[i] = c.ID
			}
			return result(map[string]any{"connections": ids}, ""), nil, nil
		})
	}
	// Use the official SDK for Streamable HTTP, initialize, schema validation
	// and tool results. The Go preview advertises only implemented operations.
	type spec struct {
		name, desc string
		fields     map[string]string
		required   []string
	}
	specs := []spec{
		{"browser_open", "Open an isolated browser with the original DOM viewer. Registered sites or guarded public HTTP(S); optional persistent profile.", map[string]string{"service": "string", "url": "string", "profile": "string", "resume": "boolean"}, nil},
		{"browser_snapshot", "Read compact AX refs, DOM events or JPEG.", map[string]string{"query": "string", "role": "string", "view": "string", "offset": "integer", "limit": "integer", "after": "integer"}, []string{"session_id"}},
		{"browser_click", "Click AX ref/find or viewport x,y.", map[string]string{"ref": "string", "find": "string", "role": "string", "x": "number", "y": "number", "button": "string", "double": "boolean"}, []string{"session_id"}},
		{"browser_type", "Type into focused field or AX ref/find.", map[string]string{"ref": "string", "find": "string", "role": "string", "text": "string", "clear": "boolean", "submit": "boolean"}, []string{"session_id", "text"}},
		{"browser_key", "Press a supported native key.", map[string]string{"ref": "string", "find": "string", "role": "string", "key": "string", "repeat": "integer"}, []string{"session_id", "key"}},
		{"browser_scroll", "Scroll page or bring an AX ref into view.", map[string]string{"ref": "string", "find": "string", "role": "string", "direction": "string", "pages": "number"}, []string{"session_id"}},
		{"browser_navigate", "Navigate within the session policy, or back/forward/reload.", map[string]string{"url": "string", "go": "string"}, []string{"session_id"}},
		{"browser_read", "Read visible page or element text, paginated.", map[string]string{"ref": "string", "find": "string", "role": "string", "offset": "integer", "max_chars": "integer"}, []string{"session_id"}},
		{"browser_screenshot", "JPEG of the viewport, full page or element.", map[string]string{"ref": "string", "find": "string", "role": "string", "full_page": "boolean", "quality": "integer"}, []string{"session_id"}},
		{"browser_wait", "Wait for text, absence, or URL substring (max 60s).", map[string]string{"text": "string", "gone": "string", "url": "string", "timeout_ms": "integer"}, []string{"session_id"}},
		{"browser_eval", "Evaluate a bounded JavaScript expression in the owned page.", map[string]string{"expression": "string", "max_chars": "integer"}, []string{"session_id", "expression"}},
		{"browser_action", "Original viewer input channel, DOM, media, navigation and tab actions.", map[string]string{"action": "string", "target": "string", "value": "string", "key": "string", "url": "string", "tab_id": "string", "expected_tab": "string", "ui_ack": "boolean", "x": "number", "y": "number", "dx": "number", "dy": "number", "width": "integer", "height": "integer", "edit_id": "string", "media_time": "number", "media_rate": "number", "media_volume": "number", "media_muted": "boolean"}, []string{"session_id", "action"}},
		{"browser_tabs", "List/new/select/close tabs or close_session.", map[string]string{"action": "string", "tab_id": "string", "url": "string"}, []string{"session_id"}},
	}
	for _, sp := range specs {
		properties := map[string]any{}
		for k, v := range sp.fields {
			properties[k] = map[string]any{"type": v}
		}
		if sp.name == "browser_open" && siteName != "" {
			delete(properties, "profile")
			delete(properties, "resume")
			properties["service"] = map[string]any{"type": "string", "enum": []string{siteName}}
		}
		if sp.name == "browser_open" && scoped {
			sp.desc = "Open a granted connection. Omit connection only if exactly one is available."
			properties = map[string]any{"connection": map[string]any{"type": "string", "minLength": 1}}
		}
		if sp.name != "browser_open" {
			properties["session_id"] = map[string]any{"type": "string"}
		}
		switch sp.name {
		case "browser_click", "browser_type", "browser_key", "browser_scroll":
			properties["operation_id"] = map[string]any{"type": "string", "minLength": 1, "maxLength": 160}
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
		if len(s.appPage) > 0 && !scoped {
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
			if scoped {
				access, _ := ctx.Value(grantKey{}).(approvedAccess)
				grants := access.grants
				if len(grants) == 0 {
					return nil, nil, errors.New("no approved connections")
				}
				if name == "browser_open" {
					opened, err := grants.open(a.Connection)
					if err != nil {
						return nil, nil, err
					}
					a = opened
				}
				a.grants = grants
				a.viewGrant = access.view
			}
			a.boundSite = siteName
			r, err := s.tool(ctx, name, a)
			return r, nil, err
		})
	}
	opts := &mcp.StreamableHTTPOptions{Stateless: true, JSONResponse: true}
	publicHost := ""
	if s.publicBase != "" {
		u, _ := url.Parse(s.publicBase)
		publicHost = u.Host
		// The SDK's loopback protection cannot recognize the preserved public
		// Host behind our gateway. Replace it with this exact configured host
		// check, while retaining loopback access and all bearer/origin checks.
		opts.DisableLocalhostProtection = true
	}
	handler := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return srv }, opts)
	return handler, publicHost
}

func (s *stage) bearerHandler(handler http.Handler, publicHost string, expected [32]byte, siteName string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if publicHost != "" && !mcpHostAllowed(r.Host, publicHost) {
			http.Error(w, "invalid Host", 403)
			return
		}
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
		if ids := r.Header.Values("X-DOMBrowser-Session"); len(ids) > 0 {
			if len(ids) != 1 || siteName != "" || s.bezHandler == nil || r.Method != "POST" {
				http.NotFound(w, r)
				return
			}
			st, err := s.lockMCP(ids[0])
			if err != nil {
				http.NotFound(w, r)
				return
			}
			defer st.mu.Unlock()
			if st.siteName != "public" || st.profile != "" {
				http.NotFound(w, r)
				return
			}
			s.bezHandler.ServeHTTP(w, r)
			return
		}
		handler.ServeHTTP(w, r)
	})
}

func mcpHostAllowed(host, publicHost string) bool {
	if strings.EqualFold(host, publicHost) {
		return true
	}
	u := &url.URL{Host: host}
	h := u.Hostname()
	if strings.EqualFold(h, "localhost") {
		return true
	}
	return net.ParseIP(h) != nil && net.ParseIP(h).IsLoopback()
}
