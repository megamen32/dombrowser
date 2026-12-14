package engine

import (
	"context"
	"errors"
	"sync"
	"time"
)

const helperOwnerGrace = 32

func helperOwnerCapacity(sessions, tabs int) (int, error) {
	if sessions < 1 || tabs < 1 {
		return 0, errors.New("invalid helper owner capacity")
	}
	// The engine already accepts extreme positive limits. Preserve that
	// contract without wrapping the derived bound or allocating it up front.
	maxInt := int(^uint(0) >> 1)
	if sessions > (maxInt-helperOwnerGrace)/tabs {
		return maxInt, nil
	}
	return sessions*tabs + helperOwnerGrace, nil
}

// One manager belongs to one immutable Chromium generation. Admission reserves
// a slot before instrumentation, so failed cleanup cannot grow an unbounded
// list of abandoned JavaScript owners while another session keeps Chrome alive.
type helperCleanup struct {
	root             context.Context
	runner, rewriter *resourceRewriter
	mu               sync.Mutex
	owners           map[*helperOwner]struct{}
	limit            int
	wake             chan struct{}
}

type helperOwner struct {
	cleanup               *helperCleanup
	frameKey, resourceKey string
	workers               int
	closed                bool
}

func newHelperCleanup(root context.Context, runner, rewriter *resourceRewriter, limit int) *helperCleanup {
	c := &helperCleanup{
		root: root, runner: runner, rewriter: rewriter,
		owners: make(map[*helperOwner]struct{}), limit: limit,
		wake: make(chan struct{}, 1),
	}
	go c.run()
	return c
}

func (c *helperCleanup) reserve() (*helperOwner, error) {
	if c == nil {
		return nil, nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.root.Err() != nil {
		return nil, ErrClosed
	}
	if len(c.owners) >= c.limit {
		return nil, errors.New("browser helper capacity limit reached")
	}
	owner := &helperOwner{cleanup: c}
	c.owners[owner] = struct{}{}
	return owner, nil
}

func (o *helperOwner) bind(frameKey, resourceKey string) bool {
	if o == nil {
		return true
	}
	c := o.cleanup
	c.mu.Lock()
	defer c.mu.Unlock()
	if o.closed || c.root.Err() != nil {
		return false
	}
	o.frameKey, o.resourceKey = frameKey, resourceKey
	return true
}

// Count the existing producer workers before spawning them. The close worker
// waits for this count to reach zero, so a late rewrite or root reset cannot
// recreate state after a successful whole-tab release.
func (o *helperOwner) beginWorker() bool {
	if o == nil {
		return true
	}
	c := o.cleanup
	c.mu.Lock()
	defer c.mu.Unlock()
	if o.closed || c.root.Err() != nil {
		return false
	}
	o.workers++
	return true
}

func (o *helperOwner) endWorker() {
	if o == nil {
		return
	}
	c := o.cleanup
	c.mu.Lock()
	o.workers--
	ready := o.closed && o.workers == 0
	c.mu.Unlock()
	if ready {
		c.signal()
	}
}

func (o *helperOwner) close() {
	if o == nil {
		return
	}
	c := o.cleanup
	c.mu.Lock()
	o.closed = true
	ready := o.workers == 0
	c.mu.Unlock()
	if ready {
		c.signal()
	}
}

func (c *helperCleanup) signal() {
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

func (c *helperCleanup) release(owner *helperOwner) error {
	// Each sequential helper gets its own bounded attempt. An earlier
	// successful release must not exhaust the next helper's deadline.
	invoke := func(helper *resourceRewriter, name, key string) error {
		ctx, cancel := context.WithTimeout(c.root, 2*time.Second)
		defer cancel()
		_, err := helper.invoke(ctx, name, key)
		return err
	}
	if c.runner != nil && owner.frameKey != "" {
		if err := invoke(c.runner, "releaseFrameTab", owner.frameKey); err != nil {
			return err
		}
	}
	if c.rewriter != nil && owner.resourceKey != "" {
		indexRelease := "releaseRewriteIndex"
		if c.runner == nil {
			// Stateless rewrite-only bundles may omit optional index cleanup.
			// Stateful custom bundles must supply it to retire their own state.
			indexRelease = "(function(key){if(typeof releaseRewriteIndex==='function')releaseRewriteIndex(key);return 'ok'})"
		}
		if err := invoke(c.rewriter, indexRelease, owner.resourceKey); err != nil {
			return err
		}
		// Only the optional frame runner creates descendant rewrite keys.
		// Rewrite-only bundles retain their original root-index contract.
		if c.runner != nil {
			if err := invoke(c.rewriter, "releaseRewritePrefix", owner.resourceKey+":"); err != nil {
				return err
			}
		}
	}
	return nil
}

func (c *helperCleanup) run() {
	defer func() {
		c.mu.Lock()
		clear(c.owners)
		c.mu.Unlock()
	}()
	delay := 100 * time.Millisecond
	for {
		select {
		case <-c.root.Done():
			return
		case <-c.wake:
		}
		for {
			if c.root.Err() != nil {
				return
			}
			c.mu.Lock()
			var pending *helperOwner
			for owner := range c.owners {
				if owner.closed && owner.workers == 0 {
					pending = owner
					break
				}
			}
			c.mu.Unlock()
			if pending == nil {
				break
			}
			if err := c.release(pending); err != nil {
				timer := time.NewTimer(delay)
				select {
				case <-c.root.Done():
					timer.Stop()
					return
				case <-timer.C:
				}
				delay = min(delay*2, time.Second)
				continue
			}
			c.mu.Lock()
			delete(c.owners, pending)
			c.mu.Unlock()
			delay = 100 * time.Millisecond
		}
	}
}

// A public capability remains the resource namespace. Registered/non-public
// tabs need an equally unique internal namespace rather than the shared empty
// key; it is never exposed as a resource capability.
func (t *Tab) helperResourceKey() string {
	if t.resourceToken != "" {
		return t.resourceToken
	}
	if t.frames != nil && t.frames.main != nil && t.frames.main.id != "" {
		return "tab:" + string(t.frames.main.id)
	}
	return ""
}
