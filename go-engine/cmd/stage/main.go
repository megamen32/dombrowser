// The preview is intentionally fixture-only; public-site browsing is not enabled by default.
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
)

const maxSessions = 3
const maxTabs = 3
const cookie = "dombrowser_go_stage"

type session struct {
	mu       sync.Mutex
	browser  *engine.Session
	tabs     map[string]*engine.Tab
	order    []string
	last     time.Time
	closed   bool
	mcpOwned bool
	active   string
	observed map[string][]axLine
	view     viewState
}
type stage struct {
	mu         sync.Mutex
	engine     *engine.Engine
	sessions   map[string]*session
	mcpHandler http.Handler
	sockets    chan struct{}
	viewPage   []byte
	appPage    []byte
	viewKey    [32]byte
}
type action struct {
	Kind string  `json:"kind"`
	Tab  string  `json:"tab"`
	URL  string  `json:"url"`
	Text string  `json:"text"`
	Key  string  `json:"key"`
	X    float64 `json:"x"`
	Y    float64 `json:"y"`
	DX   float64 `json:"dx"`
	DY   float64 `json:"dy"`
}

func token() string {
	var b [24]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b[:])
}
func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}
func problem(w http.ResponseWriter, code int, err error) {
	w.WriteHeader(code)
	writeJSON(w, map[string]string{"error": err.Error()})
}
func (s *stage) get(r *http.Request) (string, *session) {
	c, err := r.Cookie(cookie)
	if err != nil {
		return "", nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.sessions[c.Value]
	if st != nil && st.mcpOwned {
		return "", nil
	}
	return c.Value, st
}
func (s *session) add() (string, error) {
	if s.browser.Public() {
		return s.addURL("https://example.com/")
	}
	return s.addURL(engine.FixtureURL)
}
func (s *session) addURL(url string) (string, error) {
	if len(s.tabs) >= maxTabs {
		return "", errors.New("tab limit reached")
	}
	t, err := s.browser.NewTab()
	if err != nil {
		return "", err
	}
	if err = t.Navigate(url); err != nil {
		t.Close()
		return "", err
	}
	id := token()
	s.tabs[id] = t
	s.order = append(s.order, id)
	return id, nil
}
func (s *session) state(active string) any {
	u := ""
	if tab := s.tabs[active]; tab != nil {
		u, _ = tab.URL()
	}
	return map[string]any{"tabs": s.order, "active": active, "public": s.browser.Public(), "url": u}
}

type openRequest struct {
	Public  bool   `json:"public,omitempty"`
	URL     string `json:"url"`
	Replace bool   `json:"replace"`
}

func fixtureURL(url string) bool {
	return url == engine.FixtureURL || url == engine.NextURL || url == "about:blank"
}
func (s *stage) open(w http.ResponseWriter, r *http.Request) {
	var a openRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16384))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&a); err != nil && err != io.EOF {
		problem(w, 400, errors.New("invalid open request"))
		return
	}
	if a.URL != "" && !fixtureURL(a.URL) {
		if err := engine.ValidatePublicURL(a.URL); err != nil {
			problem(w, 400, err)
			return
		}
	}
	if oldID, old := s.get(r); old != nil {
		old.mu.Lock()
		if !old.closed {
			if a.URL == "" {
				old.last = time.Now()
				writeJSON(w, s.openState(oldID, old))
				old.mu.Unlock()
				return
			}
			if !a.Replace {
				old.mu.Unlock()
				problem(w, 409, errors.New("explicit replace is required to switch browser contexts"))
				return
			}
			s.expire(oldID, old)
			if !old.closed {
				old.mu.Unlock()
				problem(w, 503, errors.New("old session could not be closed"))
				return
			}
		}
		old.mu.Unlock()
	}
	if a.URL == "" {
		if a.Public {
			a.URL = "https://example.com/"
		} else {
			a.URL = engine.FixtureURL
		}
	}
	id, st, err := s.createSession(false, a.URL)
	if err != nil {
		problem(w, 503, err)
		return
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	http.SetCookie(w, &http.Cookie{Name: cookie, Value: id, Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode, Secure: r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https", MaxAge: 86400})
	writeJSON(w, s.openState(id, st))
}

// New sessions share the engine's capacity but not each other's ownership.
func (s *stage) createSession(mcpOwned bool, url string) (string, *session, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.sessions) >= maxSessions {
		return "", nil, errors.New("preview session limit; close a session or retry after idle expiry")
	}
	var b *engine.Session
	var err error
	if fixtureURL(url) {
		b, err = s.engine.Open()
	} else {
		b, err = s.engine.OpenPublic()
	}
	if err != nil {
		return "", nil, err
	}
	st := &session{browser: b, tabs: map[string]*engine.Tab{}, last: time.Now(), mcpOwned: mcpOwned}
	active, err := st.addURL(url)
	if err != nil {
		_ = b.Close()
		return "", nil, err
	}
	st.active = active
	id := token()
	s.sessions[id] = st
	return id, st, nil
}

func (s *stage) expire(id string, st *session) {
	if !st.closed {
		if err := st.browser.Close(); err != nil {
			log.Printf("context close: %v", err)
			return
		}
		st.closed = true
	}
	s.mu.Lock()
	if s.sessions[id] == st {
		delete(s.sessions, id)
	}
	s.mu.Unlock()
}
func (s *stage) reap(ctx context.Context) {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.mu.Lock()
			copyMap := make(map[string]*session, len(s.sessions))
			for k, v := range s.sessions {
				copyMap[k] = v
			}
			s.mu.Unlock()
			for id, st := range copyMap {
				if st.mu.TryLock() {
					if time.Since(st.last) > 10*time.Minute {
						s.expire(id, st)
					}
					st.mu.Unlock()
				}
			}
		}
	}
}
func (s *stage) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	if strings.HasPrefix(r.URL.Path, "/p/") {
		s.engine.ServeResource(w, r)
		return
	}
	if len(s.viewPage) > 0 && s.canonicalHTTP(w, r) {
		return
	}
	if r.URL.Path == "/mcp" {
		if s.mcpHandler == nil {
			http.NotFound(w, r)
			return
		}
		s.mcpHandler.ServeHTTP(w, r)
		return
	}
	if r.URL.Path == "/api/ws" {
		s.serveWS(w, r)
		return
	}
	switch r.URL.Path {
	case "/healthz":
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("ok"))
		return
	}
	if r.Method == "POST" && r.Header.Get("X-DOMBrowser-Stage") != "1" {
		problem(w, 403, errors.New("missing same-origin action header"))
		return
	}
	if r.URL.Path == "/api/open" && r.Method == "POST" {
		s.open(w, r)
		return
	}
	id, st := s.get(r)
	if st == nil {
		problem(w, 401, errors.New("session closed or expired"))
		return
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.closed {
		problem(w, 401, errors.New("session closed"))
		return
	}
	st.last = time.Now()
	if r.URL.Path == "/api/action" && r.Method == "POST" {
		var a action
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16384))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&a); err != nil {
			problem(w, 400, errors.New("invalid action"))
			return
		}
		if a.Kind == "end" {
			s.expire(id, st)
			writeJSON(w, map[string]bool{"closed": st.closed})
			return
		}
		if a.Kind == "new" {
			tab, err := st.add()
			if err != nil {
				problem(w, 400, err)
				return
			}
			st.active = tab
			writeJSON(w, st.state(tab))
			return
		}
		tab := st.tabs[a.Tab]
		if tab == nil {
			problem(w, 404, errors.New("unknown tab"))
			return
		}
		var err error
		switch a.Kind {
		case "close":
			if len(st.order) == 1 {
				problem(w, 400, errors.New("last tab; end session instead"))
				return
			}
			tab.Close()
			delete(st.tabs, a.Tab)
			for i, k := range st.order {
				if k == a.Tab {
					st.order = append(st.order[:i], st.order[i+1:]...)
					break
				}
			}
			st.active = st.order[0]
			writeJSON(w, st.state(st.active))
			return
		case "goto":
			err = tab.Navigate(a.URL)
		case "click":
			err = tab.ClickAt(a.X, a.Y)
		case "scroll":
			err = tab.ScrollAt(a.X, a.Y, a.DX, a.DY)
		case "text":
			err = tab.InsertText(a.Text)
		case "key":
			err = tab.Key(a.Key)
		default:
			err = errors.New("unknown action")
		}
		if err != nil {
			problem(w, 400, err)
			return
		}
		writeJSON(w, map[string]bool{"ok": true})
		return
	}
	if r.Method != "GET" {
		w.WriteHeader(405)
		return
	}
	tab := st.tabs[r.URL.Query().Get("tab")]
	if tab == nil {
		problem(w, 404, errors.New("unknown tab"))
		return
	}
	switch r.URL.Path {
	case "/api/mirror":
		g, _ := strconv.ParseUint(r.URL.Query().Get("generation"), 10, 64)
		c, _ := strconv.Atoi(r.URL.Query().Get("cursor"))
		v, err := tab.Mirror(g, c)
		if err != nil {
			problem(w, 503, err)
			return
		}
		writeJSON(w, v)
	case "/api/frame":
		b, err := tab.JPEG()
		if err != nil {
			problem(w, 503, err)
			return
		}
		w.Header().Set("Content-Type", "image/jpeg")
		_, _ = w.Write(b)
	case "/api/ax":
		v, err := tab.AX()
		if err != nil {
			problem(w, 503, err)
			return
		}
		writeJSON(w, v)
	default:
		http.NotFound(w, r)
	}
}
func main() {
	listen := flag.String("listen", "127.0.0.1:18479", "loopback HTTP address")
	chrome := flag.String("chrome", "/usr/bin/google-chrome", "Chrome executable")
	fixture := flag.String("fixture", "../engine/fixture.html", "fixture")
	next := flag.String("next", "../engine/next.html", "next fixture")
	rrweb := flag.String("rrweb", "../engine/node_modules/rrweb/dist/rrweb.umd.min.cjs", "rrweb 2.2.2 UMD bundle")
	canonicalAssets := flag.String("canonical-assets", "", "directory generated by build-assets.mjs")
	resourceOrigin := flag.String("resource-origin", "", "dedicated passive asset origin (optional for loopback preview)")
	publicWeb := flag.Bool("public-web", false, "enable guarded public HTTP(S) browsing")
	mcpTokenFile := flag.String("mcp-token-file", "", "optional dedicated MCP bearer credential file")
	flag.Parse()
	if *canonicalAssets == "" {
		log.Fatal("generate the original viewer with build-assets.mjs and pass --canonical-assets")
	}
	host, _, err := net.SplitHostPort(*listen)
	if err != nil || net.ParseIP(host) == nil || !net.ParseIP(host).IsLoopback() {
		log.Fatal("preview must bind to loopback")
	}
	listener, err := net.Listen("tcp", *listen)
	if err != nil {
		log.Fatal(err)
	}
	defer listener.Close()
	read := func(p string) []byte {
		b, err := os.ReadFile(p)
		if err != nil {
			log.Fatal(err)
		}
		return b
	}
	bundle := read(*rrweb)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	opts := []engine.Option{engine.WithRecorder(bundle), engine.WithNextFixture(read(*next))}
	if *publicWeb {
		opts = append(opts, engine.WithPublicWeb())
	}
	if *canonicalAssets != "" {
		opts = append(opts, engine.WithResourceRewrite(read(filepath.Join(*canonicalAssets, "rewrite.js")), *resourceOrigin), engine.WithPixelGeometry(read(filepath.Join(*canonicalAssets, "pixel-geometry.js"))))
	}
	e, err := engine.New(ctx, *chrome, read(*fixture), maxSessions, maxTabs, opts...)
	if err != nil {
		log.Fatal(err)
	}
	defer e.Close()
	st := &stage{engine: e, sessions: map[string]*session{}, sockets: make(chan struct{}, 8)}
	if *canonicalAssets != "" {
		st.viewPage = read(filepath.Join(*canonicalAssets, "viewer.html"))
		st.appPage = read(filepath.Join(*canonicalAssets, "widget.html"))
		if _, err := rand.Read(st.viewKey[:]); err != nil {
			log.Fatal(err)
		}
	}
	if *mcpTokenFile != "" {
		handler, err := st.newMCP(string(read(*mcpTokenFile)))
		if err != nil {
			log.Fatal(err)
		}
		st.mcpHandler = handler
	}
	go st.reap(ctx)
	server := &http.Server{Addr: *listen, Handler: st, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 20 * time.Second, WriteTimeout: 40 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16384}
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdown)
	}()
	log.Printf("Go preview listening on %s", *listen)
	if err = server.Serve(listener); err != nil && err != http.ErrServerClosed {
		log.Print(fmt.Errorf("http server: %w", err))
	}
}
