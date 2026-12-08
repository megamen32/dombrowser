package engine

import (
	"encoding/json"
	"errors"

	"github.com/chromedp/cdproto"
	"github.com/chromedp/cdproto/target"
)

// Chromedp v0.24 initializes each attached page with a flat, non-pausing
// autoattach command. On Chrome152 that refresh detaches another session's
// provisional OOPIFs without releasing their startup throttle. A noopener's
// original control is therefore its sole child-policy owner. This adapter
// disables ONLY the first exact SDK default on that page's managed session,
// before Chrome sees it. Chrome executes the real disable and supplies its ACK;
// normal pages, iframe sessions and explicit autoattach policies are untouched.
type managedTargetOwner struct {
	control  *bootstrapControl
	target   target.ID
	pending  int64
	session  target.SessionID
	consumed bool
}

func (c *bootstrapControl) claimManagedTarget(id target.ID) error {
	w := c.wire
	w.mu.Lock()
	defer w.mu.Unlock()
	select {
	case <-w.done:
		return ErrClosed
	default:
	}
	if id == "" || w.controls[c.session] != c || w.owners[id] != nil || len(w.owners) >= 512 {
		return errors.New("managed bootstrap target ownership unavailable")
	}
	w.owners[id] = &managedTargetOwner{control: c, target: id}
	return nil
}

// guardManagedAutoAttach is called under the transport's serialized write gate.
func (w *bootstrapTransport) guardManagedAutoAttach(m *cdproto.Message) *cdproto.Message {
	if m.ID <= 0 {
		return m
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if m.SessionID == "" && string(m.Method) == target.AttachToTarget.Method {
		var p target.AttachToTargetParams
		if json.Unmarshal(m.Params, &p) == nil && p.Flatten != nil && *p.Flatten {
			if owner := w.owners[p.TargetID]; owner != nil && owner.pending == 0 && owner.session == "" && !owner.consumed {
				owner.pending = m.ID
				w.attachReplies[m.ID] = owner
			}
		}
		return m
	}
	owner := w.managed[m.SessionID]
	if owner == nil || owner.consumed || string(m.Method) != target.SetAutoAttach.Method {
		return m
	}
	var p map[string]json.RawMessage
	if json.Unmarshal(m.Params, &p) != nil {
		return m
	}
	// An explicitly supplied filter, even [], denotes an explicit policy.
	for key := range p {
		if key != "autoAttach" && key != "waitForDebuggerOnStart" && key != "flatten" {
			return m
		}
	}
	var attach, flat bool
	if json.Unmarshal(p["autoAttach"], &attach) != nil || !attach ||
		json.Unmarshal(p["flatten"], &flat) != nil || !flat {
		return m
	}
	if raw, ok := p["waitForDebuggerOnStart"]; ok && string(raw) != "false" {
		return m
	}
	copy := *m
	copy.Params = []byte(`{"autoAttach":false,"waitForDebuggerOnStart":false,"flatten":true}`)
	owner.consumed = true
	return &copy
}

func (w *bootstrapTransport) mapManagedAttachReply(m *cdproto.Message) {
	if m.ID <= 0 || m.SessionID != "" {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	owner := w.attachReplies[m.ID]
	if owner == nil {
		return
	}
	delete(w.attachReplies, m.ID)
	owner.pending = 0
	if w.owners[owner.target] != owner || w.controls[owner.control.session] != owner.control || m.Error != nil {
		return
	}
	var result target.AttachToTargetResult
	if json.Unmarshal(m.Result, &result) != nil || result.SessionID == "" {
		return
	}
	owner.session = result.SessionID
	w.managed[result.SessionID] = owner
}

func (w *bootstrapTransport) dropManagedAttach(id int64) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if owner := w.attachReplies[id]; owner != nil {
		delete(w.attachReplies, id)
		owner.pending = 0
	}
}
func (w *bootstrapTransport) releaseManagedControlLocked(c *bootstrapControl) {
	for id, owner := range w.owners {
		if owner.control != c {
			continue
		}
		delete(w.owners, id)
		if w.attachReplies[owner.pending] == owner {
			delete(w.attachReplies, owner.pending)
		}
		if w.managed[owner.session] == owner {
			delete(w.managed, owner.session)
		}
	}
}
func (w *bootstrapTransport) clearManagedOwnership() {
	w.mu.Lock()
	defer w.mu.Unlock()
	clear(w.owners)
	clear(w.attachReplies)
	clear(w.managed)
}
