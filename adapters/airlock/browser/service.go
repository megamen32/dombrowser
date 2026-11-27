package browser

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"strings"
	"sync"

	"github.com/airlockrun/agentsdk"
)

type Call func(context.Context, string, any) (*Reply, error)
type Service struct {
	call   Call
	events func(context.Context, string, *int) (io.ReadCloser, error)
	users  sync.Map
}
type active struct {
	mu               sync.Mutex
	id, url, service string
	generation       int
	changed          chan struct{}
}
type SnapshotInput struct {
	FrameID string `json:"frame_id,omitempty" description:"Идентификатор документа из frames; пустой — все доступные документы"`
	Offset  *int   `json:"offset,omitempty" minimum:"0"`
	Limit   *int   `json:"limit,omitempty" minimum:"1" maximum:"200"`
}
type Empty = SnapshotInput
type OpenInput struct {
	URL string `json:"url,omitempty" description:"HTTP(S) URL либо demo для тестовой формы"`
}
type ActionInput struct {
	TabID       string   `json:"tab_id,omitempty"`
	ExpectedTab string   `json:"expected_tab,omitempty"`
	Action      string   `json:"action" enum:"click,fill,select,focus,press,navigate,click_at,wheel,display,close,back,forward,reload,tab_new,tab_select,tab_close"`
	Target      string   `json:"target,omitempty"`
	Value       *string  `json:"value,omitempty"`
	Key         string   `json:"key,omitempty"`
	URL         string   `json:"url,omitempty"`
	X           *float64 `json:"x,omitempty"`
	Y           *float64 `json:"y,omitempty"`
	DX          *float64 `json:"dx,omitempty"`
	DY          *float64 `json:"dy,omitempty"`
}
type Node struct {
	FrameID string `json:"frame_id,omitempty"`
	Role    string `json:"role"`
	Name    string `json:"name,omitempty"`
	Value   string `json:"value,omitempty"`
	Ref     string `json:"ref,omitempty"`
	State   string `json:"state,omitempty"`
}
type Tab struct {
	ID     string `json:"id"`
	URL    string `json:"url"`
	Title  string `json:"title,omitempty"`
	Active bool   `json:"active"`
}
type FrameInfo struct {
	ID    string `json:"id"`
	URL   string `json:"url"`
	Nodes int    `json:"nodes"`
	Main  bool   `json:"main"`
}
type AX struct {
	Frames     []FrameInfo `json:"frames,omitempty"`
	Total      int         `json:"total,omitempty"`
	Offset     int         `json:"offset,omitempty"`
	Tabs       []Tab       `json:"tabs,omitempty"`
	ActiveTab  string      `json:"active_tab,omitempty"`
	URL        string      `json:"url,omitempty"`
	Generation int         `json:"generation,omitempty"`
	Nodes      []Node      `json:"nodes,omitempty"`
	Truncated  bool        `json:"truncated,omitempty"`
	Closed     bool        `json:"closed,omitempty"`
}
type Result struct {
	Frames     []FrameInfo      `json:"frames,omitempty"`
	Total      int              `json:"total,omitempty"`
	Offset     int              `json:"offset,omitempty"`
	Tabs       []Tab            `json:"tabs,omitempty"`
	ActiveTab  string           `json:"active_tab,omitempty"`
	SessionID  string           `json:"session_id"`
	URL        string           `json:"url,omitempty"`
	Service    string           `json:"service,omitempty"`
	Generation int              `json:"generation,omitempty"`
	Nodes      []map[string]any `json:"nodes,omitempty"`
	Truncated  bool             `json:"truncated,omitempty"`
	Closed     bool             `json:"closed,omitempty"`
}

func New(call Call) *Service {
	if call == nil {
		panic("missing native browser client")
	}
	return &Service{call: call}
}
func NewWithEvents(call Call, events func(context.Context, string, *int) (io.ReadCloser, error)) *Service {
	s := New(call)
	s.events = events
	return s
}
func (s *Service) WatchCurrent(ctx context.Context) (*Reply, <-chan struct{}, error) {
	a, e := s.user(ctx)
	if e != nil {
		return nil, nil, e
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	return asResponse(a.result()), a.changed, nil
}
func (s *Service) Invalidate(ctx context.Context, id string) {
	a, e := s.user(ctx)
	if e != nil {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.id == id {
		a.update(Result{Closed: true})
	}
}
func (s *Service) Events(ctx context.Context, id string, after *int) (io.ReadCloser, error) {
	a, e := s.user(ctx)
	if e != nil {
		return nil, e
	}
	a.mu.Lock()
	valid := a.id != "" && a.id == id
	a.mu.Unlock()
	if !valid {
		return nil, errors.New("Вкладка изменилась")
	}
	if s.events == nil {
		return nil, errors.New("Native event stream unavailable")
	}
	return s.events(ctx, id, after)
}
func (s *Service) user(ctx context.Context) (*active, error) {
	c := agentsdk.CallerFromContext(ctx)
	u, ok := c.User()
	if !ok || u.ID == "" || c.Access() != agentsdk.AccessAdmin {
		return nil, errors.New("Требуется личный административный доступ")
	}
	v, _ := s.users.LoadOrStore(u.ID, &active{changed: make(chan struct{})})
	return v.(*active), nil
}
func Normalize(raw string) (string, string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "demo" || raw == "https://demo.invalid/fixture" {
		return "https://demo.invalid/fixture", "demo", nil
	}
	if !strings.Contains(raw, "://") {
		raw = "https://" + raw
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return "", "", errors.New("Введите обычный HTTP(S) URL")
	}
	return u.String(), "public", nil
}
func (s *Service) request(ctx context.Context, name string, args any) (*Reply, Result, error) {
	r, e := s.call(ctx, name, args)
	if e != nil {
		return nil, Result{}, e
	}
	if r == nil {
		return nil, Result{}, errors.New("Нет ответа DOMBrowser")
	}
	if r.IsError {
		for _, c := range r.Content {
			if c.Type == "text" && c.Text != "" {
				return nil, Result{}, errors.New(c.Text)
			}
		}
		return nil, Result{}, errors.New("Ошибка DOMBrowser")
	}
	var out Result
	b := r.StructuredContent
	if len(b) == 0 || string(b) == "null" {
		for _, c := range r.Content {
			if c.Type == "text" {
				b = json.RawMessage(c.Text)
				break
			}
		}
	}
	if e = json.Unmarshal(b, &out); e != nil {
		return nil, Result{}, fmt.Errorf("Неверный ответ DOMBrowser: %w", e)
	}
	return r, out, nil
}
func asResponse(v Result) *Reply {
	b, _ := json.Marshal(v)
	return &Reply{StructuredContent: b, Content: []Content{{Type: "text", Text: string(b)}}}
}
func (a *active) result() Result {
	return Result{SessionID: a.id, URL: a.url, Service: a.service, Generation: a.generation}
}
func (a *active) update(v Result) {
	previous := a.id
	defer func() {
		if previous != a.id {
			if a.changed != nil {
				close(a.changed)
			}
			a.changed = make(chan struct{})
		}
	}()

	if v.Closed {
		a.id = ""
		a.url = ""
		a.service = ""
		a.generation = 0
		return
	}
	if v.SessionID != "" {
		a.id = v.SessionID
	}
	if v.URL != "" {
		a.url = v.URL
	}
	if v.Service != "" {
		a.service = v.Service
	}
	if v.Generation > 0 {
		a.generation = v.Generation
	}
}
func (s *Service) Current(ctx context.Context) (*Reply, error) {
	a, e := s.user(ctx)
	if e != nil {
		return nil, e
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	return asResponse(a.result()), nil
}
func (s *Service) openLocked(ctx context.Context, a *active, raw string, force bool) (*Reply, Result, error) {
	target, kind, e := Normalize(raw)
	if e != nil {
		return nil, Result{}, e
	}
	if a.id != "" && a.service == kind {
		if !force || target == a.url {
			r, v, e := s.request(ctx, "browser_snapshot", map[string]any{"session_id": a.id})
			if e == nil {
				a.update(v)
				return r, v, nil
			}
			if !strings.Contains(strings.ToLower(e.Error()), "unknown or expired") {
				return nil, Result{}, e
			}
			a.update(Result{Closed: true})
		} else {
			r, v, e := s.request(ctx, "browser_action", map[string]any{"session_id": a.id, "action": "navigate", "url": target})
			if e == nil {
				a.update(v)
				return r, v, nil
			}
			if !strings.Contains(strings.ToLower(e.Error()), "unknown or expired") {
				return nil, Result{}, e
			}
			a.update(Result{Closed: true})
		}
	}
	args := map[string]any{"url": target, "profile": "airlock"}
	if kind == "demo" {
		args = map[string]any{"service": "demo", "url": target, "profile": "airlock"}
	}
	r, v, e := s.request(ctx, "browser_open", args)
	if e != nil {
		return nil, Result{}, e
	}
	if v.SessionID == "" {
		return nil, Result{}, errors.New("Браузер не вернул сессию")
	}
	a.update(v)
	return r, v, nil
}
func (s *Service) Ensure(ctx context.Context) (*Reply, error) {
	a, e := s.user(ctx)
	if e != nil {
		return nil, e
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.id != "" {
		return asResponse(a.result()), nil
	}
	r, v, e := s.request(ctx, "browser_open", map[string]any{"profile": "airlock", "resume": true})
	if e != nil {
		return nil, e
	}
	if v.SessionID == "" {
		return nil, errors.New("Браузер не вернул сессию")
	}
	a.update(v)
	return r, nil
}
func (s *Service) Open(ctx context.Context, raw string) (*Reply, Result, error) {
	a, e := s.user(ctx)
	if e != nil {
		return nil, Result{}, e
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	return s.openLocked(ctx, a, raw, true)
}
func (s *Service) Snapshot(ctx context.Context, expected, view string, after *int, query ...SnapshotInput) (*Reply, Result, error) {
	a, e := s.user(ctx)
	if e != nil {
		return nil, Result{}, e
	}
	a.mu.Lock()
	id := a.id
	a.mu.Unlock()
	if id == "" || expected != "" && expected != id {
		return nil, Result{}, errors.New("Нет текущей сессии или вкладка изменилась")
	}
	if view == "" {
		view = "ax"
	}
	if view != "ax" && view != "dom" && view != "visual" {
		return nil, Result{}, errors.New("Неизвестный режим снимка")
	}
	args := map[string]any{"session_id": id, "view": view}
	if after != nil {
		args["after"] = *after
	}
	if view == "ax" && len(query) > 0 {
		q := query[0]
		if len(q.FrameID) > 128 {
			return nil, Result{}, errors.New("Неверный идентификатор документа")
		}
		if q.FrameID != "" {
			args["frame_id"] = q.FrameID
		}
		if q.Offset != nil {
			if *q.Offset < 0 {
				return nil, Result{}, errors.New("Неверный offset")
			}
			args["offset"] = *q.Offset
		}
		if q.Limit != nil {
			if *q.Limit < 1 || *q.Limit > 200 {
				return nil, Result{}, errors.New("Неверный limit")
			}
			args["limit"] = *q.Limit
		}
	}
	r, v, e := s.request(ctx, "browser_snapshot", args)
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.id != id {
		return nil, Result{}, errors.New("Вкладка изменилась")
	}
	if e != nil {
		if strings.Contains(strings.ToLower(e.Error()), "unknown or expired") {
			a.update(Result{Closed: true})
		}
		return nil, Result{}, e
	}
	a.update(v)
	return r, v, nil
}

var allowed = map[string]bool{"click": true, "fill": true, "select": true, "focus": true, "press": true, "navigate": true, "close": true, "display": true, "click_at": true, "move": true, "down": true, "up": true, "wheel": true, "resize": true, "scroll_to": true, "back": true, "forward": true, "reload": true, "tab_new": true, "tab_select": true, "tab_close": true, "key": true, "type": true}

func (s *Service) Action(ctx context.Context, expected string, args map[string]any) (*Reply, Result, error) {
	a, e := s.user(ctx)
	if e != nil {
		return nil, Result{}, e
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.id == "" || expected != "" && expected != a.id {
		return nil, Result{}, errors.New("Нет текущей сессии или вкладка изменилась")
	}
	action, _ := args["action"].(string)
	if !allowed[action] {
		return nil, Result{}, errors.New("Неизвестное действие")
	}
	if action == "navigate" {
		raw, _ := args["url"].(string)
		target, kind, e := Normalize(raw)
		if e != nil {
			return nil, Result{}, e
		}
		if kind != a.service {
			return s.openLocked(ctx, a, raw, true)
		}
		args["url"] = target
	}
	args["session_id"] = a.id
	r, v, e := s.request(ctx, "browser_action", args)
	if e != nil {
		if strings.Contains(strings.ToLower(e.Error()), "unknown or expired") {
			a.update(Result{Closed: true})
		}
		return nil, Result{}, e
	}
	a.update(v)
	return r, v, nil
}
func ax(v Result) AX {
	out := AX{URL: v.URL, Generation: v.Generation, Truncated: v.Truncated, Closed: v.Closed, Tabs: v.Tabs, ActiveTab: v.ActiveTab, Frames: v.Frames, Total: v.Total, Offset: v.Offset}
	str := func(x any) string {
		if x == nil {
			return ""
		}
		return fmt.Sprint(x)
	}
	for _, n := range v.Nodes {
		node := Node{FrameID: str(n["frame_id"]), Role: str(n["role"]), Name: str(n["name"]), Value: str(n["value"]), Ref: str(n["ref"])}
		for _, k := range []string{"checked", "selected", "expanded", "disabled", "level"} {
			if x, ok := n[k]; ok {
				node.State += k + "=" + str(x) + " "
			}
		}
		node.State = strings.TrimSpace(node.State)
		out.Nodes = append(out.Nodes, node)
	}
	return out
}
func (s *Service) OpenTool(ctx context.Context, in OpenInput) (AX, error) {
	_, v, e := s.Open(ctx, in.URL)
	return ax(v), e
}
func (s *Service) SnapshotTool(ctx context.Context, in SnapshotInput) (AX, error) {
	_, v, e := s.Snapshot(ctx, "", "ax", nil, in)
	return ax(v), e
}
func (s *Service) ActionTool(ctx context.Context, in ActionInput) (AX, error) {
	b, e := json.Marshal(in)
	if e != nil {
		return AX{}, e
	}
	var args map[string]any
	if e = json.Unmarshal(b, &args); e != nil {
		return AX{}, e
	}
	_, v, e := s.Action(ctx, "", args)
	return ax(v), e
}
