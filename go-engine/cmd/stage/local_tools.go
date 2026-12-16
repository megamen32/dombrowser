package main

import (
	"context"
	"errors"
	"time"
	"unicode/utf8"

	engine "github.com/megamen32/dombrowser/go-engine"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func recoveredProfiles(records map[string]transferRecord, now time.Time) map[string]localProfileLease {
	leases := map[string]localProfileLease{}
	for _, r := range records {
		if r.Direction != "to-local" || r.ProfileResumed || !r.SourceClosed || r.Source.Profile == "" || r.Source.SessionID == "" {
			continue
		}
		until := time.UnixMilli(r.CommittedAt).Add(transferAdmissionLifetime)
		if now.Before(until) {
			leases[r.Binding.OwnerCapabilityDigest] = localProfileLease{grant: r.Source.Grant, profile: r.Source.Profile, start: r.Source.StartURL, source: r.Source.SessionID, until: until}
		}
	}
	for _, r := range records {
		if r.Direction == "to-go" && r.DestinationActivated {
			delete(leases, r.Binding.OwnerCapabilityDigest)
		}
	}
	return leases
}

type localCommand struct {
	Args        map[string]any `json:"args,omitempty"`
	Find        string         `json:"find,omitempty"`
	Role        string         `json:"role,omitempty"`
	ID          string         `json:"id,omitempty"`
	Name        string         `json:"name,omitempty"`
	Ref         string         `json:"ref,omitempty"`
	Text        string         `json:"text"`
	Clear       bool           `json:"clear"`
	Submit      bool           `json:"submit,omitempty"`
	Key         string         `json:"key,omitempty"`
	Direction   string         `json:"direction,omitempty"`
	Pages       float64        `json:"pages,omitempty"`
	URL         string         `json:"url,omitempty"`
	Action      string         `json:"action,omitempty"`
	TabID       string         `json:"tabId,omitempty"`
	OperationID string         `json:"operationId,omitempty"`
}

func localRequest(id, name string, a toolArgs) (localCommand, bool) {
	if a.Find != "" {
		return localCommand{}, false
	}
	return pageRequest(id, name, a)
}
func pageRequest(id, name string, a toolArgs) (localCommand, bool) {
	cmd := localCommand{ID: id, Name: name, Ref: a.Ref, OperationID: a.OperationID, Find: a.Find, Role: a.Role, Args: a.pageArgs}
	if len(a.OperationID) > 160 {
		return localCommand{}, false
	}
	switch name {
	case "browser_type":
		cmd.Text, cmd.Clear, cmd.Submit = a.Text, a.Clear == nil || *a.Clear, a.Submit
		return cmd, (a.Ref != "" || a.Find != "") && utf8.RuneCountInString(a.Text) <= 4096
	case "browser_key":
		cmd.Key = a.Key
		return cmd, a.Key != "" && len(a.Key) <= 64 && a.Repeat >= 0 && a.Repeat <= 1
	case "browser_scroll":
		cmd.Direction, cmd.Pages = a.Direction, a.Pages
		if cmd.Direction == "" {
			cmd.Direction = "down"
		}
		if cmd.Pages == 0 {
			cmd.Pages = 1
		}
		return cmd, a.Pages >= 0 && a.Pages <= 50 && (a.Direction == "" || a.Direction == "down" || a.Direction == "up" || a.Direction == "left" || a.Direction == "right")
	case "browser_navigate":
		if a.Go == "back" || a.Go == "forward" || a.Go == "reload" {
			cmd.Action = a.Go
			return cmd, a.URL == ""
		}
		cmd.URL = a.URL
		return cmd, a.Go == "" && engine.ValidatePublicURL(a.URL) == nil
	case "browser_tabs":
		cmd.Action, cmd.TabID, cmd.URL = a.Action, a.TabID, a.URL
		switch a.Action {
		case "", "list":
			return cmd, true
		case "select", "close":
			return cmd, a.TabID != ""
		case "new":
			return cmd, a.URL == "" || engine.ValidatePublicURL(a.URL) == nil
		}
	case "browser_click":
		return cmd, (a.Ref != "" || a.Find != "") && !a.Double && (a.Button == "" || a.Button == "left") && a.X == nil && a.Y == nil
	case "browser_snapshot":
		return cmd, a.View == "" || a.View == "ax"
	case "browser_read":
		return cmd, a.Ref == "" && a.Find == ""
	default:
		return cmd, a.pageArgs != nil
	}
	return localCommand{}, false
}

// A new tab cannot import a previous tab's sessionStorage. Resume the last
// saved profile instead, only after the Local adapter has fenced its owner.
func (s *stage) detachLocalProfile(id, owner string) (localProfileLease, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, ok := s.localProfiles[owner]
	if !ok || id == "" || l.source != id || l.profile == "" || l.operation != "" || s.localCalls[owner] != nil || !time.Now().Before(l.until) || s.transfers == nil {
		return localProfileLease{}, errLocalUnavailable
	}
	j := s.transfers
	j.mu.Lock()
	defer j.mu.Unlock()
	if err := j.tickLocked(); err != nil {
		return localProfileLease{}, err
	}
	for _, r := range j.catalog.Records {
		if r.Direction == "to-local" && r.Source.SessionID == id && r.Source.Profile == l.profile && r.Binding.OwnerCapabilityDigest == owner && r.Phase == "acknowledged" && r.SourceClosed {
			r.ProfileResumed = true
			if _, err := j.saveLocked(r); err != nil {
				return localProfileLease{}, err
			}
			delete(s.localProfiles, owner)
			return l, nil
		}
	}
	return localProfileLease{}, errLocalUnavailable
}

type localReply struct {
	Text      string    `json:"text,omitempty"`
	Truncated bool      `json:"truncated,omitempty"`
	ID        string    `json:"id"`
	URL       string    `json:"url"`
	Title     string    `json:"title"`
	Nodes     []axLine  `json:"nodes"`
	Failed    bool      `json:"failed"`
	Status    string    `json:"status,omitempty"`
	Tabs      []viewTab `json:"tabs,omitempty"`
	ActiveTab string    `json:"active_tab,omitempty"`
}
type localCall struct {
	command localCommand
	sent    bool
	reply   chan *localReply
}

var errLocalUnavailable = errors.New("Local page unavailable; reopen the browser in its original tab")

func (s *stage) localTool(ctx context.Context, name string, a toolArgs) (*mcp.CallToolResult, error) {
	s.mu.Lock()
	if live := s.sessions[a.SessionID]; live != nil {
		ws := live.workspace
		s.mu.Unlock()
		if ws.viewer == "" || !ws.active && name != "browser_tabs" && name != "browser_navigate" {
			return nil, nil
		}
		st, err := s.lockGrantedMCP(a.SessionID, a.grants)
		if err != nil {
			return nil, err
		}
		active := st.active
		st.mu.Unlock()
		if ws.active {
			active = "app"
		}
		if a.ExpectedTab != "" && a.ExpectedTab != active {
			return nil, errors.New("stale tab")
		}
		s.mu.Lock()
		if st.workspace != ws || s.sessions[a.SessionID] != st {
			s.mu.Unlock()
			return nil, errLocalUnavailable
		}
		return s.enqueueLocal(ctx, ws.key(a.SessionID), name, a)
	}
	owner := ""
	for key, l := range s.localProfiles {
		if l.source == a.SessionID && l.operation == "" && time.Now().Before(l.until) && (a.grants == nil || a.grants.allows(l.profile, "public")) {
			owner = key
			break
		}
	}
	if owner == "" {
		s.mu.Unlock()
		return nil, nil
	}
	return s.enqueueLocal(ctx, owner, name, a)
}

// Caller holds stage.mu until the command is bound to the selected owner.
func (s *stage) enqueueLocal(ctx context.Context, owner, name string, a toolArgs) (*mcp.CallToolResult, error) {
	cmd, ok := localRequest(token(), name, a)
	if s.localCalls[owner] != nil || !ok {
		s.mu.Unlock()
		return nil, errors.New("Local tool busy or unsupported arguments")
	}
	if s.localCalls == nil {
		s.localCalls = make(map[string]*localCall)
	}
	call := &localCall{command: cmd, reply: make(chan *localReply, 1)}
	s.localCalls[owner] = call
	if s.localWake != nil {
		close(s.localWake)
		s.localWake = nil
	}
	s.mu.Unlock()
	defer func() { s.mu.Lock(); delete(s.localCalls, owner); s.mu.Unlock() }()
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-time.After(8 * time.Second):
		return nil, errLocalUnavailable
	case reply := <-call.reply:
		if reply.Status != "" && reply.Status != "applied" && reply.Status != "verified" {
			return nil, errors.New("Local browser action: " + reply.Status)
		}
		if reply.Failed {
			return nil, errLocalUnavailable
		}
		if name == "browser_tabs" {
			return result(map[string]any{"tabs": reply.Tabs, "active_tab": reply.ActiveTab}, "tabs"), nil
		}
		if name == "browser_read" {
			page, total := textPage(reply.Text, a.Offset, a.MaxChars)
			return result(map[string]any{"text": page, "total_chars": total}, page), nil
		}
		if name != "browser_snapshot" {
			verb := map[string]string{"browser_click": "clicked", "browser_type": "typed", "browser_key": "pressed", "browser_scroll": "scrolled", "browser_navigate": "navigated"}[name]
			if verb == "" {
				return result(map[string]any{"status": reply.Status}, reply.Status), nil
			}
			return result(map[string]any{verb: true, "status": reply.Status}, verb), nil
		}
		all := filterAX(reply.Nodes, a.Query, a.Role)
		page := paginate(all, a.Offset, a.Limit)
		return result(map[string]any{"session_id": a.SessionID, "url": reply.URL, "title": reply.Title, "nodes": page, "ax": page, "total": len(all), "truncated": reply.Truncated}, compact(page)), nil
	}
}

// A delivered command is never reissued, even when its reply was lost.
func (s *stage) localExchange(ctx context.Context, id, owner string, reply *localReply) (localCommand, error) {
	return s.exchange(ctx, owner, reply, func() bool {
		l, ok := s.localProfiles[owner]
		return ok && id != "" && l.source == id && l.operation == "" && time.Now().Before(l.until)
	})
}

func (s *stage) exchange(ctx context.Context, owner string, reply *localReply, valid func() bool) (localCommand, error) {
	deadline := time.After(15 * time.Second)
	for {
		s.mu.Lock()
		call := s.localCalls[owner]
		if !valid() {
			s.mu.Unlock()
			return localCommand{}, errLocalUnavailable
		}
		if reply != nil {
			defer s.mu.Unlock()
			if call == nil || !call.sent || reply.ID == "" || call.command.ID != reply.ID {
				return localCommand{}, errLocalUnavailable
			}
			call.reply <- reply
			call.command.ID = ""
			return localCommand{}, nil
		}
		if call != nil && !call.sent {
			call.sent = true
			cmd := call.command
			s.mu.Unlock()
			return cmd, nil
		}
		if s.localWake == nil {
			s.localWake = make(chan struct{})
		}
		wake := s.localWake
		s.mu.Unlock()
		select {
		case <-ctx.Done():
			return localCommand{}, ctx.Err()
		case <-deadline:
			return localCommand{}, nil
		case <-wake:
		}
	}
}
