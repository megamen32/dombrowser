package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"

	"github.com/chromedp/cdproto"
	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/domstorage"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/storage"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

// This separately negotiated envelope belongs to one top-level tab. It is
// deliberately absent from StorageState and from persistent browser profiles.
const SessionStorageTransferVersion = 1

type SessionStorageState struct {
	Version int                    `json:"version"`
	Origins []SessionStorageOrigin `json:"origins"`
}
type SessionStorageOrigin struct {
	Origin    string            `json:"origin"`
	Partition *StoragePartition `json:"partition,omitempty"`
	Entries   []StorageEntry    `json:"entries"`
}

func sessionStorageScope(o SessionStorageOrigin) StorageOrigin {
	return StorageOrigin{Origin: o.Origin, Partition: o.Partition}
}
func sessionStorageNativeKey(scope StorageOrigin) (string, error) {
	u, err := storageOriginURL(scope.Origin)
	if err != nil || scope.Origin != u.Scheme+"://"+u.Host {
		return "", errors.New("invalid sessionStorage origin")
	}
	key := scope.Origin + "/"
	if p := scope.Partition; p != nil {
		top, err := storageSchemefulSite(p.TopLevelSite)
		if err != nil || top != p.TopLevelSite || !p.HasCrossSiteAncestor {
			return "", errors.New("unsupported sessionStorage partition")
		}
		site, err := storageSchemefulSite(scope.Origin)
		if err != nil {
			return "", err
		}
		if top == site {
			key += "^31"
		} else {
			key += "^0" + top
		}
	}
	actual, err := storageScopeFromKey(key)
	if err != nil || storageScopeIdentity(actual) != storageScopeIdentity(scope) {
		return "", errors.New("unsupported sessionStorage partition")
	}
	return key, nil
}
func ValidateSessionStorageState(state SessionStorageState, public bool) error {
	if state.Version != SessionStorageTransferVersion || state.Origins == nil {
		return errors.New("unsupported sessionStorage transfer version")
	}
	raw, err := json.Marshal(state)
	if err != nil || len(raw) > maxStorageBytes || len(state.Origins) > maxStorageOrigins {
		return errors.New("sessionStorage exceeds the handoff budget")
	}
	// Reuse exact DOMString and origin rules without importing ephemeral state
	// through persistent storage helpers or putting it in a profile.
	validation := StorageState{StorageVersion: StorageTransferVersion}
	for _, origin := range state.Origins {
		if len(origin.Entries) == 0 {
			return errors.New("empty sessionStorage scopes must be omitted")
		}
		if _, err := sessionStorageNativeKey(sessionStorageScope(origin)); err != nil {
			return err
		}
		validation.Origins = append(validation.Origins, StorageOrigin{Origin: origin.Origin, Partition: origin.Partition, LocalStorage: origin.Entries})
	}
	return ValidateStorageState(validation, public)
}

// ValidateNativeSessionStorageRestore is an import-only native Chromium
// constraint. Its backend encodes keys as UTF-8; unpaired UTF-16 key units can
// collide after renderer/cache turnover even when an immediate helper readback
// succeeds. Portable capture/export retains these keys exactly.
func ValidateNativeSessionStorageRestore(state SessionStorageState, public bool) error {
	if err := ValidateSessionStorageState(state, public); err != nil {
		return err
	}
	for _, origin := range state.Origins {
		for _, entry := range origin.Entries {
			key := entry.nameKey()
			for i := 0; i < len(key); i += 2 {
				unit := uint16(key[i])<<8 | uint16(key[i+1])
				if unit >= 0xD800 && unit <= 0xDBFF {
					if i+3 < len(key) {
						next := uint16(key[i+2])<<8 | uint16(key[i+3])
						if next >= 0xDC00 && next <= 0xDFFF {
							i += 2
							continue
						}
					}
					return errors.New("unpaired UTF-16 sessionStorage keys cannot be preserved by native Chrome; source session is preserved")
				}
				if unit >= 0xDC00 && unit <= 0xDFFF {
					return errors.New("unpaired UTF-16 sessionStorage keys cannot be preserved by native Chrome; source session is preserved")
				}
			}
		}
	}
	return nil
}

func cloneSessionStorageEntry(entry StorageEntry) StorageEntry {
	entry.rawName = append(json.RawMessage(nil), entry.rawName...)
	entry.rawValue = append(json.RawMessage(nil), entry.rawValue...)
	return entry
}
func copySessionStoragePartition(partition *StoragePartition) *StoragePartition {
	if partition == nil {
		return nil
	}
	copy := *partition
	return &copy
}
func sessionStorageEntry(name, value json.RawMessage) (StorageEntry, error) {
	var entry StorageEntry
	raw, err := json.Marshal(struct {
		Name  json.RawMessage `json:"name"`
		Value json.RawMessage `json:"value"`
	}{name, value})
	if err != nil {
		return entry, err
	}
	err = json.Unmarshal(raw, &entry)
	return entry, err
}
func sameStorageEntries(a, b []StorageEntry) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		av, ae := storageStringKey(a[i].valueJSON())
		bv, be := storageStringKey(b[i].valueJSON())
		if ae != nil || be != nil || a[i].nameKey() != b[i].nameKey() || av != bv {
			return false
		}
	}
	return true
}
func sortedSessionStorageEntries(values map[string]StorageEntry) []StorageEntry {
	out := make([]StorageEntry, 0, len(values))
	for _, entry := range values {
		out = append(out, cloneSessionStorageEntry(entry))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].nameKey() < out[j].nameKey() })
	return out
}

// One namespace fans its native events out to multiple inspector agents. Each
// agent is an ordered stream; a delayed second stream must not replay old writes.
type sessionStorageMutation struct {
	serial uint64
	method string
	name   string
	old    string
	next   string
}

func (a sessionStorageMutation) same(b sessionStorageMutation) bool {
	return a.method == b.method && a.name == b.name && a.old == b.old && a.next == b.next
}
func (a sessionStorageMutation) size() int {
	return 40 + len(a.method) + len(a.name) + len(a.old) + len(a.next)
}

type tabSessionStorageScope struct {
	scope   StorageOrigin
	entries map[string]StorageEntry
	log     []sessionStorageMutation
	cursors map[target.SessionID]int
}
type tabSessionStorage struct {
	wire         *bootstrapTransport // exact browser generation, never Engine.bootstrap after restart
	mu           sync.Mutex
	scopes       map[string]*tabSessionStorageScope
	clients      map[target.SessionID]*chromedp.Target
	admitted     map[target.SessionID]uint64
	journalBytes int
	bytes        int
	revision     uint64
	err          error
	closed       bool
	cleanup      sync.Once
	trace        func(target.SessionID, string, json.RawMessage) // optional native-test diagnostics, never set by application code
}

func newTabSessionStorage(wire *bootstrapTransport, knownEmpty bool, initial *SessionStorageState) *tabSessionStorage {
	m := &tabSessionStorage{wire: wire, scopes: map[string]*tabSessionStorageScope{}, clients: map[target.SessionID]*chromedp.Target{}, admitted: map[target.SessionID]uint64{}}
	if wire == nil || (!knownEmpty && initial == nil) {
		m.err = errors.New("sessionStorage baseline is unknown; current session is preserved")
		return m
	}
	if initial != nil {
		for _, origin := range initial.Origins {
			scope := sessionStorageScope(origin)
			scope.Partition = copySessionStoragePartition(scope.Partition)
			key, err := sessionStorageNativeKey(scope)
			if err != nil {
				m.err = err
				break
			}
			value := &tabSessionStorageScope{scope: scope, entries: map[string]StorageEntry{}, cursors: map[target.SessionID]int{}}
			for _, entry := range origin.Entries {
				entry = cloneSessionStorageEntry(entry)
				value.entries[entry.nameKey()] = entry
				m.bytes += len(entry.nameJSON()) + len(entry.valueJSON())
			}
			m.scopes[key] = value
		}
	}
	return m
}
func (m *tabSessionStorage) fail(err error) {
	if m == nil || err == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.err == nil {
		m.err = err
	}
}

// The transport applies raw native events before typed decoding. Decoding keys
// or values into plain Go strings first would replace lone UTF-16 surrogates.
func (w *bootstrapTransport) observeSessionStorage(message *cdproto.Message) {
	if message.ID != 0 {
		return
	}
	method := string(message.Method)
	if method == "Target.detachedFromTarget" {
		var event struct {
			SessionID target.SessionID `json:"sessionId"`
		}
		if json.Unmarshal(message.Params, &event) == nil && event.SessionID != "" {
			w.retireSessionStorageRoute(event.SessionID)
		}
		return
	}
	if message.SessionID == "" {
		return
	}
	if !strings.HasPrefix(method, "DOMStorage.") && method != "Inspector.targetCrashed" {
		return
	}
	w.mu.Lock()
	m := w.sessionStorage[message.SessionID]
	w.mu.Unlock()
	if m == nil {
		return
	}
	if method == "Inspector.targetCrashed" {
		m.fail(errors.New("sessionStorage renderer crashed; current session is preserved"))
		return
	}
	m.mu.Lock()
	trace := m.trace
	m.mu.Unlock()
	if trace != nil {
		trace(message.SessionID, method, json.RawMessage(message.Params))
	}
	m.consume(message.SessionID, method, json.RawMessage(message.Params))
}

// Native detach terminates this exact session's routing. It is not a final
// renderer notification flush: keep historical cursors, entries, journal and
// every uncertainty unchanged. Neither ctx.Done nor frame navigation calls this.
func (w *bootstrapTransport) retireSessionStorageRoute(id target.SessionID) {
	w.mu.Lock()
	defer w.mu.Unlock()
	m := w.sessionStorage[id]
	if m == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(w.sessionStorage, id)
	delete(m.clients, id)
	delete(m.admitted, id)
}

// An Enable failure makes the mirror permanently unsafe for transfer. Release
// only this failed publication's bookkeeping; this is not a renderer retirement
// acknowledgement and must not change historical data or the sticky failure.
func (m *tabSessionStorage) unregisterFailedSessionStorageObserver(client *chromedp.Target) {
	w := m.wire
	if w == nil || client == nil {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.clients[client.SessionID] != client {
		return // a different client now owns this publication
	}
	if w.sessionStorage[client.SessionID] == m {
		delete(w.sessionStorage, client.SessionID)
	}
	delete(m.clients, client.SessionID)
	delete(m.admitted, client.SessionID)
}

func (m *tabSessionStorage) consume(id target.SessionID, method string, raw json.RawMessage) {
	var event struct {
		StorageID *struct {
			SecurityOrigin string `json:"securityOrigin"`
			StorageKey     string `json:"storageKey"`
			IsLocalStorage *bool  `json:"isLocalStorage"`
		} `json:"storageId"`
		Key      json.RawMessage `json:"key"`
		NewValue json.RawMessage `json:"newValue"`
		OldValue json.RawMessage `json:"oldValue"`
	}
	if len(raw) > maxStorageBytes || json.Unmarshal(raw, &event) != nil || event.StorageID == nil || event.StorageID.IsLocalStorage == nil {
		m.fail(errors.New("sessionStorage event could not be preserved"))
		return
	}
	if *event.StorageID.IsLocalStorage {
		return
	}
	key := event.StorageID.StorageKey
	scope, err := storageScopeFromKey(key)
	if err != nil || (event.StorageID.SecurityOrigin != "" && event.StorageID.SecurityOrigin != scope.Origin) {
		m.fail(errors.New("sessionStorage event has an unsupported native scope"))
		return
	}
	// Normalize only through the exact DOMString codec. Go strings here contain
	// encoded UTF-16 code units, not replacement-rune-decoded user data.
	mutation := sessionStorageMutation{method: method}
	var entry StorageEntry
	switch method {
	case "DOMStorage.domStorageItemsCleared":
	case "DOMStorage.domStorageItemRemoved":
		mutation.name, err = storageStringKey(event.Key)
	case "DOMStorage.domStorageItemAdded", "DOMStorage.domStorageItemUpdated":
		entry, err = sessionStorageEntry(event.Key, event.NewValue)
		if err == nil {
			mutation.name = entry.nameKey()
			mutation.next, err = storageStringKey(entry.valueJSON())
		}
		if err == nil && method == "DOMStorage.domStorageItemUpdated" {
			mutation.old, err = storageStringKey(event.OldValue)
		}
	default:
		err = errors.New("unsupported native event")
	}
	if err != nil || len(mutation.name)/2 > 65536 {
		m.fail(errors.New("sessionStorage value could not be preserved"))
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed || m.err != nil {
		return
	}
	admitted, bound := m.admitted[id]
	if !bound || m.clients[id] == nil {
		m.err = errors.New("sessionStorage native observer identity is unknown")
		return
	}
	value := m.scopes[key]
	if value == nil {
		if len(m.scopes) >= maxStorageOrigins {
			m.err = errors.New("too many sessionStorage scopes to transfer")
			return
		}
		value = &tabSessionStorageScope{scope: scope, entries: map[string]StorageEntry{}, cursors: map[target.SessionID]int{}}
		m.scopes[key] = value
	}
	cursor, aligned := value.cursors[id]
	if !aligned {
		// Native enable does not replay history. Registration is a conservative
		// lower bound, because another agent may deliver its queued events first.
		// A repeated matching suffix cannot establish a unique admission point.
		cursor = len(value.log)
		found := false
		for i, recorded := range value.log {
			if recorded.serial < admitted || !recorded.same(mutation) {
				continue
			}
			if found {
				m.err = errors.New("sessionStorage native stream admission is ambiguous; current session is preserved")
				return
			}
			cursor, found = i, true
		}
	}
	if cursor < len(value.log) {
		if !value.log[cursor].same(mutation) {
			m.err = errors.New("sessionStorage native event stream has a gap; current session is preserved")
			return
		}
		value.cursors[id] = cursor + 1
		return // exact next operation from this agent, already applied once
	}
	// Only the next new operation changes the retained state. Native additions,
	// updates and removals must agree with the prior retained value exactly.
	previous, found := value.entries[mutation.name]
	switch method {
	case "DOMStorage.domStorageItemAdded":
		if found {
			m.err = errors.New("sessionStorage event sequence changed; current session is preserved")
			return
		}
	case "DOMStorage.domStorageItemUpdated":
		current, currentErr := storageStringKey(previous.valueJSON())
		if !found || currentErr != nil || current != mutation.old {
			m.err = errors.New("sessionStorage event sequence changed; current session is preserved")
			return
		}
	case "DOMStorage.domStorageItemRemoved":
		if !found {
			m.err = errors.New("sessionStorage event sequence changed; current session is preserved")
			return
		}
	}
	if len(value.log) >= 65536 || m.bytes+m.journalBytes+mutation.size() > maxStorageBytes {
		m.err = errors.New("sessionStorage native event history exceeds the handoff budget")
		return
	}
	switch method {
	case "DOMStorage.domStorageItemsCleared":
		for _, previous := range value.entries {
			m.bytes -= len(previous.nameJSON()) + len(previous.valueJSON())
		}
		clear(value.entries)
	case "DOMStorage.domStorageItemRemoved":
		m.bytes -= len(previous.nameJSON()) + len(previous.valueJSON())
		delete(value.entries, mutation.name)
	case "DOMStorage.domStorageItemAdded", "DOMStorage.domStorageItemUpdated":
		nextBytes := m.bytes + len(entry.nameJSON()) + len(entry.valueJSON())
		if found {
			nextBytes -= len(previous.nameJSON()) + len(previous.valueJSON())
		}
		if nextBytes+m.journalBytes+mutation.size() > maxStorageBytes || (!found && len(value.entries) >= 16384) {
			m.err = errors.New("sessionStorage exceeds the handoff budget")
			return
		}
		m.bytes = nextBytes
		value.entries[mutation.name] = entry
	}
	m.revision++
	mutation.serial = m.revision
	m.journalBytes += mutation.size()
	value.log = append(value.log, mutation)
	value.cursors[id] = len(value.log)
}

func (m *tabSessionStorage) synchronizedLocked() error {
	for _, scope := range m.scopes {
		for _, cursor := range scope.cursors {
			if cursor != len(scope.log) {
				// This includes a retired agent followed by later changes from a
				// different agent. Without an exact native retirement boundary,
				// guessing that its pending stream is complete would lose history.
				return errors.New("sessionStorage native observer streams are not synchronized; current session is preserved")
			}
		}
	}
	return nil
}

func (t *Tab) enableSessionStorageObserver(ctx context.Context, session cdp.Session) error {
	m := t.sessionStorage
	if m == nil {
		return nil
	}
	client, ok := session.(*chromedp.Target)
	if !ok || client.SessionID == "" || client.TargetID == "" {
		m.fail(errors.New("sessionStorage native target is unavailable"))
		return errors.New("sessionStorage native target is unavailable")
	}
	m.mu.Lock()
	already := m.clients[client.SessionID] == client
	m.mu.Unlock()
	if already {
		return nil
	}
	w := m.wire
	if w == nil {
		return errors.New("sessionStorage browser generation is unavailable")
	}
	w.mu.Lock()
	if w.sessionStorage == nil {
		w.sessionStorage = map[target.SessionID]*tabSessionStorage{}
	}
	previous := w.sessionStorage[client.SessionID]
	if (previous != nil && previous != m) || (previous == nil && len(w.sessionStorage) >= 512) {
		w.mu.Unlock()
		m.fail(errors.New("sessionStorage observer capacity reached"))
		return errors.New("sessionStorage observer capacity reached")
	}
	select {
	case <-w.done:
		w.mu.Unlock()
		return ErrClosed
	default:
	}
	// Publish route and client identity atomically against exact native detach.
	// A local caller deadline is not a retirement acknowledgement.
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		w.mu.Unlock()
		return ErrClosed
	}
	w.sessionStorage[client.SessionID] = m
	m.clients[client.SessionID] = client
	m.admitted[client.SessionID] = m.revision + 1
	m.mu.Unlock()
	w.mu.Unlock()
	m.cleanup.Do(func() {
		go func() {
			<-t.ctx.Done()
			m.mu.Lock()
			m.closed = true
			m.mu.Unlock()
			w.mu.Lock()
			for id, owner := range w.sessionStorage {
				if owner == m {
					delete(w.sessionStorage, id)
				}
			}
			w.mu.Unlock()
		}()
	})
	_, err := cdp.Call(ctx, client, domstorage.Enable, cdp.Empty{})
	if err != nil {
		m.fail(errors.New("sessionStorage observation could not start before site execution"))
		m.unregisterFailedSessionStorageObserver(client)
	}
	return err
}
func (m *tabSessionStorage) snapshotLocked() SessionStorageState {
	out := SessionStorageState{Version: SessionStorageTransferVersion, Origins: []SessionStorageOrigin{}}
	for _, scope := range m.scopes {
		if len(scope.entries) == 0 {
			continue
		}
		out.Origins = append(out.Origins, SessionStorageOrigin{Origin: scope.scope.Origin, Partition: copySessionStoragePartition(scope.scope.Partition), Entries: sortedSessionStorageEntries(scope.entries)})
	}
	sort.Slice(out.Origins, func(i, j int) bool {
		return storageScopeIdentity(sessionStorageScope(out.Origins[i])) < storageScopeIdentity(sessionStorageScope(out.Origins[j]))
	})
	return out
}

// Negotiation precedes creation of any application tab. Old clients retain the
// existing refusal, and profiles cannot silently opt into ephemeral state.
func (s *Session) EnableSessionStorageTransfer(version int) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.contextClosed() {
		return ErrClosed
	}
	if version != SessionStorageTransferVersion || len(s.tabs) != 0 {
		return errors.New("sessionStorage transfer must be negotiated before the first tab")
	}
	s.sessionStorageVersion = version
	return nil
}
func readNativeSessionStorage(ctx context.Context, client *chromedp.Target, key string) ([]StorageEntry, error) {
	// The typed CDP []string result replaces lone surrogates; retain raw JSON.
	var result struct {
		Entries [][]json.RawMessage `json:"entries"`
	}
	if err := client.Call(ctx, "DOMStorage.getDOMStorageItems", map[string]any{"storageId": map[string]any{"storageKey": key, "isLocalStorage": false}}, &result); err != nil {
		return nil, err
	}
	return decodeSessionEntries(result.Entries)
}
func decodeSessionEntries(pairs [][]json.RawMessage) ([]StorageEntry, error) {
	if pairs == nil || len(pairs) > 16384 {
		return nil, errors.New("invalid native sessionStorage snapshot")
	}
	entries := make([]StorageEntry, 0, len(pairs))
	for _, pair := range pairs {
		if len(pair) != 2 {
			return nil, errors.New("invalid native sessionStorage entry")
		}
		entry, err := sessionStorageEntry(pair[0], pair[1])
		if err != nil {
			return nil, err
		}
		entries = append(entries, entry)
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].nameKey() < entries[j].nameKey() })
	return entries, nil
}

// Removed origins keep their own native namespace through pre-script native
// events. A fresh helper target never substitutes for the source tab.
func (s *Session) SessionStorageState() (SessionStorageState, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	empty := SessionStorageState{Version: SessionStorageTransferVersion, Origins: []SessionStorageOrigin{}}
	if s.contextClosed() {
		return empty, ErrClosed
	}
	if s.sessionStorageVersion != SessionStorageTransferVersion || len(s.tabs) != 1 {
		return empty, errors.New("one negotiated tab is required to transfer sessionStorage")
	}
	var tab *Tab
	for current := range s.tabs {
		tab = current
	}
	m := tab.sessionStorage
	if m == nil {
		return empty, errors.New("sessionStorage observation is unavailable")
	}
	docs, err := tab.returnStateDocuments()
	if err != nil {
		return empty, err
	}
	ctx, stop := s.contextTimeout()
	defer stop()
	seen := map[*chromedp.Target]bool{}
	for _, doc := range docs {
		client := doc.target.client
		if client == nil || !tab.frameCurrent(doc) {
			return empty, errors.New("sessionStorage frame changed during inspection")
		}
		if !seen[client] {
			m.mu.Lock()
			bound := m.clients[client.SessionID] == client
			m.mu.Unlock()
			if !bound {
				return empty, errors.New("sessionStorage frame has no native observer")
			}
			// Earlier raw events have been synchronously retained before this response.
			// There is no unbounded asynchronous subscription queue to drain.
			if _, err := cdp.Call(ctx, client, page.GetFrameTree, cdp.Empty{}); err != nil {
				return empty, err
			}
			seen[client] = true
		}
	}
	if _, err := cdp.Call(ctx, chromedp.FromContext(s.root).Browser, target.GetTargets, target.GetTargetsParams{}); err != nil {
		return empty, err
	}
	m.mu.Lock()
	revision, mirrorErr := m.revision, m.err
	m.mu.Unlock()
	if mirrorErr != nil {
		return empty, mirrorErr
	}
	current := map[string][]StorageEntry{}
	for _, doc := range docs {
		key, err := cdp.Call(ctx, doc.target.client, storage.GetStorageKey, storage.GetStorageKeyParams{FrameID: doc.id})
		if err != nil {
			return empty, err
		}
		if _, err := storageScopeFromKey(string(key.StorageKey)); err != nil {
			return empty, errors.New("sessionStorage frame has an unsupported native scope")
		}
		entries, err := readNativeSessionStorage(ctx, doc.target.client, string(key.StorageKey))
		if err != nil {
			return empty, fmt.Errorf("sessionStorage could not be inspected; current session is preserved: %w", err)
		}
		if !tab.frameCurrent(doc) {
			return empty, errors.New("sessionStorage frame changed during inspection")
		}
		if previous, exists := current[string(key.StorageKey)]; exists && !sameStorageEntries(previous, entries) {
			return empty, errors.New("sessionStorage changed during inspection")
		}
		current[string(key.StorageKey)] = entries
	}
	now, err := tab.returnStateDocuments()
	if err != nil || len(now) != len(docs) {
		return empty, errors.New("sessionStorage frames changed during inspection")
	}
	for i := range docs {
		if now[i].id != docs[i].id || now[i].unique != docs[i].unique || now[i].target != docs[i].target {
			return empty, errors.New("sessionStorage frames changed during inspection")
		}
	}
	m.mu.Lock()
	if m.closed || m.err != nil {
		err := errors.Join(ErrClosed, m.err)
		m.mu.Unlock()
		return empty, err
	}
	if m.revision != revision {
		m.mu.Unlock()
		return empty, errors.New("sessionStorage changed during inspection; retry")
	}
	for key, entries := range current {
		retained := []StorageEntry{}
		if scope := m.scopes[key]; scope != nil {
			retained = sortedSessionStorageEntries(scope.entries)
		}
		if !sameStorageEntries(retained, entries) {
			m.err = errors.New("sessionStorage observation is incomplete; current session is preserved")
			err := m.err
			m.mu.Unlock()
			return empty, err
		}
	}
	if err := m.synchronizedLocked(); err != nil {
		m.mu.Unlock()
		return empty, err
	}
	out := m.snapshotLocked()
	m.mu.Unlock()
	return out, ValidateSessionStorageState(out, s.public)
}
