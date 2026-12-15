package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"time"
)

type paintNode struct {
	X, Y, W, H, Border, Radius, Size, Weight float64
	Color, Bg, Stroke, Text                  string
}
type liveNode struct {
	Text  string `json:"text"`
	Style string `json:"style"`
}
type liveFrame struct {
	Width, Height int64
	Nodes         []paintNode
}

var liveColor = regexp.MustCompile(`^rgba?\([0-9., ]{5,64}\)$`)

func liveLayout(nodes []paintNode) ([]liveNode, error) {
	if len(nodes) == 0 || len(nodes) > 1500 {
		return nil, errors.New("invalid layout")
	}
	out := make([]liveNode, 0, len(nodes))
	for _, n := range nodes {
		style := fmt.Sprintf("position:absolute;box-sizing:border-box;overflow:hidden;left:%.2fpx;top:%.2fpx;width:%.2fpx;height:%.2fpx;", n.X, n.Y, n.W, n.H)
		for _, color := range []string{n.Color, n.Bg, n.Stroke} {
			if color != "" && !liveColor.MatchString(color) {
				return nil, errors.New("invalid color")
			}
		}
		if n.Text != "" {
			style += fmt.Sprintf("color:%s;font:%.0f %.2fpx system-ui;line-height:1.15;", n.Color, n.Weight, n.Size)
		} else {
			style += fmt.Sprintf("background:%s;border:%.2fpx solid %s;border-radius:%.2fpx;", n.Bg, n.Border, n.Stroke, n.Radius)
		}
		out = append(out, liveNode{Text: n.Text, Style: style})
	}
	return out, nil
}

func (s *stage) liveView(w http.ResponseWriter, a clientRequest) {
	f := a.LiveFrame
	if f == nil || f.Width < 1 || f.Width > 3840 || f.Height < 1 || f.Height > 2160 || !s.modes.enabled(a.Mode) || (a.Mode != "dom" && a.Mode != "pixels") {
		problem(w, 400, errors.New("invalid live frame"))
		return
	}
	s.mu.Lock()
	lease, ok := s.localProfiles[a.OwnerCapabilityDigest]
	st := s.sessions[lease.renderer]
	s.mu.Unlock()
	if !ok || lease.source != a.SessionID || lease.operation != "" || !time.Now().Before(lease.until) {
		problem(w, 409, errLocalUnavailable)
		return
	}
	nodes, err := liveLayout(f.Nodes)
	if err != nil {
		problem(w, 400, err)
		return
	}
	if st == nil {
		var id string
		id, st, err = s.createWithPolicy(false, "about:blank", nil, nil, nil, true)
		if err != nil {
			problem(w, 503, err)
			return
		}
		s.mu.Lock()
		if s.localProfiles[a.OwnerCapabilityDigest] != lease {
			s.mu.Unlock()
			st.mu.Lock()
			s.expire(id, st)
			st.mu.Unlock()
			problem(w, 409, errLocalUnavailable)
			return
		}
		lease.renderer = id
		s.localProfiles[a.OwnerCapabilityDigest] = lease
		s.mu.Unlock()
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.closed {
		problem(w, 409, errLocalUnavailable)
		return
	}
	st.expires = time.Now().Add(20 * time.Second)
	st.touch()
	tab := st.tabs[st.active]
	raw, _ := json.Marshal(nodes)
	var rendered json.RawMessage
	if err = tab.Resize(f.Width, f.Height); err == nil {
		rendered, err = tab.PaintLayout(raw)
	}
	if err == nil && a.Mode == "dom" {
		writeJSON(w, map[string]any{"nodes": rendered})
		return
	}
	var jpeg []byte
	if err == nil {
		jpeg, err = tab.JPEG()
	}
	if err != nil {
		problem(w, 503, err)
		return
	}
	writeJSON(w, map[string]any{"jpeg": jpeg})
}
