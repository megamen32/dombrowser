package main

import (
	"context"
	"errors"
	"log"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
)

func credentialPath() string {
	if p := os.Getenv("DOM_MIRROR_SECRET_FILE"); p != "" {
		return p
	}
	if p := os.Getenv("CREDENTIALS_DIRECTORY"); p != "" {
		return filepath.Join(p, "mcp.token")
	}
	return ""
}

func durationEnv(name string, fallback time.Duration) (time.Duration, error) {
	v := os.Getenv(name)
	if v == "" {
		return fallback, nil
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil || n < 0 || n > 86_400_000 {
		return 0, errors.New("invalid duration: " + name)
	}
	return time.Duration(n) * time.Millisecond, nil
}

func validatePublicBase(base string) error {
	if base == "" {
		return nil
	}
	u, err := url.Parse(base)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
		return errors.New("public base must be an HTTP(S) origin")
	}
	return nil
}

func (s *stage) capacityLocked() engine.BrowserCapacity {
	c := s.capacityForLocked(false)
	mcpSlots := s.capacityForLocked(true).AvailableSlots
	c.MCPAvailableSlots = &mcpSlots
	return c
}
func (s *stage) capacityForLocked(mcpOwner bool) engine.BrowserCapacity {
	cfg := s.admission
	// Embedded tests and the small preview retain a finite default.
	if cfg.SessionLimit == 0 {
		cfg.SessionLimit = maxSessions
		cfg.OwnerLimit = maxSessions
	}
	owned := 0
	if mcpOwner {
		owned = s.pendingMCP
		for _, st := range s.sessions {
			if st.mcpOwned {
				owned++
			}
		}
	} else {
		cfg.OwnerLimit = cfg.SessionLimit
	}
	c := cfg.Capacity(len(s.sessions)+s.pending, owned, s.pending)
	c.ClientHandoff = s.clientEnabled
	return c
}

func (s *stage) capacity() engine.BrowserCapacity {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.capacityLocked()
}

func (st *session) touch() {
	st.last = time.Now()
	st.activity++
}

func (s *stage) viewerURL(id, mode string) string {
	return s.grantedViewerURL(id, mode, "")
}
func (s *stage) grantedViewerURL(id, mode, grant string) string {
	return s.publicBase + "/view#" + signGrantedView(s.viewKey, id, mode, grant)
}

func (s *stage) shutdownSessions() {
	s.mu.Lock()
	s.stopping = true
	copyMap := make(map[string]*session, len(s.sessions))
	for id, st := range s.sessions {
		copyMap[id] = st
	}
	for id, st := range s.openCleanup {
		copyMap[id] = st
	}
	s.mu.Unlock()
	for id, st := range copyMap {
		st.mu.Lock()
		s.expire(id, st)
		st.mu.Unlock()
	}
}

func (s *stage) checkpointProfiles(ctx context.Context) {
	ticker := time.NewTicker(1200 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.mu.Lock()
			sessions := make([]*session, 0, len(s.sessions))
			for _, st := range s.sessions {
				sessions = append(sessions, st)
			}
			s.mu.Unlock()
			for _, st := range sessions {
				if !st.mu.TryLock() {
					continue
				}
				if st.profile != "" && !st.closed {
					st.syncTabs()
				}
				if st.profile != "" && !st.closed && time.Now().After(st.profileCheckAt) && (st.profileDirty || time.Since(st.profileSavedAt) >= 15*time.Second) {
					if err := s.saveSessionProfile(st); err != nil {
						st.profileCheckAt = time.Now().Add(time.Minute)
						log.Printf("profile checkpoint failed; browser kept open: %v", err)
					} else {
						st.profileDirty = false
						st.profileSavedAt = time.Now()
					}
				}
				st.mu.Unlock()
			}
		}
	}
}
