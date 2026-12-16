package main

import (
	"context"
	"errors"
	"time"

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
			leases[r.Binding.OwnerCapabilityDigest] = localProfileLease{profile: r.Source.Profile, start: r.Source.StartURL, source: r.Source.SessionID, until: until}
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
	ID     string `json:"id,omitempty"`
	Name   string `json:"name,omitempty"`
	Ref    string `json:"ref,omitempty"`
	Text   string `json:"text,omitempty"`
	Clear  bool   `json:"clear,omitempty"`
	Submit bool   `json:"submit,omitempty"`
}

func localRequest(id, name string, a toolArgs) (localCommand, bool) {
	cmd := localCommand{ID: id, Name: name, Ref: a.Ref}
	switch name {
	case "browser_type":
		cmd.Text, cmd.Clear, cmd.Submit = a.Text, a.Clear == nil || *a.Clear, a.Submit
		return cmd, a.Ref != "" && a.Find == "" && len(a.Text) <= 4096*4
	case "browser_click":
		return cmd, a.Ref != "" && !a.Double && (a.Button == "" || a.Button == "left") && a.X == nil && a.Y == nil
	case "browser_snapshot":
		return cmd, a.View == "" || a.View == "ax"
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
	ID     string   `json:"id"`
	URL    string   `json:"url"`
	Title  string   `json:"title"`
	Nodes  []axLine `json:"nodes"`
	Failed bool     `json:"failed"`
}
type localCall struct {
	command localCommand
	sent    bool
	reply   chan *localReply
}

var errLocalUnavailable = errors.New("Local page unavailable; reopen the browser in its original tab")

func (s *stage) localTool(ctx context.Context, name string, a toolArgs) (*mcp.CallToolResult, error) {
	s.mu.Lock()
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
		if reply.Failed {
			return nil, errLocalUnavailable
		}
		if name == "browser_click" {
			return result(map[string]any{"clicked": true}, "clicked"), nil
		}
		if name == "browser_type" {
			return result(map[string]any{"typed": true}, "typed"), nil
		}
		all := filterAX(reply.Nodes, a.Query, a.Role)
		page := paginate(all, a.Offset, a.Limit)
		return result(map[string]any{"session_id": a.SessionID, "url": reply.URL, "title": reply.Title, "nodes": page, "ax": page, "total": len(all)}, compact(page)), nil
	}
}

// A delivered command is never reissued, even when its reply was lost.
func (s *stage) localExchange(ctx context.Context, id, owner string, reply *localReply) (localCommand, error) {
	deadline := time.After(15 * time.Second)
	for {
		s.mu.Lock()
		l, ok := s.localProfiles[owner]
		call := s.localCalls[owner]
		if !ok || id == "" || l.source != id || l.operation != "" || !time.Now().Before(l.until) {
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
