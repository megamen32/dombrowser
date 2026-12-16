package main

// Compatibility edge for the unchanged engine/widget.js and live-host.js.
// The wire contract is the original DOMBrowser protocol, not the preview API.
import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/websocket"
	engine "github.com/megamen32/dombrowser/go-engine"
)

type viewClaims struct {
	Session string `json:"s"`
	Mode    string `json:"m"`
	Exp     int64  `json:"e"`
	Grant   string `json:"g,omitempty"`
	client  bool
}
type viewState struct {
	tab                   string
	generation, sourceGen uint64
	base, cursor, count   int
	displayRevision       uint64
	forcePixels           bool
	changed               chan struct{}
}

func (v *viewState) signal() <-chan struct{} {
	if v.changed == nil {
		v.changed = make(chan struct{})
	}
	return v.changed
}
func (v *viewState) wake() {
	if v.changed != nil {
		close(v.changed)
	}
	v.changed = make(chan struct{})
}
func (s *stage) localResumeURL(id string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, lease := range s.localProfiles {
		if lease.source == id && lease.operation == "" && time.Now().Before(lease.until) {
			mac := hmac.New(sha256.New, s.clientViewKey[:])
			mac.Write([]byte("dombrowser:committed-return:v1:capability\n" + id))
			return s.publicBase + "/?return=" + id + "#" + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
		}
	}
	return ""
}
func (s *stage) viewToken(id, mode string) string {
	return signViewToken(s.viewKey, id, mode)
}
func signViewToken(key [32]byte, id, mode string) string {
	return signGrantedView(key, id, mode, "")
}
func signGrantedView(key [32]byte, id, mode, grant string) string {
	body, _ := json.Marshal(viewClaims{Session: id, Mode: mode, Exp: time.Now().Add(12 * time.Hour).Unix(), Grant: grant})
	raw := base64.RawURLEncoding.EncodeToString(body)
	mac := hmac.New(sha256.New, key[:])
	_, _ = mac.Write([]byte("dombrowser:view:v1\n" + raw))
	return raw + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}
func (s *stage) claims(raw string) (viewClaims, bool) {
	var c viewClaims
	if len(raw) > 1024 {
		return c, false
	}
	parts := strings.Split(raw, ".")
	if len(parts) != 2 {
		return c, false
	}
	mac := hmac.New(sha256.New, s.viewKey[:])
	_, _ = mac.Write([]byte("dombrowser:view:v1\n" + parts[0]))
	sig, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return c, false
	}
	if !hmac.Equal(sig, mac.Sum(nil)) {
		if !s.clientEnabled {
			return c, false
		}
		mac = hmac.New(sha256.New, s.clientViewKey[:])
		_, _ = mac.Write([]byte("dombrowser:view:v1\n" + parts[0]))
		if !hmac.Equal(sig, mac.Sum(nil)) {
			return c, false
		}
		c.client = true
	}
	b, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil || json.Unmarshal(b, &c) != nil || c.Session == "" || (c.Mode != "control" && c.Mode != "watch") || c.Exp <= time.Now().Unix() {
		return c, false
	}
	return c, true
}
func (s *stage) openState(id string, st *session) map[string]any {
	v := st.state(st.active).(map[string]any)
	if len(s.viewPage) > 0 {
		v["viewer_url"] = s.viewerURL(id, "control")
	}
	return v
}
func (s *stage) lockView(c viewClaims) (*session, error) {
	var grants connections
	if c.Grant != "" {
		var err error
		grants, err = s.connectionView(c.Grant)
		if err != nil {
			return nil, errors.New("expired connection")
		}
	}
	s.mu.Lock()
	st := s.sessions[c.Session]
	s.mu.Unlock()
	if st == nil {
		return nil, errors.New("unknown session")
	}
	st.mu.Lock()
	if st.closed || grants != nil && !grants.allows(st.profile, st.profileScope) || c.client != (st.handoff || st.adapterOwned) && !(st.localEligible && !c.client) || st.activationPending() {
		st.mu.Unlock()
		return nil, errors.New("closed session")
	}
	st.clearExpiredReturn()
	if st.returning != nil {
		st.mu.Unlock()
		return nil, errors.New("browser ownership is being transferred")
	}
	st.syncTabs()
	st.touch()
	return st, nil
}

type viewTab struct {
	ID     string `json:"id"`
	Active bool   `json:"active"`
	engine.TabInfo
}
type viewPort struct {
	Width  int64 `json:"width"`
	Height int64 `json:"height"`
}
type canonicalRegion struct {
	X            int64   `json:"x"`
	Y            int64   `json:"y"`
	Width        int64   `json:"width"`
	Height       int64   `json:"height"`
	JPEG         string  `json:"jpeg,omitempty"`
	JPEGSize     int     `json:"jpeg_size,omitempty"`
	NodeID       int64   `json:"nodeId,omitempty"`
	LayoutWidth  float64 `json:"layoutWidth,omitempty"`
	LayoutHeight float64 `json:"layoutHeight,omitempty"`
	jpeg         []byte
}
type canonicalPixels struct {
	Regions  []canonicalRegion `json:"regions"`
	Viewport viewPort          `json:"viewport"`
	Full     bool              `json:"full"`
}
type canonicalFrame struct {
	BrowserCore        bool              `json:"browser_core,omitempty"`
	AgentCursor        *agentCursor      `json:"agent_cursor,omitempty"`
	AllowedModes       []string          `json:"allowedModes"`
	SessionID          string            `json:"session_id"`
	Generation         uint64            `json:"generation"`
	URL                string            `json:"url"`
	Cursor             int               `json:"cursor"`
	Reset              bool              `json:"reset"`
	More               bool              `json:"more"`
	Events             []json.RawMessage `json:"events"`
	EventsGzip         string            `json:"events_gz,omitempty"`
	ActiveTab          string            `json:"active_tab"`
	TabPolicy          string            `json:"tab_policy,omitempty"`
	Tabs               []viewTab         `json:"tabs"`
	Viewport           viewPort          `json:"viewport"`
	Pixels             canonicalPixels   `json:"pixels"`
	DisplayRevision    uint64            `json:"display_revision"`
	ResourceOrigin     string            `json:"resourceOrigin,omitempty"`
	Fallback           bool              `json:"fallback,omitempty"`
	FallbackReason     string            `json:"fallback_reason,omitempty"`
	MicrophoneRequests uint64            `json:"microphone_requests,omitempty"`
	NativeMedia        bool              `json:"native_media,omitempty"`
	ResourceRevision   uint64            `json:"resourceRevision,omitempty"`
}

func (st *session) tabInfo() ([]viewTab, engine.TabInfo, error) {
	out := make([]viewTab, 0, len(st.order))
	var active engine.TabInfo
	for _, id := range st.order {
		t := st.tabs[id]
		if t == nil {
			continue
		}
		info, err := t.Info()
		if err != nil {
			if id == st.active {
				return nil, active, err
			}
			continue
		}
		out = append(out, viewTab{ID: id, Active: id == st.active, TabInfo: info})
		if id == st.active {
			active = info
		}
	}
	return out, active, nil
}
func (s *stage) batch(id string, st *session, after *int, origin string) (canonicalFrame, error) {
	var f canonicalFrame
	st.syncTabs()
	t := st.tabs[st.active]
	if t == nil {
		return f, errors.New("no active tab")
	}
	v := &st.view
	if v.tab != st.active {
		t.ResetNativeMedia()
	}
	b, err := t.MirrorStatus()
	if err != nil {
		return f, err
	}
	if v.tab != st.active || v.sourceGen != b.Generation {
		v.tab = st.active
		v.sourceGen = b.Generation
		v.generation++
		v.base = v.cursor + 1
	}
	v.count = b.Total
	v.cursor = v.base + b.Total
	reset := after == nil || *after < v.base || *after > v.cursor
	start := 0
	if !reset {
		start = *after - v.base
	}
	b, err = t.MirrorLimit(v.sourceGen, start, 3_000_000)
	if err != nil {
		return f, err
	}
	if b.Generation != v.sourceGen || b.Reset {
		// A full snapshot can arrive between reads. Never send new events
		// under the previous generation or apply them to the wrong tab.
		v.sourceGen = b.Generation
		v.generation++
		v.base = v.cursor + 1
		reset = true
		start = 0
	}
	v.count = b.Total
	v.cursor = v.base + b.Total
	tabs, info, err := st.tabInfo()
	if err != nil {
		return f, err
	}
	port := viewPort{info.Width, info.Height}
	f = canonicalFrame{AllowedModes: st.allowedModes(), SessionID: id, Generation: v.generation, URL: info.URL, Cursor: v.base + b.Cursor, Reset: reset, Events: b.Events, More: b.More, ActiveTab: st.active, Tabs: tabs, Viewport: port, Pixels: canonicalPixels{Regions: []canonicalRegion{}, Viewport: port}, DisplayRevision: v.displayRevision, ResourceOrigin: origin}
	f.TabPolicy = st.browser.ViewerTabPolicy()
	f.BrowserCore = t.HasContextWorker()
	f.NativeMedia = s.engine.NativeMediaEnabled()
	f.MicrophoneRequests = t.MicrophoneRequests()
	f.ResourceRevision = t.ResourceRevision()
	if f.Events == nil {
		f.Events = []json.RawMessage{}
	}
	// The history decodes only this wire batch. Unsent events stay compressed.
	fullPixels, err := st.modes.fullPixels(v.forcePixels, b.Ready)
	if err != nil {
		return f, err
	}
	if !fullPixels {
		f.AgentCursor = st.core.visibleCursor(st.active, b.Generation, time.Now())
		// Draw only the real graphical regions on top of the DOM mirror.
		regions, err := t.PixelRegions()
		if err == nil {
			for _, r := range regions {
				f.Pixels.Regions = append(f.Pixels.Regions, canonicalRegion{X: r.X, Y: r.Y, Width: r.Width, Height: r.Height, NodeID: r.NodeID, LayoutWidth: r.LayoutWidth, LayoutHeight: r.LayoutHeight, jpeg: r.JPEG})
			}
		}
		return f, nil
	}
	f.Fallback = true
	f.Reset = true
	f.Events = []json.RawMessage{}
	f.More = false
	f.Pixels.Full = true
	f.FallbackReason = "auto"
	if v.forcePixels {
		f.FallbackReason = "manual"
	}
	jpeg, err := t.JPEG()
	if err != nil {
		return f, err
	}
	f.Pixels.Regions = []canonicalRegion{{Width: port.Width, Height: port.Height, jpeg: jpeg}}
	return f, nil
}
func packEvents(f *canonicalFrame) error {
	if len(f.Events) == 0 {
		return nil
	}
	size := 0
	for _, e := range f.Events {
		size += len(e)
	}
	if size < 16384 {
		return nil
	}
	b, err := json.Marshal(f.Events)
	if err != nil {
		return err
	}
	var buf bytes.Buffer
	z, _ := gzip.NewWriterLevel(&buf, gzip.BestSpeed)
	if _, err = z.Write(b); err != nil {
		return err
	}
	if err = z.Close(); err != nil {
		return err
	}
	f.EventsGzip = base64.StdEncoding.EncodeToString(buf.Bytes())
	f.Events = []json.RawMessage{}
	return nil
}
func jsonFrame(f canonicalFrame) canonicalFrame {
	f.Pixels.Regions = append([]canonicalRegion(nil), f.Pixels.Regions...)
	for i := range f.Pixels.Regions {
		r := &f.Pixels.Regions[i]
		r.JPEG = base64.StdEncoding.EncodeToString(r.jpeg)
	}
	if f.Pixels.Regions == nil {
		f.Pixels.Regions = []canonicalRegion{}
	}
	return f
}
func viewWire(f canonicalFrame) (int, []byte, error) {
	if err := packEvents(&f); err != nil {
		return 0, nil, err
	}
	typ := websocket.TextMessage
	total := 0
	f.Pixels.Regions = append([]canonicalRegion(nil), f.Pixels.Regions...)
	for i := range f.Pixels.Regions {
		r := &f.Pixels.Regions[i]
		r.JPEGSize = len(r.jpeg)
		r.JPEG = ""
		total += len(r.jpeg)
	}
	if f.Pixels.Regions == nil {
		f.Pixels.Regions = []canonicalRegion{}
	}
	if total > 0 {
		typ = websocket.BinaryMessage
	}
	b, err := json.Marshal(map[string]any{"event": "mirror", "id": f.SessionID + ":" + strconv.Itoa(f.Cursor), "value": f})
	if err != nil {
		return 0, nil, err
	}
	if typ == websocket.TextMessage {
		return typ, b, nil
	}
	out := make([]byte, 4+len(b)+total)
	binary.BigEndian.PutUint32(out[:4], uint32(len(b)))
	copy(out[4:], b)
	offset := 4 + len(b)
	for _, r := range f.Pixels.Regions {
		copy(out[offset:], r.jpeg)
		offset += len(r.jpeg)
	}
	return typ, out, nil
}

func (s *stage) origin(r *http.Request) string {
	if u := s.engine.ResourceOrigin(); u != "" {
		return u
	}
	scheme := "http"
	if r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https" {
		scheme = "https"
	}
	return scheme + "://" + r.Host
}
func (s *stage) canonicalHTTP(w http.ResponseWriter, r *http.Request) bool {
	path := r.URL.Path
	if path == "/" {
		if !s.preview {
			http.NotFound(w, r)
			return true
		}
		if r.Method != "GET" {
			w.WriteHeader(405)
			return true
		}
		// Only a launcher. All browser chrome and rendering is the existing
		// generated widget, not another Go-specific interface.
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'")
		_, _ = w.Write([]byte(`<!doctype html><meta charset="utf-8"><title>DOMBrowser</title><p id="status">Подключение DOMBrowser…</p><script>(async()=>{try{const p=new URLSearchParams(location.search);const url=p.get('url')||(p.has('demo')?'https://demo.invalid/fixture':'');const args=url?{url,replace:true}:{public:true};const r=await fetch('/api/open',{method:'POST',headers:{'Content-Type':'application/json','X-DOMBrowser-Stage':'1'},body:JSON.stringify(args)});const data=await r.json();if(!r.ok||!data.viewer_url)throw Error(data.error||'Open failed');location.replace(data.viewer_url)}catch(e){document.getElementById('status').textContent=e.message}})()</script>`))
		return true
	}
	if path == "/view" {
		if r.Method != "GET" {
			w.WriteHeader(405)
			return true
		}
		resources := "'self'"
		if o := s.engine.ResourceOrigin(); o != "" {
			resources = o
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' "+resources+" data:; img-src "+resources+" data: blob:; font-src "+resources+" data:; media-src "+resources+" data: blob:; connect-src 'self'; frame-src 'self' blob: data:; child-src 'self' blob: data:; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'self'")
		_, _ = w.Write(s.viewPage)
		return true
	}
	if !strings.HasPrefix(path, "/view-api/") {
		return false
	}
	if path == "/view-api/ws" {
		s.canonicalWS(w, r)
		return true
	}
	if r.Method != "POST" {
		w.WriteHeader(405)
		return true
	}
	if origin := r.Header.Get("Origin"); origin != "" && !viewerOrigin(r) {
		http.Error(w, "invalid origin", 403)
		return true
	}
	c, ok := s.claims(strings.TrimPrefix(r.Header.Get("Authorization"), "View "))
	if !ok || !strings.HasPrefix(r.Header.Get("Authorization"), "View ") {
		http.Error(w, "invalid or expired viewer link", 401)
		return true
	}
	if path == "/view-api/events" {
		s.canonicalSSE(w, r, c)
		return true
	}
	if path == "/view-api/workspace" {
		s.workspaceHTTP(w, r, c)
		return true
	}
	st, err := s.lockView(c)
	if err != nil {
		if path == "/view-api/hello" && !c.client && c.Mode == "control" {
			if url := s.localResumeURL(c.Session); url != "" {
				writeJSON(w, map[string]any{"structuredContent": map[string]any{"return_url": url, "allowedModes": s.modes.allowedModes()}})
				return true
			}
		}
		http.Error(w, "session unavailable", 404)
		return true
	}
	defer st.mu.Unlock()
	switch path {
	case "/view-api/hello":
		tab := st.tabs[st.active]
		if tab == nil {
			viewError(w, errors.New("no live browser tab"))
			return true
		}
		u, err := tab.URL()
		if err != nil {
			viewError(w, err)
			return true
		}
		writeJSON(w, map[string]any{"content": []any{}, "structuredContent": map[string]any{"session_id": c.Session, "mode": c.Mode, "url": u, "allowedModes": st.allowedModes(), "server_only": !st.handoff && !st.localEligible}})
		return true
	case "/view-api/rpc":
		var req struct {
			Name      string   `json:"name"`
			Arguments viewArgs `json:"arguments"`
		}
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 65536))
		if err := dec.Decode(&req); err != nil {
			http.Error(w, "invalid RPC", 400)
			return true
		}
		a := req.Arguments
		if a.SessionID != c.Session {
			http.Error(w, "wrong session", 403)
			return true
		}
		switch req.Name {
		case "browser_snapshot":
			if a.View != "dom" {
				http.Error(w, "unsupported view", 403)
				return true
			}
			f, err := s.batch(c.Session, st, a.After, s.origin(r))
			if err != nil {
				viewError(w, err)
				return true
			}
			if err = packEvents(&f); err != nil {
				viewError(w, err)
				return true
			}
			f = jsonFrame(f)
			writeJSON(w, map[string]any{"content": []any{}, "structuredContent": map[string]any{"session_id": c.Session, "generation": f.Generation, "tabs": f.Tabs, "active_tab": f.ActiveTab}, "_meta": map[string]any{"mirror": f}})
		case "browser_action":
			if c.Mode != "control" || a.Action == "close" {
				http.Error(w, "control viewer required", 403)
				return true
			}
			reply, err := st.viewAction(c.Session, a)
			if err != nil {
				viewError(w, err)
				return true
			}
			writeJSON(w, map[string]any{"content": []any{}, "structuredContent": reply})
		default:
			http.Error(w, "not allowed", 403)
		}
		return true
	default:
		http.NotFound(w, r)
		return true
	}
}
func viewError(w http.ResponseWriter, err error) {
	msg := err.Error()
	if len(msg) > 600 {
		msg = msg[:600]
	}
	writeJSON(w, map[string]any{"isError": true, "content": []map[string]string{{"type": "text", "text": msg}}})
}

type viewArgs struct {
	SessionID   string   `json:"session_id"`
	View        string   `json:"view"`
	After       *int     `json:"after"`
	Action      string   `json:"action"`
	Target      string   `json:"target"`
	TabID       string   `json:"tab_id"`
	ExpectedTab string   `json:"expected_tab"`
	Value       string   `json:"value"`
	Key         string   `json:"key"`
	URL         string   `json:"url"`
	EditID      string   `json:"edit_id"`
	X           float64  `json:"x"`
	Y           float64  `json:"y"`
	DX          float64  `json:"dx"`
	DY          float64  `json:"dy"`
	Width       int64    `json:"width"`
	Height      int64    `json:"height"`
	MediaTime   *float64 `json:"media_time"`
	MediaRate   *float64 `json:"media_rate"`
	MediaVolume *float64 `json:"media_volume"`
	MediaMuted  *bool    `json:"media_muted"`
}

var domRef = regexp.MustCompile(`^(\d+)\.d(\d+)$`)

func (st *session) viewAction(id string, a viewArgs) (map[string]any, error) {
	if a.Action == "display" {
		if a.Value == "" {
			return nil, errors.New("invalid display mode")
		}
		if _, err := st.modes.nativeMode(a.Value); err != nil {
			return nil, err
		}
	}
	if st.profile != "" {
		st.profileDirty = true
	}
	started := time.Now()
	defer func() { st.metrics.actions.Add(1); st.metrics.actionNanos.Add(uint64(time.Since(started))) }()
	st.clearExpiredReturn()
	if st.returning != nil {
		return nil, errors.New("browser ownership is being transferred")
	}
	// A window may close itself after the viewer last observed it. Creating a
	// replacement needs no current tab; keep stale-tab protection for actions
	// that operate on an existing page.
	recovering := a.Action == "tab_new" && st.tabs[st.active] == nil
	if a.ExpectedTab != "" && a.ExpectedTab != st.active && !recovering && a.Action != "tab_policy" {
		return nil, errors.New("active browser tab changed")
	}
	t := st.tabs[st.active]
	if t == nil && a.Action != "tab_new" {
		return nil, errors.New("no active tab")
	}
	v := &st.view
	if t != nil && strings.HasPrefix(a.Action, "tab_") {
		t.ResetNativeMedia()
	}
	defer v.wake()
	reply := map[string]any{"ok": true, "session_id": id, "generation": v.generation}
	var err error
	switch a.Action {
	case "webmcp":
		if !t.HasContextWorker() || a.ExpectedTab != st.active {
			return nil, errors.New("WebMCP tab unavailable")
		}
		return st.webAction(a.Value)
	case "tab_policy":
		if err := st.browser.SetViewerTabPolicy(a.Value); err != nil {
			return nil, err
		}
		reply["tab_policy"] = st.browser.ViewerTabPolicy()
	case "tab_new":
		if st.browser.ViewerTabPolicy() == "single" && t != nil {
			return nil, errors.New("Включите несколько вкладок в настройках")
		}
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
		tab, err := st.addURL(u)
		if err != nil {
			return nil, err
		}
		st.active = tab
		v.tab = ""
	case "tab_select":
		selected := st.tabs[a.TabID]
		if selected == nil {
			return nil, errors.New("unknown tab")
		}
		if err = selected.Activate(); err != nil {
			return nil, err
		}
		st.active = a.TabID
		v.tab = ""
	case "tab_close":
		tabID := a.TabID
		if tabID == "" {
			tabID = st.active
		}
		tab := st.tabs[tabID]
		if tab == nil {
			return nil, errors.New("unknown tab")
		}
		if len(st.order) == 1 {
			u := engine.FixtureURL
			if st.browser.Public() {
				u = "about:blank"
			}
			err = tab.Navigate(u)
		} else {
			tab.Close()
			delete(st.tabs, tabID)
			delete(st.observed, tabID)
			for i, k := range st.order {
				if k == tabID {
					st.order = append(st.order[:i], st.order[i+1:]...)
					break
				}
			}
			if st.active == tabID {
				st.active = st.order[0]
				v.tab = ""
			}
		}
	case "display":
		if a.Value != "dom" && a.Value != "pixels" {
			return nil, errors.New("invalid display mode")
		}
		v.forcePixels = a.Value == "pixels"
		t.ResetNativeMedia()
		v.displayRevision++
		v.tab = ""
		reply["display_mode"], reply["display_revision"] = a.Value, v.displayRevision
	case "resize":
		err = t.Resize(a.Width, a.Height)
		reply["viewport"] = viewPort{a.Width, a.Height}
	case "navigate":
		err = t.Navigate(a.URL)
	case "back", "forward", "reload":
		err = t.HistoryAction(a.Action)
	case "click_at":
		err = t.ClickAt(a.X, a.Y)
	case "move", "down", "up":
		err = t.Pointer(a.Action, a.X, a.Y)
	case "wheel":
		err = t.ScrollAt(a.X, a.Y, math.Max(-2000, math.Min(2000, a.DX)), math.Max(-2000, math.Min(2000, a.DY)))
	case "key":
		err = t.Key(a.Key)
	case "type":
		err = t.InsertText(a.Value)
	case "media":
		match := domRef.FindStringSubmatch(a.Target)
		if len(match) != 3 {
			return nil, errors.New("invalid media element reference")
		}
		epoch, _ := strconv.ParseUint(match[1], 10, 64)
		node, _ := strconv.ParseInt(match[2], 10, 64)
		if epoch != v.generation || v.tab != st.active || t.MirrorGeneration() != v.sourceGen {
			return nil, errors.New("stale media element; read current snapshot")
		}
		state, e := t.MediaAction(node, v.sourceGen, engine.MediaAction{Operation: a.Value, URL: a.URL, Time: a.MediaTime, Rate: a.MediaRate, Volume: a.MediaVolume, Muted: a.MediaMuted})
		err = e
		reply["native"], reply["paused"], reply["currentTime"], reply["playbackRate"], reply["volume"], reply["muted"] = state.Native, state.Paused, state.CurrentTime, state.PlaybackRate, state.Volume, state.Muted
	case "click", "fill", "select", "focus", "press", "scroll_to":
		match := domRef.FindStringSubmatch(a.Target)
		if len(match) != 3 {
			return nil, errors.New("invalid DOM element reference")
		}
		epoch, _ := strconv.ParseUint(match[1], 10, 64)
		node, _ := strconv.ParseInt(match[2], 10, 64)
		if epoch != v.generation || v.tab != st.active || t.MirrorGeneration() != v.sourceGen {
			return nil, errors.New("stale DOM element; read current snapshot")
		}
		extra, e := t.DOMAction(a.Action, node, a.Value, a.Key, a.EditID, a.X, a.Y)
		err = e
		for k, x := range extra {
			reply[k] = x
		}
	default:
		return nil, errors.New("unsupported viewer action")
	}
	if err != nil {
		return nil, err
	}
	if strings.HasPrefix(a.Action, "tab_") || a.Action == "display" || a.Action == "navigate" || a.Action == "back" || a.Action == "forward" || a.Action == "reload" {
		tabs, info, e := st.tabInfo()
		if e != nil {
			return nil, e
		}
		reply["tabs"], reply["active_tab"], reply["url"] = tabs, st.active, info.URL
	}
	return reply, nil
}

func (s *stage) canonicalStream(ctx context.Context, c viewClaims, origin string, send func(canonicalFrame) error) error {
	st, err := s.lockView(c)
	if err != nil {
		return err
	}
	st.viewers++
	st.mu.Unlock()
	defer func() {
		st.mu.Lock()
		st.viewers--
		// A manual return freezes user actions and closes its stream. That
		// bookkeeping must not invalidate the already prepared state.
		if st.returning == nil && !st.closed {
			st.touch()
		}
		st.mu.Unlock()
	}()
	var after *int
	var previous [32]byte
	for ctx.Err() == nil && c.Exp > time.Now().Unix() {
		st, err := s.lockView(c)
		if err != nil {
			return err
		}
		tabChange := st.browser.TabsSignal()
		var focusChange <-chan struct{}
		if st.adapterOwned {
			focusChange = st.browser.ViewerFocusSignal()
		}
		st.syncTabs()
		change := st.view.signal()
		t := st.tabs[st.active]
		if t == nil {
			st.mu.Unlock()
			return errors.New("no active tab")
		}
		domChange := t.MirrorSignal()
		frame, err := s.batch(c.Session, st, after, origin)
		st.mu.Unlock()
		if err != nil {
			return err
		}
		// Cursor/generation and display mode are included. Deduplicate identical
		// frames, without base64 encoding the JPEG to compute its identity.
		identity, _ := json.Marshal(frame)
		h := sha256.New()
		_, _ = h.Write(identity)
		for _, r := range frame.Pixels.Regions {
			_, _ = h.Write(r.jpeg)
		}
		var hash [32]byte
		copy(hash[:], h.Sum(nil))
		if after == nil || hash != previous {
			if err = send(frame); err != nil {
				return err
			}
			previous = hash
		}
		cursor := frame.Cursor
		after = &cursor
		if frame.More {
			continue
		}
		delay := 10 * time.Second
		if frame.Fallback || len(frame.Pixels.Regions) > 0 {
			delay = 200 * time.Millisecond
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
		case <-change:
		case <-domChange:
		case <-tabChange:
		case <-focusChange:
		case <-timer.C:
		}
		timer.Stop()
	}
	return nil
}
func (s *stage) canonicalWS(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" || !viewerOrigin(r) {
		http.Error(w, "invalid origin", 403)
		return
	}
	var raw string
	valid := false
	for _, p := range websocket.Subprotocols(r) {
		if p == viewerProtocol {
			valid = true
		}
		if strings.HasPrefix(p, "view.") {
			raw = strings.TrimPrefix(p, "view.")
		}
	}
	c, ok := s.claims(raw)
	if !valid || !ok {
		http.Error(w, "invalid viewer token", 401)
		return
	}
	st, err := s.lockView(c)
	if err != nil {
		http.Error(w, "session unavailable", 404)
		return
	}
	st.mu.Unlock()
	select {
	case s.sockets <- struct{}{}:
		defer func() { <-s.sockets }()
	default:
		http.Error(w, "stream capacity", 503)
		return
	}
	upgrader := websocket.Upgrader{Subprotocols: []string{viewerProtocol}, CheckOrigin: viewerOrigin, HandshakeTimeout: 5 * time.Second}
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer ws.Close()
	ctx, cancel := context.WithDeadline(r.Context(), time.Unix(c.Exp, 0))
	defer cancel()
	ws.SetReadLimit(1024)
	_ = ws.SetReadDeadline(time.Now().Add(45 * time.Second))
	ws.SetPongHandler(func(string) error { return ws.SetReadDeadline(time.Now().Add(45 * time.Second)) })
	go func() {
		defer cancel()
		if _, _, err := ws.ReadMessage(); err == nil {
			_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1008, "receive only"), time.Now().Add(time.Second))
		}
	}()
	// WriteControl is safe concurrently with the one data writer.
	go func() {
		ticker := time.NewTicker(15 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(2*time.Second)) != nil {
					cancel()
					return
				}
			}
		}
	}()
	_ = s.canonicalStream(ctx, c, s.origin(r), func(f canonicalFrame) error {
		typ, b, err := viewWire(f)
		if err != nil {
			return err
		}
		_ = ws.SetWriteDeadline(time.Now().Add(5 * time.Second))
		if err := ws.WriteMessage(typ, b); err != nil {
			return err
		}
		st.metrics.viewerBytes.Add(uint64(len(b)))
		return nil
	})
}
func (s *stage) canonicalSSE(w http.ResponseWriter, r *http.Request, c viewClaims) {
	st, err := s.lockView(c)
	if err != nil {
		http.Error(w, "session unavailable", 404)
		return
	}
	st.mu.Unlock()
	select {
	case s.sockets <- struct{}{}:
		defer func() { <-s.sockets }()
	default:
		http.Error(w, "stream capacity", 503)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("X-Accel-Buffering", "no")
	ctl := http.NewResponseController(w)
	_ = ctl.Flush()
	_ = s.canonicalStream(r.Context(), c, s.origin(r), func(f canonicalFrame) error {
		if err := packEvents(&f); err != nil {
			return err
		}
		b, err := json.Marshal(jsonFrame(f))
		if err != nil {
			return err
		}
		_ = ctl.SetWriteDeadline(time.Now().Add(10 * time.Second))
		n, err := fmt.Fprintf(w, "event: mirror\ndata: %s\n\n", b)
		st.metrics.viewerBytes.Add(uint64(n))
		if err != nil {
			return err
		}
		return ctl.Flush()
	})
}
