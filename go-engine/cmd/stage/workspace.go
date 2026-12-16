package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
)

type workspaceOwner struct {
	viewer, origin string
	active         bool
}

func (ws workspaceOwner) key(id string) string { return "workspace:" + id + ":" + ws.viewer }

func (s *stage) setWorkspace(id, viewer, origin string, active bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if st := s.sessions[id]; st != nil {
		st.workspace = workspaceOwner{viewer, origin, active}
	}
}

func (s *stage) workspaceExchange(ctx context.Context, id, viewer string, reply *localReply) (localCommand, error) {
	return s.exchange(ctx, workspaceOwner{viewer: viewer}.key(id), reply, func() bool {
		st := s.sessions[id]
		return st != nil && viewer != "" && st.workspace.viewer == viewer
	})
}

func (s *stage) workspaceHTTP(w http.ResponseWriter, r *http.Request, c viewClaims) {
	var req struct {
		Viewer, Origin string
		Active         *bool
		Reply          *localReply
	}
	if c.Mode != "control" || json.NewDecoder(http.MaxBytesReader(w, r.Body, 512<<10)).Decode(&req) != nil || req.Viewer == "" || len(req.Viewer) > 80 {
		http.Error(w, "control viewer required", 403)
		return
	}
	st, err := s.lockView(c)
	if err != nil {
		http.Error(w, "session unavailable", 409)
		return
	}
	st.mu.Unlock()
	if req.Active != nil {
		u, err := url.Parse(req.Origin)
		if err != nil || u.Scheme != "https" || u.Host == "" || req.Origin != "https://"+u.Host {
			http.Error(w, "invalid workspace", 400)
			return
		}
		s.setWorkspace(c.Session, req.Viewer, req.Origin, *req.Active)
		writeJSON(w, localCommand{})
		return
	}
	cmd, err := s.workspaceExchange(r.Context(), c.Session, req.Viewer, req.Reply)
	if err != nil {
		http.Error(w, "workspace unavailable", 409)
		return
	}
	writeJSON(w, cmd)
}
