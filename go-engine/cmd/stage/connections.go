package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"time"
)

type grantKey struct{}
type approvedAccess struct {
	grants connections
	view   string
}
type connection struct{ ID, Profile, Home string }
type connections []connection

func (grants connections) open(id string) (toolArgs, error) {
	for _, c := range grants {
		if c.ID == id || id == "" && len(grants) == 1 {
			resume := true
			return toolArgs{Profile: c.Profile, URL: c.Home, Resume: &resume}, nil
		}
	}
	return toolArgs{}, errors.New("select an available connection")
}

func (grants connections) allows(profile, scope string) bool {
	for _, c := range grants {
		if scope == "public" && profile != "" && c.Profile == profile {
			return true
		}
	}
	return false
}

const connectionsMCP = "/connections/mcp"

func readAccess(res *http.Response) (approvedAccess, error) {
	a := approvedAccess{view: res.Header.Get("DOMBrowser-View")}
	if res.StatusCode != http.StatusOK || a.view == "" || json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&a.grants) != nil || len(a.grants) == 0 {
		return approvedAccess{}, errors.New("invalid connection grant")
	}
	return a, nil
}

func (s *stage) connectionView(ref string) (connections, error) {
	if s.connectionsClient == nil {
		return nil, errors.New("connections unavailable")
	}
	req, err := http.NewRequest(http.MethodGet, "http://localhost/host/view", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("DOMBrowser-View", ref)
	res, err := s.connectionsClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	a, err := readAccess(res)
	return a.grants, err
}

// Only these public protocol routes cross the private socket. In particular,
// host approval and the introspection reply never leave the host.
func connectionMethod(path string) string {
	switch path {
	case connectionsMCP, "/.well-known/oauth-protected-resource/connections/mcp", "/.well-known/oauth-authorization-server/connections":
		return http.MethodGet
	case "/connections/token", "/connections/revoke":
		return http.MethodPost
	}
	return ""
}

func (s *stage) newConnectionsHandler(socket string, login *connectionLogin) http.Handler {
	mcpHandler, publicHost := s.mcpTransport("", true)
	client := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socket)
		},
	}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	s.connectionsClient = client
	verifier := &http.Client{Timeout: client.Timeout, Transport: &http.Transport{}, CheckRedirect: client.CheckRedirect}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if publicHost != "" && !mcpHostAllowed(r.Host, publicHost) || r.Header.Get("Origin") != "" && !viewerOrigin(r) {
			http.Error(w, "invalid host or origin", http.StatusForbidden)
			return
		}
		path := r.URL.Path
		if login != nil && path == "/connections/authorize" && r.Method == http.MethodGet {
			login.authorize(w, r, s.publicBase, verifier.Do, client.Do)
			return
		}
		method := connectionMethod(path)
		if method == "" || path != connectionsMCP && method != r.Method {
			http.NotFound(w, r)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 65536)
		var body io.Reader
		if method == http.MethodPost {
			body = r.Body
		}
		check, err := http.NewRequestWithContext(r.Context(), method, "http://localhost"+path, body)
		if err != nil {
			http.Error(w, "invalid request", 400)
			return
		}
		for _, key := range []string{"Authorization", "Content-Type"} {
			check.Header[key] = r.Header.Values(key)
		}
		res, err := client.Do(check)
		if err != nil {
			http.Error(w, "connections unavailable", 503)
			return
		}
		defer res.Body.Close()
		for _, key := range []string{"Www-Authenticate", "Retry-After"} {
			if v := res.Header.Get(key); v != "" {
				w.Header().Set(key, v)
			}
		}
		if path != connectionsMCP {
			w.Header().Set("Content-Type", res.Header.Get("Content-Type"))
			w.WriteHeader(res.StatusCode)
			_, _ = io.Copy(w, res.Body)
			return
		}
		if res.StatusCode != http.StatusOK {
			w.WriteHeader(res.StatusCode)
			return
		}
		access, err := readAccess(res)
		if err != nil {
			http.Error(w, "invalid connection grant", 503)
			return
		}
		mcpHandler.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), grantKey{}, access)))
	})
}
