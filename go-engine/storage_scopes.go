package engine

import (
	"context"
	"errors"
	"sort"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/storage"
)

const maxStorageProbes = maxStorageOrigins * 2

// stateMu protects this registry. One short-lived pump per session captures
// native keys outside the CDP listener and outside the session operation lock.
// Retained scopes outlive their frames; unresolved observations fail export.
type storageScopeRegistry struct {
	scopes    map[string]StorageOrigin
	pending   map[string]*storageScopeProbe
	confirmed map[string]bool
	recent    []string
	queue     []*storageScopeProbe
	idle      chan struct{}
	running   bool
}

type storageScopeProbe struct {
	key, origin string
	frame       cdp.FrameID
	loader      cdp.LoaderID
	refs        []*frameTarget
	queued      bool
	retry       bool
}

func storageScopeIdentity(scope StorageOrigin) string {
	if scope.Partition == nil {
		return scope.Origin + "\x00"
	}
	bit := "0"
	if scope.Partition.HasCrossSiteAncestor {
		bit = "1"
	}
	return scope.Origin + "\x00" + scope.Partition.TopLevelSite + "\x00" + bit
}

func (s *Session) rememberStorageScopeLocked(scope StorageOrigin) {
	r := &s.storageScopes
	if r.scopes == nil {
		r.scopes = map[string]StorageOrigin{}
	}
	key := storageScopeIdentity(scope)
	if _, ok := r.scopes[key]; ok {
		return
	}
	if len(r.scopes) >= maxStorageOrigins {
		s.storageOverflow = true
		return
	}
	copy := StorageOrigin{Origin: scope.Origin, nativeKey: scope.nativeKey}
	if scope.Partition != nil {
		partition := *scope.Partition
		copy.Partition = &partition
	}
	r.scopes[key] = copy
}

func (s *Session) rememberStorageScope(scope StorageOrigin) {
	s.stateMu.Lock()
	defer s.stateMu.Unlock()
	s.rememberStorageScopeLocked(scope)
}

func (t *Tab) observeStorageFrame(ref *frameTarget, frame *cdp.Frame) {
	if frame == nil || ref == nil || t.ctx == nil || t.ctx.Err() != nil || frame.UnreachableURL != "" {
		return
	}
	// A late tree/event from a retired owner cannot create a new obligation.
	t.frames.mu.Lock()
	defer t.frames.mu.Unlock()
	if !t.frames.frameTargetCurrentLocked(ref) {
		return
	}
	origin := originOf(frame.SecurityOrigin)
	if origin == "" {
		origin = originOf(frame.URL)
	}
	if origin == "" {
		return
	}
	s := t.session
	s.stateMu.Lock()
	defer s.stateMu.Unlock()
	r := &s.storageScopes
	key := string(frame.ID) + "\x00" + string(frame.LoaderID)
	if r.confirmed[key] {
		return
	}
	if r.pending == nil {
		r.pending = map[string]*storageScopeProbe{}
		r.confirmed = map[string]bool{}
	}
	p := r.pending[key]
	if p == nil {
		if len(r.pending) >= maxStorageProbes {
			s.storageOverflow = true
			return
		}
		p = &storageScopeProbe{key: key, origin: origin, frame: frame.ID, loader: frame.LoaderID}
		r.pending[key] = p
	}
	for _, known := range p.refs {
		if known == ref {
			s.queueStorageProbeLocked(p)
			return
		}
	}
	if len(p.refs) >= maxSemanticFrames+1 {
		s.storageOverflow = true
		return
	}
	p.refs = append(p.refs, ref)
	s.queueStorageProbeLocked(p)
}

// A frame's provisional tree can precede its committed storage identity.
// Retry when its default execution context becomes available, without
// treating a later same-origin document as confirmation of an older loader.
func (t *Tab) storageFrameReady(ref *frameTarget, frame cdp.FrameID) {
	if ref == nil || t.frames == nil {
		return
	}
	t.frames.mu.Lock()
	defer t.frames.mu.Unlock()
	if !t.frames.frameTargetCurrentLocked(ref) {
		return
	}
	s := t.session
	s.stateMu.Lock()
	defer s.stateMu.Unlock()
	for _, p := range s.storageScopes.pending {
		if p.frame != frame {
			continue
		}
		known := false
		for _, previous := range p.refs {
			known = known || previous == ref
		}
		if !known {
			if len(p.refs) >= maxSemanticFrames+1 {
				s.storageOverflow = true
				continue
			}
			p.refs = append(p.refs, ref)
		}
		s.queueStorageProbeLocked(p)
	}
}

func (s *Session) queueStorageProbeLocked(p *storageScopeProbe) {
	r := &s.storageScopes
	if p.queued {
		p.retry = true
		return
	}
	p.queued = true
	r.queue = append(r.queue, p)
	if !r.running {
		r.running = true
		r.idle = make(chan struct{})
		go s.captureStorageScopes()
	}
}

func (s *Session) captureStorageScopes() {
	for {
		s.stateMu.Lock()
		r := &s.storageScopes
		if len(r.queue) == 0 {
			r.running = false
			close(r.idle)
			s.stateMu.Unlock()
			return
		}
		p := r.queue[0]
		p.retry = false
		r.queue[0] = nil
		r.queue = r.queue[1:]
		s.stateMu.Unlock()
		for i := 0; ; i++ {
			s.stateMu.Lock()
			if i >= len(p.refs) {
				p.queued = false
				if p.retry && r.pending[p.key] == p {
					p.retry = false
					s.queueStorageProbeLocked(p)
				}
				s.stateMu.Unlock()
				break
			}
			ref := p.refs[i]
			s.stateMu.Unlock()
			scope, err := readStorageScope(ref, p)
			if err != nil {
				continue
			}
			s.stateMu.Lock()
			s.rememberStorageScopeLocked(scope)
			delete(r.pending, p.key)
			r.confirmed[p.key] = true
			r.recent = append(r.recent, p.key)
			if len(r.recent) > maxStorageProbes*2 {
				delete(r.confirmed, r.recent[0])
				r.recent = r.recent[1:]
			}
			p.queued = false
			p.retry = false
			s.stateMu.Unlock()
			break
		}
	}
}

func readStorageScope(ref *frameTarget, probe *storageScopeProbe) (StorageOrigin, error) {
	var zero StorageOrigin
	if ref.ctx == nil {
		return zero, errors.New("storage frame is unavailable")
	}
	ctx, cancel := context.WithTimeout(ref.ctx, 2*time.Second)
	defer cancel()
	select {
	case <-ctx.Done():
		return zero, ctx.Err()
	case <-ref.ready:
	}
	if ref.client == nil {
		return zero, errors.New("storage frame is unavailable")
	}
	key, err := cdp.Call(ctx, ref.client, storage.GetStorageKey, storage.GetStorageKeyParams{FrameID: probe.frame})
	if err != nil {
		return zero, err
	}
	scope, err := storageScopeFromKey(string(key.StorageKey))
	if err != nil || scope.Origin != probe.origin {
		return zero, errors.New("storage frame identity changed")
	}
	// The native key is unversioned. Verify the same document is still live
	// after the lookup, so a late reply cannot erase a historical partition.
	tree, err := cdp.Call(ctx, ref.client, page.GetFrameTree, cdp.Empty{})
	if err != nil {
		return zero, err
	}
	var matches func(*page.FrameTree) bool
	matches = func(tree *page.FrameTree) bool {
		if tree == nil || tree.Frame == nil {
			return false
		}
		if tree.Frame.ID == probe.frame {
			return tree.Frame.LoaderID == probe.loader
		}
		for _, child := range tree.ChildFrames {
			if matches(child) {
				return true
			}
		}
		return false
	}
	if !matches(tree.FrameTree) {
		return zero, errors.New("storage frame identity changed")
	}
	scope.nativeKey = string(key.StorageKey)
	return scope, nil
}

func (t *Tab) observeStorageTree(ref *frameTarget, tree *page.FrameTree) {
	if tree == nil || tree.Frame == nil {
		return
	}
	t.observeStorageFrame(ref, tree.Frame)
	for _, child := range tree.ChildFrames {
		t.observeStorageTree(ref, child)
	}
}

// The caller holds s.mu. A failed or still-pending key lookup is an explicit
// transfer refusal, never an instruction to treat the origin as first-party.
func (s *Session) observedStorageScopes() ([]StorageOrigin, error) {
	ctx, cancel := s.contextTimeout()
	defer cancel()
	s.stateMu.Lock()
	r := &s.storageScopes
	for _, p := range r.pending {
		s.queueStorageProbeLocked(p)
	}
	for r.running {
		idle := r.idle
		s.stateMu.Unlock()
		select {
		case <-ctx.Done():
			return nil, errors.New("storage scope capture is still pending; retry")
		case <-idle:
		}
		s.stateMu.Lock()
	}
	defer s.stateMu.Unlock()
	if s.storageOverflow {
		return nil, errors.New("too many storage scopes to transfer")
	}
	if len(r.pending) != 0 {
		return nil, errors.New("a native storage scope could not be preserved")
	}
	out := make([]StorageOrigin, 0, len(r.scopes))
	for _, scope := range r.scopes {
		out = append(out, scope)
	}
	sort.Slice(out, func(i, j int) bool { return storageScopeIdentity(out[i]) < storageScopeIdentity(out[j]) })
	return out, nil
}
