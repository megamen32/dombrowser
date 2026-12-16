package engine

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/netip"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/chromedp/cdproto/browser"
	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/cdproto/fetch"
	"github.com/chromedp/cdproto/network"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/cdproto/storage"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

const StorageTransferVersion = 2

const maxStorageBytes = 64 * 1024 * 1024
const maxStorageOrigins = 64

// StorageState matches the cookie/localStorage part of Playwright storageState.
// Unsupported state is rejected rather than silently discarded.
type StorageState struct {
	StorageVersion int             `json:"storageVersion,omitempty"`
	Cookies        []StorageCookie `json:"cookies"`
	Origins        []StorageOrigin `json:"origins"`
}
type StorageCookie struct {
	Name              string          `json:"name"`
	Value             string          `json:"value"`
	Domain            string          `json:"domain"`
	Path              string          `json:"path"`
	Expires           float64         `json:"expires"`
	HTTPOnly          bool            `json:"httpOnly"`
	Secure            bool            `json:"secure"`
	SameSite          string          `json:"sameSite"`
	PartitionKey      json.RawMessage `json:"partitionKey,omitempty"`
	CrossSiteAncestor *bool           `json:"_crHasCrossSiteAncestor,omitempty"`
}
type StoragePartition struct {
	TopLevelSite         string `json:"topLevelSite"`
	HasCrossSiteAncestor bool   `json:"hasCrossSiteAncestor"`
}
type StorageOrigin struct {
	Partition    *StoragePartition `json:"partition,omitempty"`
	codecVersion int
	nativeKey    string
	Origin       string          `json:"origin"`
	LocalStorage []StorageEntry  `json:"localStorage"`
	IndexedDB    json.RawMessage `json:"indexedDB,omitempty"`
}
type StorageEntry struct {
	rawName, rawValue           json.RawMessage
	originalName, originalValue string
	Name                        string `json:"name"`
	Value                       string `json:"value"`
}
type ClientEnvironment struct {
	UserAgent string   `json:"userAgent,omitempty"`
	Language  string   `json:"language,omitempty"`
	Languages []string `json:"languages,omitempty"`
	TimeZone  string   `json:"timeZone,omitempty"`
}

var languagePattern = regexp.MustCompile(`^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$`)

func sanitizeEnvironment(env ClientEnvironment) ClientEnvironment {
	out := ClientEnvironment{}
	if len(env.UserAgent) <= 1024 && strings.TrimSpace(env.UserAgent) != "" {
		valid := true
		for _, r := range env.UserAgent {
			if r < 32 || r > 126 {
				valid = false
				break
			}
		}
		if valid {
			out.UserAgent = env.UserAgent
		}
	}
	for _, l := range append([]string{env.Language}, env.Languages...) {
		if len(l) > 64 || !languagePattern.MatchString(l) {
			continue
		}
		found := false
		for _, old := range out.Languages {
			if strings.EqualFold(old, l) {
				found = true
				break
			}
		}
		if !found && len(out.Languages) < 10 {
			out.Languages = append(out.Languages, l)
		}
	}
	if len(out.Languages) > 0 {
		out.Language = out.Languages[0]
	}
	if len(env.TimeZone) <= 80 {
		if _, err := time.LoadLocation(env.TimeZone); err == nil && env.TimeZone != "" {
			out.TimeZone = env.TimeZone
		}
	}
	return out
}

func (t *Tab) applyEnvironment(ctx context.Context, client cdp.Session) error {
	env := t.session.environment
	if env.UserAgent != "" || env.Language != "" {
		ua := env.UserAgent
		if ua == "" {
			version, err := cdp.Call(ctx, chromedp.FromContext(t.session.root).Browser, browser.GetVersion, cdp.Empty{})
			if err != nil {
				return err
			}
			ua = version.UserAgent
		}
		if _, err := cdp.Call(ctx, client, emulation.SetUserAgentOverride, emulation.SetUserAgentOverrideParams{UserAgent: ua, AcceptLanguage: strings.Join(env.Languages, ",")}); err != nil {
			return err
		}
	}
	if env.Language != "" {
		if _, err := cdp.Call(ctx, client, emulation.SetLocaleOverride, emulation.SetLocaleOverrideParams{Locale: env.Language}); err != nil {
			return err
		}
	}
	if env.TimeZone != "" {
		if _, err := cdp.Call(ctx, client, emulation.SetTimezoneOverride, emulation.SetTimezoneOverrideParams{TimezoneID: env.TimeZone}); err != nil {
			return err
		}
	}
	return nil
}

func originOf(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return ""
	}
	return u.Scheme + "://" + u.Host
}

// Legacy Playwright snapshots can spell a default port explicitly. Normalize a
// copy so validation and import agree without changing the caller's snapshot.
func normalizeLegacyStorageState(state StorageState) StorageState {
	if state.StorageVersion != 0 || len(state.Origins) == 0 {
		return state
	}
	state.Origins = append([]StorageOrigin(nil), state.Origins...)
	for i := range state.Origins {
		raw := state.Origins[i].Origin
		u, err := url.Parse(raw)
		if err != nil || originOf(raw) != raw {
			continue
		}
		if (u.Scheme == "http" && u.Port() == "80") || (u.Scheme == "https" && u.Port() == "443") {
			state.Origins[i].Origin = strings.TrimSuffix(raw, ":"+u.Port())
		}
	}
	return state
}

func validStateOrigin(raw string, public bool) bool {
	if originOf(raw) != raw {
		return false
	}
	if !public {
		return raw == "https://demo.invalid"
	}
	u, err := parsePublicURL(raw)
	if err != nil {
		return false
	}
	if ip, err := netip.ParseAddr(u.Hostname()); err == nil && !publicIP(ip) {
		return false
	}
	return true
}
func nonemptyJSON(raw json.RawMessage) bool {
	v := strings.TrimSpace(string(raw))
	return v != "" && v != "null" && v != "[]"
}
func ValidateStorageState(state StorageState, public bool) error {
	if state.StorageVersion != 0 && state.StorageVersion != StorageTransferVersion {
		return errors.New("unsupported storage transfer version")
	}
	body, err := json.Marshal(state)
	if err != nil || len(body) > maxStorageBytes || len(state.Cookies) > 2048 || len(state.Origins) > maxStorageOrigins {
		return errors.New("storage exceeds the handoff budget")
	}
	state = normalizeLegacyStorageState(state)
	seen := map[string]bool{}
	for _, o := range state.Origins {
		scopeKey := o.Origin
		if o.Partition != nil {
			if state.StorageVersion != StorageTransferVersion || !validStateOrigin(o.Partition.TopLevelSite, public) {
				return errors.New("invalid storage partition")
			}
			if strings.HasPrefix(o.Partition.TopLevelSite, "https://") && strings.HasPrefix(o.Origin, "http://") {
				return errors.New("mixed-content storage partition cannot be restored")
			}
			raw, _ := json.Marshal(o.Partition)
			scopeKey += string(raw)
		}
		if !validStateOrigin(o.Origin, public) || seen[scopeKey] || len(o.LocalStorage) > 16384 {
			return errors.New("invalid storage origin")
		}
		seen[scopeKey] = true
		if err := validateIndexedDB(o.IndexedDB, state.StorageVersion); err != nil {
			return err
		}
		keys := map[string]bool{}
		for _, v := range o.LocalStorage {
			nameKey := v.nameKey()
			if keys[nameKey] || len(nameKey)/2 > 65536 || len(v.valueJSON()) > maxStorageBytes {
				return errors.New("invalid localStorage entry")
			}
			keys[nameKey] = true
		}
	}
	for _, c := range state.Cookies {
		host := strings.TrimPrefix(c.Domain, ".")
		if host == "" || strings.ContainsAny(host, "/\\:@?#\r\n\x00") || len(host) > 253 || len(c.Name) > 65536 || len(c.Value) > 65536 || strings.ContainsAny(c.Name, "\r\n\x00") || strings.ContainsAny(c.Value, "\r\n\x00") || len(c.Path) > 4096 || !strings.HasPrefix(c.Path, "/") || math.IsNaN(c.Expires) || math.IsInf(c.Expires, 0) || c.Expires < -1 {
			return errors.New("invalid stored cookie")
		}
		if public {
			if _, err := cleanHost(host); err != nil {
				return errors.New("invalid stored cookie domain")
			}
		}
		if !public && host != "demo.invalid" {
			return errors.New("cookie outside fixture origin")
		}
		if ip, err := netip.ParseAddr(host); err == nil && !publicIP(ip) && public {
			return errors.New("cookie domain is not public")
		}
		if c.SameSite != "" && c.SameSite != "Lax" && c.SameSite != "Strict" && c.SameSite != "None" {
			return errors.New("invalid stored cookie sameSite")
		}
		if nonemptyJSON(c.PartitionKey) {
			var site string
			if json.Unmarshal(c.PartitionKey, &site) != nil || !validStateOrigin(site, public) || !c.Secure {
				return errors.New("invalid partitioned cookie")
			}
		} else if c.CrossSiteAncestor != nil {
			return errors.New("partition ancestor without partition key")
		}
	}
	return nil
}

func (s *Session) rememberOrigin(raw string, main bool) {
	origin := originOf(raw)
	if origin == "" {
		return
	}
	s.stateMu.Lock()
	defer s.stateMu.Unlock()
	if s.origins == nil {
		s.origins = map[string]struct{}{}
	}
	if _, ok := s.origins[origin]; !ok {
		if len(s.origins) >= maxStorageOrigins {
			s.storageOverflow = true
		} else {
			s.origins[origin] = struct{}{}
		}
	}
	if main {
		if s.firstOrigin == "" {
			s.firstOrigin = origin
		} else if s.firstOrigin != origin {
			s.multipleOrigins = true
		}
	}
}

// storagePage runs only empty intercepted documents in the session context.
// It never loads an origin's application, emits a server request or runs its JS.
// The caller holds s.mu (and e.mu while importing a not-yet-published context).
func (s *Session) storagePage(work func(context.Context, *chromedp.Target) error) error {
	defer s.expectPage()()
	ctx, cancel := chromedp.NewContext(s.root, chromedp.WithExistingBrowserContext(s.id))
	defer cancel()
	if err := initializeWithDeadline(ctx, cancel, func() error { return chromedp.Do(ctx) }); err != nil {
		return err
	}
	client := chromedp.FromContext(ctx).Target
	if err := chromedp.Listen(ctx, func(event any) {
		p, ok := event.(*fetch.EventRequestPaused)
		if !ok {
			return
		}
		go func() {
			c, stop := context.WithTimeout(ctx, timeout)
			defer stop()
			_, _ = cdp.Call(c, client, fetch.FulfillRequest, fetch.FulfillRequestParams{RequestID: p.RequestID, ResponseCode: 200, ResponseHeaders: []*fetch.HeaderEntry{{Name: "Content-Type", Value: "text/html; charset=utf-8"}, {Name: "Content-Security-Policy", Value: "default-src 'none'; script-src 'none'; connect-src 'none'; worker-src 'none'; frame-src 'none'"}}, Body: []byte("<!doctype html><title>Storage transfer</title>")})
		}()
	}); err != nil {
		return err
	}
	c, stop := context.WithTimeout(ctx, 30*time.Second)
	defer stop()
	if _, err := cdp.Call(c, client, network.SetBypassServiceWorker, network.SetBypassServiceWorkerParams{Bypass: true}); err != nil {
		return err
	}
	if _, err := cdp.Call(c, client, fetch.Enable, fetch.EnableParams{}); err != nil {
		return err
	}
	return work(c, client)
}
func (s *Session) importStorageLocked(state StorageState) error {
	state = normalizeLegacyStorageState(state)
	cookies := make([]*network.CookieParam, 0, len(state.Cookies))
	for _, c := range state.Cookies {
		if c.Expires > 0 && c.Expires <= float64(time.Now().Unix()) {
			continue
		}
		v := &network.CookieParam{Name: c.Name, Value: c.Value, Domain: c.Domain, Path: c.Path, HTTPOnly: c.HTTPOnly, Secure: c.Secure, SameSite: network.CookieSameSite(c.SameSite)}
		if c.Expires > 0 {
			v.Expires = cdp.TimeSinceEpoch(c.Expires)
		}
		if nonemptyJSON(c.PartitionKey) {
			var site string
			_ = json.Unmarshal(c.PartitionKey, &site)
			ancestor := true
			if c.CrossSiteAncestor != nil {
				ancestor = *c.CrossSiteAncestor
			}
			v.PartitionKey = &network.CookiePartitionKey{TopLevelSite: site, HasCrossSiteAncestor: ancestor}
		}
		cookies = append(cookies, v)
	}
	if len(cookies) > 0 {
		ctx, cancel := s.contextTimeout()
		_, err := cdp.Call(ctx, chromedp.FromContext(s.root).Browser, storage.SetCookies, storage.SetCookiesParams{BrowserContextID: s.id, Cookies: cookies})
		cancel()
		if err != nil {
			return err
		}
	}
	for _, o := range state.Origins {
		if s.public {
			u, _ := url.Parse(o.Origin)
			ctx, cancel := s.contextTimeout()
			_, err := s.engine.webProxy.resolve(ctx, u.Hostname())
			cancel()
			if err != nil {
				return errors.New("storage origin is not public")
			}
		}
		err := s.withStorageScope(o, func(ctx context.Context, c *chromedp.Target, execution runtime.ExecutionContextID) error {
			return s.restoreStorageOrigin(ctx, c, o, state.StorageVersion, execution)
		})
		if err != nil {
			return err
		}
		s.rememberOrigin(o.Origin, false)
		s.rememberStorageScope(o)
	}
	return nil
}

// StorageState exports cookies and all observed origins without closing or
// navigating a user tab. Failure leaves the running session untouched.
func (s *Session) StorageState() (StorageState, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := StorageState{StorageVersion: StorageTransferVersion, Cookies: []StorageCookie{}, Origins: []StorageOrigin{}}
	if s.contextClosed() {
		return out, ErrClosed
	}
	scopes, err := s.observedStorageScopes()
	if err != nil {
		return out, err
	}
	ctx, cancel := s.contextTimeout()
	defer cancel()
	cookies, err := cdp.Call(ctx, chromedp.FromContext(s.root).Browser, storage.GetCookies, storage.GetCookiesParams{BrowserContextID: s.id})
	if err != nil {
		return out, err
	}
	for _, c := range cookies.Cookies {
		if c.PartitionKeyOpaque {
			return out, errors.New("opaque partitioned cookie cannot be preserved")
		}
		same := string(c.SameSite)
		if same == "" {
			same = "Lax"
		}
		saved := StorageCookie{Name: c.Name, Value: c.Value, Domain: c.Domain, Path: c.Path, Expires: c.Expires, HTTPOnly: c.HTTPOnly, Secure: c.Secure, SameSite: same}
		if c.PartitionKey != nil {
			saved.PartitionKey, _ = json.Marshal(c.PartitionKey.TopLevelSite)
			ancestor := c.PartitionKey.HasCrossSiteAncestor
			saved.CrossSiteAncestor = &ancestor
		}
		out.Cookies = append(out.Cookies, saved)
	}
	sort.Slice(out.Cookies, func(i, j int) bool {
		a, b := out.Cookies[i], out.Cookies[j]
		if a.Domain != b.Domain {
			return a.Domain < b.Domain
		}
		if a.Path != b.Path {
			return a.Path < b.Path
		}
		if a.Name != b.Name {
			return a.Name < b.Name
		}
		if string(a.PartitionKey) != string(b.PartitionKey) {
			return string(a.PartitionKey) < string(b.PartitionKey)
		}
		return a.CrossSiteAncestor != nil && b.CrossSiteAncestor != nil && !*a.CrossSiteAncestor && *b.CrossSiteAncestor
	})
	for _, scope := range scopes {
		if !validStateOrigin(scope.Origin, s.public) {
			return out, errors.New("storage origin cannot be transferred")
		}
		err = s.withStorageScope(scope, func(ctx context.Context, c *chromedp.Target, execution runtime.ExecutionContextID) error {
			state, e := s.collectStorageOrigin(ctx, c, scope.Origin, execution)
			if e != nil {
				return e
			}
			state.Partition = scope.Partition
			if state.codecVersion != StorageTransferVersion {
				out.StorageVersion = 0
			}
			out.Origins = append(out.Origins, state)
			return nil
		})
		if err != nil {
			return out, err
		}
	}
	if err != nil {
		return out, err
	}
	return out, ValidateStorageState(out, s.public)
}

type tabActivity struct {
	mu       sync.Mutex
	requests map[network.RequestID]struct{}
	writes   map[network.RequestID]struct{}
	sockets  map[network.RequestID]struct{}
	revision uint64
}

func (t *Tab) trackActivity(event any) {
	if p, ok := event.(*page.EventFrameNavigated); ok && p.Frame != nil {
		t.session.rememberOrigin(p.Frame.URL, p.Frame.ParentID == "")
	}
	a := &t.activity
	a.mu.Lock()
	defer a.mu.Unlock()
	switch p := event.(type) {
	case *network.EventRequestWillBeSent:
		if p.Request != nil {
			if a.requests == nil {
				a.requests = map[network.RequestID]struct{}{}
			}
			a.requests[p.RequestID] = struct{}{}
			a.revision++
		}
		if p.Request != nil && p.Request.Method != "GET" && p.Request.Method != "HEAD" && p.Request.Method != "OPTIONS" {
			if a.writes == nil {
				a.writes = map[network.RequestID]struct{}{}
			}
			a.writes[p.RequestID] = struct{}{}
		}
	case *network.EventLoadingFinished:
		if _, ok := a.requests[p.RequestID]; ok {
			delete(a.requests, p.RequestID)
			a.revision++
		}
		delete(a.writes, p.RequestID)
	case *network.EventLoadingFailed:
		if _, ok := a.requests[p.RequestID]; ok {
			delete(a.requests, p.RequestID)
			a.revision++
		}
		delete(a.writes, p.RequestID)
	case *network.EventWebSocketCreated:
		if a.sockets == nil {
			a.sockets = map[network.RequestID]struct{}{}
		}
		a.sockets[p.RequestID] = struct{}{}
		a.revision++
	case *network.EventWebSocketClosed:
		delete(a.sockets, p.RequestID)
		a.revision++
	case *page.EventFrameNavigated:
		a.revision++
	}
}
func (s *Session) PendingWrites() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for t := range s.tabs {
		t.activity.mu.Lock()
		n += len(t.activity.writes)
		t.activity.mu.Unlock()
	}
	return n
}
func (s *Session) HasOpenSockets() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for t := range s.tabs {
		t.activity.mu.Lock()
		n := len(t.activity.sockets)
		t.activity.mu.Unlock()
		if n > 0 {
			return true
		}
	}
	return false
}

// StorageCanReturn is the same conservative origin/cookie gate used by the
// existing client-first idle handoff. Explicit returns may retain more state.
func StorageCanReturn(raw string, state StorageState, versions ...int) bool {
	if len(versions) > 0 && versions[0] == StorageTransferVersion {
		return state.StorageVersion == StorageTransferVersion && originOf(raw) != ""
	}
	if ClientStorageTransferable(state) != nil {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil || originOf(raw) == "" {
		return false
	}
	for _, o := range state.Origins {
		if o.Origin != originOf(raw) && len(o.LocalStorage) > 0 {
			return false
		}
	}
	for _, c := range state.Cookies {
		if c.Expires > 0 && c.Expires <= float64(time.Now().Unix()) {
			continue
		}
		host := strings.TrimPrefix(c.Domain, ".")
		if nonemptyJSON(c.PartitionKey) || (u.Hostname() != host && !(strings.HasPrefix(c.Domain, ".") && strings.HasSuffix(u.Hostname(), "."+host))) {
			return false
		}
	}
	return true
}

// CanReturnToClient never changes ownership. It rejects state that an idle
// reload would lose. The HTTP layer also checks viewer activity and serializes
// export/close behind user actions.
func (t *Tab) CanReturnToClient(versions ...int) (bool, error) {
	v2 := len(versions) > 0 && versions[0] == StorageTransferVersion
	ok := false
	err := t.withTab(func() error {
		s := t.session
		if len(s.tabs) != 1 {
			return nil
		}
		s.stateMu.Lock()
		multiple := (!v2 && s.multipleOrigins) || s.storageOverflow
		s.stateMu.Unlock()
		if multiple {
			return nil
		}
		a := &t.activity
		a.mu.Lock()
		busy := len(a.requests) > 0 || len(a.sockets) > 0
		revision := a.revision
		a.mu.Unlock()
		if busy {
			return nil
		}
		ctx, cancel := s.contextTimeout()
		defer cancel()
		targets, err := cdp.Call(ctx, chromedp.FromContext(s.root).Browser, target.GetTargets, target.GetTargetsParams{})
		if err != nil {
			return err
		}
		for _, v := range targets.TargetInfos {
			if v.BrowserContextID == s.id && !s.pages.ownsWorker(v) && (v.Type == "service_worker" || v.Type == "shared_worker") {
				return nil
			}
		}
		yes := true
		code := `(async()=>{
   if(document.readyState!=='complete'||sessionStorage.length||window.frames.length)return false;
   if(typeof indexedDB.databases!=='function'||(await indexedDB.databases()).length)return false;
   if(document.querySelector('iframe,frame,canvas,[contenteditable]:not([contenteditable="false"])'))return false;
   if([...document.querySelectorAll('audio,video')].some(m=>!m.paused&&!m.ended))return false;
   for(const el of document.querySelectorAll('input,textarea,select')){
    if(el.type==='file'&&el.files?.length)return false;
    if(el.type==='checkbox'||el.type==='radio'){if(el.checked!==el.defaultChecked)return false;}
    else if(el.tagName==='SELECT'){
     if([...el.options].some(o=>o.selected!==o.defaultSelected)&&(el.multiple||[...el.options].some(o=>o.defaultSelected)||el.selectedIndex!==0))return false;
    }else if(el.value!==el.defaultValue)return false;
   }
   return true;
  })()`
		if v2 {
			code = strings.Replace(code, "if(typeof indexedDB.databases!=='function'||(await indexedDB.databases()).length)return false;", "if(typeof indexedDB.databases!=='function')return false;", 1)
		}
		if s.sessionStorageVersion == SessionStorageTransferVersion {
			code = strings.Replace(code, "||sessionStorage.length", "", 1)
		}
		result, err := cdp.Call(ctx, chromedp.FromContext(t.ctx).Target, runtime.Evaluate, runtime.EvaluateParams{Expression: code, AwaitPromise: &yes, ReturnByValue: &yes, Timeout: 5000})
		if err != nil {
			return err
		}
		if result.ExceptionDetails != nil || result.Result == nil {
			return nil
		}
		if json.Unmarshal([]byte(result.Result.Value), &ok) != nil {
			ok = false
		}
		a.mu.Lock()
		if a.revision != revision || len(a.requests) > 0 || len(a.sockets) > 0 {
			ok = false
		}
		a.mu.Unlock()
		return nil
	})
	return ok, err
}
