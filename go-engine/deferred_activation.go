package engine

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/chromedp"
)

const DeferredActivationVersion = 1

// PreparedActivation owns a verified, newly created native about:blank tab.
// Navigation is dispatched at most once. An uncertain dispatch keeps this copy
// and is reconciled by observing its native commit, never by replay or discard.
type PreparedActivation struct {
	tab              *Tab
	commitMu         sync.Mutex
	dispatched       bool
	committed        cdp.LoaderID
	url              string
	state            string
	frame            cdp.FrameID
	loader           cdp.LoaderID
	expectedLoader   cdp.LoaderID
	navigationFailed bool
	document         frameDocument
	sessionState     *SessionStorageState
	sessionJSON      []byte
}

func (s *Session) PrepareActivation(url string, persistent *StorageState, sessionState *SessionStorageState) (*PreparedActivation, error) {
	if !s.AllowsURL(url) {
		return nil, errors.New("activation address outside session policy")
	}
	var tab *Tab
	var err error
	if sessionState != nil {
		tab, err = s.NewTabWithSessionStorage(*sessionState)
	} else {
		tab, err = s.NewTab()
	}
	if err != nil {
		return nil, err
	}
	// Failed construction leaves the exact context owned by its caller.
	p := &PreparedActivation{tab: tab, url: url, state: "prepared"}
	s.mu.Lock()
	docs, readErr := tab.returnStateDocuments()
	if readErr == nil && len(docs) != 1 {
		readErr = errors.New("prepared application target has unexpected documents")
	}
	if readErr == nil {
		p.document = docs[0]
		tree, treeErr := p.nativeTreeLocked()
		readErr = treeErr
		if readErr == nil {
			if tree.Frame.URL != "about:blank" || tree.Frame.ParentID != "" || len(tree.ChildFrames) != 0 {
				readErr = errors.New("prepared application target is not an unchanged blank document")
			} else {
				p.frame, p.loader = tree.Frame.ID, tree.Frame.LoaderID
			}
		}
	}
	if readErr == nil && sessionState != nil {
		mirror := tab.sessionStorage
		if mirror == nil {
			readErr = errors.New("prepared sessionStorage receipt is unavailable")
		} else {
			mirror.mu.Lock()
			if mirror.closed || mirror.err != nil || mirror.revision != 0 {
				readErr = errors.New("prepared sessionStorage changed before activation")
			} else {
				state := mirror.snapshotLocked()
				p.sessionJSON, _ = json.Marshal(state)
				p.sessionState = &state
			}
			mirror.mu.Unlock()
		}
	}
	s.mu.Unlock()
	if readErr != nil {
		return nil, readErr
	}
	if err := chromedp.Listen(tab.ctx, func(event any) {
		if event, ok := event.(*page.EventFrameNavigated); ok && event.Frame != nil {
			f := event.Frame
			if f.ID != p.frame || f.ParentID != "" || f.LoaderID == "" || f.LoaderID == p.loader || f.UnreachableURL != "" || (f.URL == "about:blank" && p.url != "about:blank") {
				return
			}
			p.commitMu.Lock()
			if p.dispatched && p.committed == "" {
				p.committed = f.LoaderID
			}
			p.commitMu.Unlock()
		}
	}); err != nil {
		return nil, err
	}
	actual, err := s.StorageState()
	if err != nil {
		return nil, err
	}
	expected := StorageState{StorageVersion: StorageTransferVersion, Cookies: []StorageCookie{}, Origins: []StorageOrigin{}}
	if persistent != nil {
		expected = *persistent
	}
	a, err := canonicalPreparedStorage(actual)
	if err != nil {
		return nil, err
	}
	b, err := canonicalPreparedStorage(expected)
	if err != nil || !bytes.Equal(a, b) {
		return nil, errors.New("restored persistent storage did not match its source")
	}
	s.mu.Lock()
	err = p.checkPreparedLocked()
	s.mu.Unlock()
	if err != nil {
		return nil, err
	}
	return p, nil
}
func (p *PreparedActivation) Tab() *Tab { return p.tab }

func (p *PreparedActivation) nativeTreeLocked() (*page.FrameTree, error) {
	s, t := p.tab.session, p.tab
	if s.contextClosed() || t.ctx.Err() != nil {
		return nil, ErrClosed
	}
	if _, ok := s.tabs[t]; !ok {
		return nil, ErrClosed
	}
	if (p.state == "prepared" && len(s.tabs) != 1) || t.frames == nil || t.frames.main == nil {
		return nil, errors.New("prepared application target identity changed")
	}
	ref := t.frames.main
	ctx, stop := context.WithTimeout(ref.ctx, timeout)
	defer stop()
	tree, err := cdp.Call(ctx, ref.client, page.GetFrameTree, cdp.Empty{})
	if err != nil {
		return nil, err
	}
	if tree.FrameTree == nil || tree.FrameTree.Frame == nil || tree.FrameTree.Frame.ID != cdp.FrameID(ref.client.TargetID) {
		return nil, errors.New("prepared application native frame identity changed")
	}
	if p.frame != "" && tree.FrameTree.Frame.ID != p.frame {
		return nil, errors.New("prepared application target was replaced")
	}
	return tree.FrameTree, nil
}
func (p *PreparedActivation) checkPreparedLocked() error {
	if p.state != "prepared" {
		return errors.New("application activation is no longer prepared")
	}
	tree, err := p.nativeTreeLocked()
	if err != nil {
		return err
	}
	if tree.Frame.URL != "about:blank" || tree.Frame.LoaderID != p.loader || len(tree.ChildFrames) != 0 || !p.tab.frameCurrent(p.document) {
		return errors.New("prepared application document changed")
	}
	if p.sessionState != nil {
		m := p.tab.sessionStorage
		m.mu.Lock()
		defer m.mu.Unlock()
		raw, _ := json.Marshal(m.snapshotLocked())
		if m.closed || m.err != nil || m.revision != 0 || !bytes.Equal(raw, p.sessionJSON) {
			return errors.New("prepared sessionStorage changed")
		}
	}
	return nil
}

// VerifiedSessionStorage returns the native-verified seed from this same,
// unchanged scriptless target, not an export of an arbitrary blank tab.
func (p *PreparedActivation) VerifiedSessionStorage() (*SessionStorageState, error) {
	s := p.tab.session
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := p.checkPreparedLocked(); err != nil {
		return nil, err
	}
	if p.sessionState == nil {
		return nil, nil
	}
	var copy SessionStorageState
	if err := json.Unmarshal(p.sessionJSON, &copy); err != nil {
		return nil, err
	}
	return &copy, nil
}

func failedBeforeCommit(failed, committed, originalBlank, matchingErrorPage bool) bool {
	return failed && !committed && (originalBlank || matchingErrorPage)
}

func (p *PreparedActivation) statusLocked() (string, error) {
	switch p.state {
	case "prepared":
		return p.state, p.checkPreparedLocked()
	case "activated":
		// Historical dispatch stays sticky, but every recovery response must
		// still prove that this exact native destination is present and usable.
		_, err := p.nativeTreeLocked()
		return p.state, err
	case "aborting", "aborted", "navigation-failed":
		return p.state, nil
	case "activating":
		tree, err := p.nativeTreeLocked()
		if err != nil {
			return p.state, err
		}
		f := tree.Frame
		p.commitMu.Lock()
		committed := p.committed
		p.commitMu.Unlock()
		if failedBeforeCommit(p.navigationFailed, committed != "", f.LoaderID == p.loader && f.URL == "about:blank", f.UnreachableURL != "" && f.LoaderID != "" && f.LoaderID == p.expectedLoader) {
			p.state = "navigation-failed"
			return p.state, nil
		}
		// Keep the first actual application commit across its own immediate
		// redirect. An attempted request or ACK alone remains insufficient.
		if committed != "" && (p.expectedLoader == "" || committed == p.expectedLoader) {
			p.state = "activated"
		}
		// A current native tree can also confirm that exact commit before the
		// listener is delivered; a different current loader does not erase it.
		if f.LoaderID != "" && f.LoaderID != p.loader && (f.URL != "about:blank" || p.url == "about:blank") && f.UnreachableURL == "" && (p.expectedLoader == "" || f.LoaderID == p.expectedLoader) {
			p.state = "activated"
		}
		return p.state, nil
	default:
		return p.state, errors.New("application activation state is unavailable")
	}
}
func (p *PreparedActivation) Status() (string, error) {
	s := p.tab.session
	s.mu.Lock()
	defer s.mu.Unlock()
	return p.statusLocked()
}

func (p *PreparedActivation) Activate() (string, error) {
	s := p.tab.session
	s.mu.Lock()
	defer s.mu.Unlock()
	if p.state != "prepared" {
		return p.statusLocked()
	}
	if err := p.checkPreparedLocked(); err != nil {
		return p.state, err
	}
	if s.public {
		url, err := parsePublicURL(p.url)
		if err != nil {
			return p.state, err
		}
		ctx, stop := context.WithTimeout(p.tab.ctx, 8*time.Second)
		_, err = s.engine.webProxy.resolve(ctx, url.Hostname())
		stop()
		if err != nil {
			return p.state, err
		}
	}
	// Set before the sole send; uncertainty cannot authorize replay or disposal.
	p.state = "activating"
	p.commitMu.Lock()
	p.dispatched = true
	p.commitMu.Unlock()
	ctx, stop := context.WithTimeout(p.tab.ctx, timeout)
	defer stop()
	result, err := cdp.Call(ctx, p.tab.frames.main.client, page.Navigate, page.NavigateParams{URL: p.url})
	if err != nil {
		return p.state, err
	}
	if result.ErrorText != "" {
		if result.FrameID == p.frame && result.ErrorText != "net::ERR_ABORTED" {
			p.navigationFailed = true
			p.expectedLoader = result.LoaderID
			return p.statusLocked()
		}
		return p.state, fmt.Errorf("application navigation failed: %s", result.ErrorText)
	}
	if result.FrameID != p.frame {
		return p.state, errors.New("application navigation changed native frame identity")
	}
	p.expectedLoader = result.LoaderID
	return p.statusLocked()
}
func (p *PreparedActivation) Abort() (string, error) {
	s := p.tab.session
	s.mu.Lock()
	if p.state == "aborted" {
		s.mu.Unlock()
		return "aborted", nil
	}
	if p.state != "prepared" && p.state != "aborting" && p.state != "navigation-failed" {
		state := p.state
		s.mu.Unlock()
		return state, errors.New("application activation was dispatched and cannot be aborted")
	}
	// An inert or conclusively failed context is ours even if its tab is gone.
	p.state = "aborting"
	s.mu.Unlock()
	err := s.Close()
	s.mu.Lock()
	defer s.mu.Unlock()
	if err == nil {
		p.state = "aborted"
	}
	return p.state, err
}

// Canonical comparison retains cookie metadata and the lossless DOMString
// representation. Only unordered storage collections and native session-cookie
// defaults are normalized; graph node order and all graph payloads stay intact.
func canonicalPreparedStorage(state StorageState) ([]byte, error) {
	state = normalizeLegacyStorageState(state)
	cookies := []string{}
	for _, c := range state.Cookies {
		if c.Expires <= 0 {
			c.Expires = -1
		}
		if c.SameSite == "" {
			c.SameSite = "Lax"
		}
		if nonemptyJSON(c.PartitionKey) {
			if c.CrossSiteAncestor == nil {
				yes := true
				c.CrossSiteAncestor = &yes
			}
		} else {
			c.PartitionKey = nil
			c.CrossSiteAncestor = nil
		}
		raw, err := json.Marshal(c)
		if err != nil {
			return nil, err
		}
		value, err := canonicalPreparedJSON(raw)
		if err != nil {
			return nil, err
		}
		cookies = append(cookies, value)
	}
	sort.Strings(cookies)
	origins := []string{}
	for _, o := range state.Origins {
		if len(o.LocalStorage) == 0 && !nonemptyJSON(o.IndexedDB) {
			continue
		}
		if state.StorageVersion == 0 && nonemptyJSON(o.IndexedDB) {
			return nil, errors.New("deferred rich storage requires the versioned codec")
		}
		o.LocalStorage = append([]StorageEntry(nil), o.LocalStorage...)
		sortSessionStorageEntries(o.LocalStorage)
		if o.LocalStorage == nil {
			o.LocalStorage = []StorageEntry{}
		}
		idb, err := canonicalPreparedIDB(o.IndexedDB)
		if err != nil {
			return nil, err
		}
		o.IndexedDB = idb
		raw, err := json.Marshal(o)
		if err != nil {
			return nil, err
		}
		value, err := canonicalPreparedJSON(raw)
		if err != nil {
			return nil, err
		}
		origins = append(origins, value)
	}
	sort.Strings(origins)
	return json.Marshal(struct{ Cookies, Origins []string }{cookies, origins})
}
func canonicalPreparedIDB(raw json.RawMessage) (json.RawMessage, error) {
	if !nonemptyJSON(raw) {
		return json.RawMessage("[]"), nil
	}
	var databases []map[string]json.RawMessage
	if err := json.Unmarshal(raw, &databases); err != nil {
		return nil, err
	}
	for _, db := range databases {
		var stores []map[string]json.RawMessage
		if err := json.Unmarshal(db["stores"], &stores); err != nil {
			return nil, err
		}
		for _, store := range stores {
			for _, key := range []string{"indexes", "records"} {
				normalized, err := sortPreparedJSONCollection(store[key])
				if err != nil {
					return nil, err
				}
				store[key] = normalized
			}
		}
		encoded, err := json.Marshal(stores)
		if err != nil {
			return nil, err
		}
		db["stores"], err = sortPreparedJSONCollection(encoded)
		if err != nil {
			return nil, err
		}
	}
	encoded, err := json.Marshal(databases)
	if err != nil {
		return nil, err
	}
	return sortPreparedJSONCollection(encoded)
}

func sortPreparedJSONCollection(raw json.RawMessage) (json.RawMessage, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return json.RawMessage("[]"), nil
	}
	var list []json.RawMessage
	if err := json.Unmarshal(raw, &list); err != nil {
		return nil, err
	}
	type item struct {
		raw json.RawMessage
		key string
	}
	sorted := make([]item, 0, len(list))
	for _, raw := range list {
		key, err := canonicalPreparedJSON(raw)
		if err != nil {
			return nil, err
		}
		sorted = append(sorted, item{raw, key})
	}
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].key < sorted[j].key })
	out := make([]json.RawMessage, 0, len(sorted))
	for _, item := range sorted {
		out = append(out, item.raw)
	}
	return json.Marshal(out)
}
func canonicalPreparedJSON(raw json.RawMessage) (string, error) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 {
		return "", errors.New("empty storage value")
	}
	switch raw[0] {
	case '"':
		// Decode to native UTF-16 units, never to replacement-rune Go strings.
		key, err := storageStringKey(raw)
		if err != nil {
			return "", err
		}
		encoded, _ := json.Marshal("s" + hex.EncodeToString([]byte(key)))
		return string(encoded), nil
	case '[':
		var values []json.RawMessage
		if err := json.Unmarshal(raw, &values); err != nil {
			return "", err
		}
		parts := make([]string, 0, len(values))
		for _, v := range values {
			part, err := canonicalPreparedJSON(v)
			if err != nil {
				return "", err
			}
			parts = append(parts, part)
		}
		return "[" + strings.Join(parts, ",") + "]", nil
	case '{':
		// v2 graph objects use codec schema keys; user property names are stored
		// as lossless values inside the graph's property arrays.
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(raw, &fields); err != nil {
			return "", err
		}
		keys := make([]string, 0, len(fields))
		for k := range fields {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		parts := make([]string, 0, len(keys))
		for _, k := range keys {
			value, err := canonicalPreparedJSON(fields[k])
			if err != nil {
				return "", err
			}
			key, _ := json.Marshal(k)
			parts = append(parts, string(key)+":"+value)
		}
		return "{" + strings.Join(parts, ",") + "}", nil
	default:
		var compact bytes.Buffer
		if err := json.Compact(&compact, raw); err != nil {
			return "", err
		}
		return compact.String(), nil
	}
}
