package engine

import (
	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/cdproto/target"
)

// Runtime events are ordered within one CDP session, not across the old
// ancestor and the new OOPIF session. Retain each session's live candidate so
// a late ancestor event cannot replace the dedicated frame owner, while a
// surviving ancestor can take over when the OOPIF context actually retires.
type frameExecution struct {
	frame    cdp.FrameID
	unique   string
	token    string
	sequence uint64
}

// The main target ID is initialized while its Runtime listener is already live.
// mainID is protected by h.mu; child target IDs are immutable before startup.
func (h *frameRegistry) frameTargetIDLocked(ref *frameTarget) target.ID {
	if ref == h.main {
		return target.ID(h.mainID)
	}
	return ref.id
}

func (h *frameRegistry) frameTargetCurrentLocked(ref *frameTarget) bool {
	if ref == nil || ref.retired || (ref.ctx != nil && ref.ctx.Err() != nil) {
		return false
	}
	// A replacement with the same target ID is a different managed lifetime.
	id := h.frameTargetIDLocked(ref)
	return id == "" || h.targets[id] == nil || h.targets[id] == ref
}

func (h *frameRegistry) frameContextDistanceLocked(ref *frameTarget, id cdp.FrameID) int {
	owner := cdp.FrameID(h.frameTargetIDLocked(ref))
	for distance := 0; distance <= maxSemanticFrames; distance++ {
		if owner != "" && id == owner {
			return distance
		}
		d := h.docs[id]
		if d == nil || d.parent == "" {
			break
		}
		id = d.parent
	}
	// FrameAttached/tree seeding may follow the Runtime event. Such a
	// candidate remains available, but a known nearer owner takes precedence.
	return maxSemanticFrames + 1
}

// selectFrameContextLocked returns whether a previously recorded candidate
// was promoted and needs its snapshot replayed. The caller holds h.mu.
func (h *frameRegistry) selectFrameContextLocked(id cdp.FrameID) bool {
	d := h.docs[id]
	if d == nil {
		return false
	}
	var best *frameExecution
	var owner *frameTarget
	var execution runtime.ExecutionContextID
	distance := maxSemanticFrames + 2
	for ref, contexts := range h.contexts {
		if !h.frameTargetCurrentLocked(ref) {
			continue
		}
		rank := h.frameContextDistanceLocked(ref, id)
		for cid, candidate := range contexts {
			if candidate.frame != id {
				continue
			}
			if best == nil || rank < distance || (rank == distance && candidate.sequence > best.sequence) {
				best, owner, execution, distance = candidate, ref, cid, rank
			}
		}
	}
	if best == nil {
		if d.execution != 0 || d.unique != "" {
			h.removeMirrorLocked(id)
		}
		d.execution, d.unique, d.token, d.target = 0, "", "", nil
		if h.removing[id] {
			h.removeDocumentLocked(id)
		}
		return false
	}
	if d.target == owner && d.execution == execution && d.unique == best.unique {
		return false
	}
	h.removeMirrorLocked(id)
	d.target, d.execution, d.unique, d.token = owner, execution, best.unique, best.token
	return best.token != ""
}

// An ancestor link can change the best owner of any descendant. Documents
// are bounded by maxSemanticFrames, so rerank that small registry together.
func (h *frameRegistry) selectFrameContextsLocked() bool {
	refresh := false
	for id := range h.docs {
		refresh = h.selectFrameContextLocked(id) || refresh
	}
	return refresh
}

func (h *frameRegistry) setFrameContextLocked(ref *frameTarget, id cdp.FrameID, execution runtime.ExecutionContextID, unique string) bool {
	if !h.frameTargetCurrentLocked(ref) {
		return false
	}
	if h.contexts[ref] == nil {
		h.contexts[ref] = map[runtime.ExecutionContextID]*frameExecution{}
	}
	contexts := h.contexts[ref]
	var displaced cdp.FrameID
	token := ""
	if old := contexts[execution]; old != nil {
		displaced = old.frame
		if old.frame == id && old.unique == unique {
			token = old.token
		}
	}
	// One default context per frame per CDP session. A newer event from that
	// same session supersedes its older candidate; destruction still matches
	// the unique ID so an old notification cannot remove the replacement.
	for cid, candidate := range contexts {
		if candidate.frame == id {
			if candidate.unique == unique {
				token = candidate.token
			}
			delete(contexts, cid)
		}
	}
	h.nextContext++
	contexts[execution] = &frameExecution{frame: id, unique: unique, token: token, sequence: h.nextContext}
	refresh := false
	if displaced != "" && displaced != id {
		refresh = h.selectFrameContextLocked(displaced)
	}
	return h.selectFrameContextLocked(id) || refresh
}

func (h *frameRegistry) destroyFrameContextLocked(ref *frameTarget, unique string) bool {
	if unique == "" {
		return false
	}
	affected := map[cdp.FrameID]bool{}
	for cid, candidate := range h.contexts[ref] {
		if candidate.unique == unique {
			affected[candidate.frame] = true
			delete(h.contexts[ref], cid)
		}
	}
	if len(h.contexts[ref]) == 0 {
		delete(h.contexts, ref)
	}
	refresh := false
	for id := range affected {
		refresh = h.selectFrameContextLocked(id) || refresh
	}
	return refresh
}

func (h *frameRegistry) clearFrameContextsLocked(ref *frameTarget) bool {
	affected := map[cdp.FrameID]bool{}
	for _, candidate := range h.contexts[ref] {
		affected[candidate.frame] = true
	}
	delete(h.contexts, ref)
	for id, d := range h.docs {
		if d.target == ref {
			affected[id] = true
		}
	}
	refresh := false
	for id := range affected {
		refresh = h.selectFrameContextLocked(id) || refresh
	}
	return refresh
}

func (h *frameRegistry) retireFrameTargetLocked(ref *frameTarget) bool {
	ref.retired = true
	id := h.frameTargetIDLocked(ref)
	if h.targets[id] == ref {
		delete(h.targets, id)
	}
	return h.clearFrameContextsLocked(ref)
}

func (h *frameRegistry) removeFrameContextsLocked(id cdp.FrameID) {
	for ref, contexts := range h.contexts {
		for cid, candidate := range contexts {
			if candidate.frame == id {
				delete(contexts, cid)
			}
		}
		if len(contexts) == 0 {
			delete(h.contexts, ref)
		}
	}
	delete(h.removing, id)
}

func (h *frameRegistry) hasDedicatedFrameOwnerLocked(d *frameDocument, caller *frameTarget) bool {
	return d != nil && d.execution != 0 && d.target != caller &&
		d.target != nil && h.frameTargetIDLocked(d.target) == target.ID(d.id) && h.frameTargetCurrentLocked(d.target)
}
