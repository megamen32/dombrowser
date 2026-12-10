package engine

import (
	"context"
	"errors"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/fetch"
	"github.com/chromedp/cdproto/network"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

// storageStartupLease shares the one browser-generation autoattach owner with
// page admission. Its lock is independent of Session.mu: a freeze handler can
// synchronously wait for a popup whose startup is held by this lease.
type storageStartupLease struct {
	guard   *pageGuard
	session *Session
	ctx     context.Context
	cancel  context.CancelFunc
	invalid error
	sealed  bool
	// Fetch outlives target bookkeeping. Only rollback may continue these
	// exact IDs; a sealed lease keeps them until confirmed context disposal.
	requests map[fetch.RequestID]bool // protected by pageGuard.mu
}
type storageStartup struct {
	event    *target.EventAttachedToTarget
	held     *storageStartupLease
	sessions map[target.SessionID]*storageStartupSession
}

// One logical target owns every native pause session. Browser and initiating
// frame admission must never overwrite each other or release a held throttle.
type storageStartupSession struct {
	event   *target.EventAttachedToTarget
	parent  *frameTarget // nil for the browser-level flat session
	resumed bool         // protected by pageGuard.mu
}

var errStorageStartup = errors.New("browser execution changed during storage transfer; retry after independent workers and new pages stop")

func (g *pageGuard) armStorage(s *Session) (*storageStartupLease, error) {
	if g == nil {
		return nil, ErrClosed
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	owner := g.owners[s.id]
	if g.root.Err() != nil || owner == nil || owner.session != s {
		return nil, ErrClosed
	}
	if g.storageLeases[s.id] != nil {
		return nil, errors.New("storage transfer is already paused")
	}
	if owner.pending != 0 {
		return nil, errStorageStartup
	}
	for _, start := range g.startups {
		if start.event.TargetInfo.BrowserContextID == s.id {
			return nil, errStorageStartup
		}
	}
	ctx, cancel := context.WithCancel(g.root)
	lease := &storageStartupLease{guard: g, session: s, ctx: ctx, cancel: cancel}
	g.storageLeases[s.id] = lease
	return lease, nil
}
func (q *storageStartupLease) checkLocked() error {
	if q.guard.root.Err() != nil {
		return ErrClosed
	}
	if q.guard.storageLeases[q.session.id] != q {
		return ErrClosed
	}
	return q.invalid
}
func (q *storageStartupLease) check() error {
	q.guard.mu.Lock()
	defer q.guard.mu.Unlock()
	return q.checkLocked()
}
func (q *storageStartupLease) seal() error {
	q.guard.mu.Lock()
	defer q.guard.mu.Unlock()
	if err := q.checkLocked(); err != nil {
		return err
	}
	q.sealed = true
	return nil
}

// observeStartup runs synchronously in the browser listener, before any resume
// goroutine. Arming cannot race an already scheduled normal worker/page resume.
func (g *pageGuard) observeStartup(event *target.EventAttachedToTarget) {
	info := event.TargetInfo
	if info.Type != "page" {
		g.observeWorkerStartup(event, nil)
		return
	}
	if g.claimExplicit(info) {
		// Native storage helpers and explicit NewTab targets start empty and install
		// their trusted interception before navigation; they are not app startup.
		go func() { _ = g.detach(event) }()
		return
	}
	start := &storageStartup{event: event}
	g.mu.Lock()
	g.startups[info.TargetID] = start
	if lease := g.storageLeases[info.BrowserContextID]; lease != nil {
		start.held = lease
		lease.invalid = errStorageStartup
		lease.cancel()
	}
	held := start.held != nil
	g.mu.Unlock()
	if !held {
		go g.resumeStartup(start)
	}
}

// A service worker's initial script fetch is throttled by its initiating frame's
// Target handler, not by browser-wide autoattach. Preserve that original nested
// session as well as the browser session; either may arrive first.
func (g *pageGuard) observeFrameStartup(s *Session, parent *frameTarget, event *target.EventAttachedToTarget) bool {
	if event.TargetInfo == nil || !event.WaitingForDebugger ||
		(event.TargetInfo.Type != "service_worker" && event.TargetInfo.Type != "shared_worker") {
		return false
	}
	info := *event.TargetInfo
	if info.BrowserContextID != "" && info.BrowserContextID != s.id {
		return true
	}
	info.BrowserContextID = s.id
	copy := *event
	copy.TargetInfo = &info
	g.observeWorkerStartup(&copy, parent)
	return true
}

func (g *pageGuard) observeWorkerStartup(event *target.EventAttachedToTarget, parent *frameTarget) {
	info := event.TargetInfo
	g.mu.Lock()
	start := g.startups[info.TargetID]
	if start == nil {
		start = &storageStartup{event: event, sessions: map[target.SessionID]*storageStartupSession{}}
		g.startups[info.TargetID] = start
	}
	if start.sessions[event.SessionID] != nil {
		g.mu.Unlock()
		return
	}
	start.sessions[event.SessionID] = &storageStartupSession{event: event, parent: parent}
	if lease := g.storageLeases[info.BrowserContextID]; lease != nil {
		start.held = lease
		lease.invalid = errStorageStartup
		lease.cancel()
	}
	held := start.held != nil
	g.mu.Unlock()
	if !held {
		go g.resumeStartup(start)
	}
}

func (g *pageGuard) resumeStartup(start *storageStartup) {
	info := start.event.TargetInfo
	if info.Type == "page" {
		defer g.forgetStartup(info.TargetID, start)
		g.guardPage(start.event)
		return
	}
	g.mu.Lock()
	if g.startups[info.TargetID] != start || start.held != nil {
		g.mu.Unlock()
		return
	}
	var sessions []*storageStartupSession
	for _, session := range start.sessions {
		if !session.resumed {
			session.resumed = true
			sessions = append(sessions, session)
		}
	}
	g.mu.Unlock()
	// Resuming one worker session can wait for the renderer that another
	// session's script-fetch throttle has not released yet. Release each
	// original waiter independently, only after the logical lease is released.
	for _, session := range sessions {
		go g.resumeWorkerStartup(session)
	}
	// Keep live/resuming workers accounted until TargetDestroyed, so a lease
	// cannot arm after a resume was sent but before its acknowledgement.
}

func (g *pageGuard) resumeWorkerStartup(session *storageStartupSession) {
	ctx, stop := context.WithTimeout(g.root, timeout)
	defer stop()
	var err error
	if session.parent == nil {
		err = g.bootstrap.call(ctx, session.event.SessionID, "Runtime.runIfWaitingForDebugger", cdp.Empty{}, nil)
		if err == nil {
			_ = g.detach(session.event)
		}
	} else {
		parent := session.parent
		select {
		case <-ctx.Done():
			err = ctx.Err()
		case <-parent.ctx.Done():
			err = parent.ctx.Err()
		case <-parent.ready:
			var client cdp.Session
			if parent.bootstrap != nil {
				client = parent.bootstrap
			} else if parent.client != nil {
				client = parent.client
			}
			if client == nil {
				err = ErrClosed
			} else {
				err = resumeAttachedSession(ctx, client, session.event.SessionID)
				if err == nil {
					_, _ = cdp.Call(ctx, client, target.DetachFromTarget, target.DetachFromTargetParams{SessionID: session.event.SessionID})
				}
			}
		}
	}
	if err != nil {
		// A lost/failed resume must not strand a normal worker indefinitely.
		// Never create a managed worker attach: refreshing autoattach can drop
		// the initiating frame's pre-fetch throttle.
		g.reject(session.event)
	}
}

// Browser autoattach pauses worker execution, but its browser-side script fetch
// precedes the renderer waiter. A service-worker URLLoader uses its native target
// token as frameId. A shared-worker main script uses its creator's frameId and
// the native worker token as networkId. Bind only to an observed worker target,
// never to the creator frame, URL or origin: another context's request is free.
func (g *pageGuard) observeStartupRequest(event *fetch.EventRequestPaused) {
	g.mu.Lock()
	start := g.startups[target.ID(event.FrameID)]
	if (start == nil || start.event.TargetInfo.Type == "page") && event.ResourceType == network.ResourceTypeOther {
		if worker := g.startups[target.ID(event.NetworkID)]; worker != nil && worker.event.TargetInfo.Type == "shared_worker" {
			start = worker
		}
	}
	if start != nil && start.event.TargetInfo.Type != "page" {
		if lease := g.storageLeases[start.event.TargetInfo.BrowserContextID]; lease != nil {
			start.held = lease
			lease.invalid = errStorageStartup
			lease.cancel()
			if lease.requests == nil {
				lease.requests = map[fetch.RequestID]bool{}
			}
			lease.requests[event.RequestID] = true
			g.mu.Unlock()
			return
		}
	}
	g.mu.Unlock()
	go g.resumeStartupRequest(event.RequestID)
}

func (g *pageGuard) resumeStartupRequest(id fetch.RequestID) {
	ctx, stop := context.WithTimeout(g.root, timeout)
	defer stop()
	_, _ = cdp.Call(ctx, chromedp.FromContext(g.root).Browser, fetch.ContinueRequest, fetch.ContinueRequestParams{RequestID: id})
}

func (g *pageGuard) forgetStartup(id target.ID, expected *storageStartup) {
	g.mu.Lock()
	defer g.mu.Unlock()
	current := g.startups[id]
	if current != nil && (expected == nil || current == expected) {
		delete(g.startups, id)
	}
}
func (q *storageStartupLease) release() bool {
	if q == nil {
		return false
	}
	g := q.guard
	g.mu.Lock()
	if g.storageLeases[q.session.id] != q || q.sealed {
		g.mu.Unlock()
		return false
	}
	delete(g.storageLeases, q.session.id)
	var requests []fetch.RequestID
	for id := range q.requests {
		requests = append(requests, id)
	}
	q.requests = nil
	var held []*storageStartup
	for _, start := range g.startups {
		if start.held == q {
			start.held = nil
			held = append(held, start)
		}
	}
	q.cancel()
	g.mu.Unlock()
	// A TargetDestroyed event does not establish that its paused Fetch ended.
	// Rollback releases every retained request, even without a startup record.
	for _, id := range requests {
		go g.resumeStartupRequest(id)
	}
	// Release startup before resuming the parent lifecycle: window.open in a
	// freeze handler can otherwise prevent the lifecycle command from completing.
	for _, start := range held {
		go g.resumeStartup(start)
	}
	return true
}

// Local Session.Close is not a disposal acknowledgement. Keep startup paused
// across every timeout, and retire only once this exact context is absent (or
// its entire immutable browser generation has died).
func (g *pageGuard) storageDisposed(s *Session) {
	if g == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if q := g.storageLeases[s.id]; q != nil && q.session == s {
		delete(g.storageLeases, s.id)
		q.requests = nil
		q.cancel()
	}
	for id, start := range g.startups {
		if start.event.TargetInfo.BrowserContextID == s.id {
			delete(g.startups, id)
		}
	}
}
