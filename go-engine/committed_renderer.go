package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/chromedp/cdproto"
	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

const committedInventoryLimit = 16384

type committedProducer struct {
	Frame                    string
	Trusted, Closed, Removed bool
}

// Runs on the native transport before a subsequent command reply is delivered.
// Lifecycle owns the exact renderer session route; its map is consulted before
// lifecycle retirement removes that route. Producer history is retained here.
func (w *bootstrapTransport) observeCommittedRenderer(message *cdproto.Message) {
	method := string(message.Method)
	if method != "Page.frameDetached" && method != "Network.requestWillBeSent" && method != "Runtime.executionContextCreated" && method != "Runtime.executionContextDestroyed" && method != "Runtime.executionContextsCleared" && method != "Target.detachedFromTarget" && method != "Inspector.targetCrashed" && method != "Target.targetCrashed" {
		return
	}
	sid := message.SessionID
	if method == "Target.detachedFromTarget" {
		var e struct {
			SessionID target.SessionID `json:"sessionId"`
		}
		if json.Unmarshal(message.Params, &e) != nil {
			return
		}
		sid = e.SessionID
	}
	w.mu.Lock()
	observer := w.lifecycle[sid]
	var networks []*committedNetwork
	if method == "Target.targetCrashed" {
		seen := map[*committedNetwork]bool{}
		for n := range w.committedNetworks {
			if !seen[n] {
				seen[n] = true
				networks = append(networks, n)
			}
		}
	}
	w.mu.Unlock()
	if method == "Target.targetCrashed" {
		for _, n := range networks {
			n.observeRenderer(sid, method, message.Params)
		}
		return
	}
	if observer != nil && observer.tab.session.committedNetwork != nil {
		observer.tab.session.committedNetwork.observeRenderer(sid, method, message.Params)
	}
}
func (n *committedNetwork) observeRenderer(sid target.SessionID, method string, raw []byte) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.closed {
		return
	}
	switch method {
	case "Page.frameDetached":
		var e struct {
			Frame  string `json:"frameId"`
			Reason string `json:"reason"`
		}
		if json.Unmarshal(raw, &e) == nil && e.Reason == "remove" && e.Frame != "" {
			for _, p := range n.producers {
				if p.Frame == e.Frame {
					p.Removed = true
				}
			}
		}
	case "Network.requestWillBeSent":
		var e struct {
			ID        string                           `json:"requestId"`
			Frame     string                           `json:"frameId"`
			Request   struct{ URL, Method string }     `json:"request"`
			Initiator struct{ Type, RequestID string } `json:"initiator"`
		}
		invalid := json.Unmarshal(raw, &e) != nil || e.ID == "" || e.Request.URL == "" || e.Request.Method == ""
		// Chrome creates a separate frameless OPTIONS request for its renderer parent.
		if !invalid && e.Frame == "" && e.Request.Method == "OPTIONS" && e.Initiator.Type == "preflight" && e.Initiator.RequestID != "" {
			return
		}
		if invalid || e.Frame == "" {
			n.err = errors.Join(n.err, errors.New("renderer request inventory is incomplete"))
			return
		}
		key := committedAdmission{e.ID, e.Frame, e.Request.URL, e.Request.Method}
		if previous, seen := n.rendererRoots[e.ID]; seen {
			if previous.Frame != key.Frame {
				n.err = errors.Join(n.err, errors.New("native renderer request chain changed frame"))
			}
			return
		}
		if len(n.rendererRoots) >= committedInventoryLimit {
			n.err = errors.Join(n.err, errors.New("renderer request inventory capacity reached"))
			return
		}
		n.rendererRoots[e.ID] = key

	case "Runtime.executionContextCreated":
		var e struct {
			Context struct {
				Unique string `json:"uniqueId"`
				Aux    struct {
					Frame   string `json:"frameId"`
					Default bool   `json:"isDefault"`
				} `json:"auxData"`
			} `json:"context"`
		}
		if json.Unmarshal(raw, &e) != nil {
			n.err = errors.Join(n.err, errors.New("renderer context inventory is malformed"))
			return
		}
		if !e.Context.Aux.Default {
			return
		}
		unique, frame := e.Context.Unique, e.Context.Aux.Frame
		if unique == "" || frame == "" {
			n.err = errors.Join(n.err, errors.New("renderer default identity is unavailable"))
			return
		}
		if len(n.producers) >= committedInventoryLimit && n.producers[unique] == nil {
			n.err = errors.Join(n.err, errors.New("renderer producer history capacity reached"))
			return
		}
		if p := n.producers[unique]; p == nil {
			n.producers[unique] = &committedProducer{Frame: frame}
		} else if p.Frame != frame || p.Closed {
			n.err = errors.Join(n.err, errors.New("renderer producer identity was reused"))
			return
		}
		if n.current[sid] == nil {
			n.current[sid] = map[string]string{}
		}
		for old, f := range n.current[sid] {
			if f == frame && old != unique {
				delete(n.current[sid], old)
			}
		}
		n.current[sid][unique] = frame
		n.frames[cdp.FrameID(frame)] = true
	case "Runtime.executionContextDestroyed":
		var e struct {
			Unique string `json:"executionContextUniqueId"`
		}
		if json.Unmarshal(raw, &e) != nil {
			return
		}
		if e.Unique == "" {
			return
		}
		if p := n.producers[e.Unique]; p != nil {
			p.Closed = true
		}
		delete(n.current[sid], e.Unique)
	case "Runtime.executionContextsCleared", "Target.detachedFromTarget":
		// Neither disappearance nor a new renderer's cleared event proves that the
		// previous agent delivered its terminal admissions. Keep that history open.
		delete(n.current, sid)
	case "Inspector.targetCrashed":
		n.err = errors.Join(n.err, errors.New("source renderer crashed before a durable final snapshot"))
	case "Target.targetCrashed":
		var e struct {
			TargetID string `json:"targetId"`
		}
		if json.Unmarshal(raw, &e) == nil && n.frames[cdp.FrameID(e.TargetID)] {
			n.err = errors.Join(n.err, errors.New("source native target crashed"))
		}
	}
}
func (t *Tab) seedCommittedRenderer(ctx context.Context, session cdp.Session) error {
	n := t.session.committedNetwork
	if n == nil {
		return nil
	}
	sid := lifecycleSessionID(session)
	if sid == "" {
		return errors.New("committed renderer native session is unavailable")
	}
	wire := t.session.pages.bootstrap
	wire.mu.Lock()
	owner := wire.lifecycle[sid]
	wire.mu.Unlock()
	if owner == nil || owner.tab != t {
		return errors.New("committed renderer ownership is unavailable")
	}
	owner.mu.Lock()
	seed := map[string]string{}
	for _, c := range owner.contexts {
		if c.unique != "" && c.frame != "" {
			seed[c.unique] = c.frame
		}
	}
	owner.mu.Unlock()
	trusted := ""
	if client, ok := session.(*chromedp.Target); ok && t.committedCreated && t.frames.main.client == client {
		tree, err := cdp.Call(ctx, client, page.GetFrameTree, cdp.Empty{})
		if err != nil {
			return err
		}
		if tree.FrameTree == nil || tree.FrameTree.Frame == nil || tree.FrameTree.Frame.ID != cdp.FrameID(client.TargetID) || tree.FrameTree.Frame.URL != "about:blank" || len(tree.FrameTree.ChildFrames) > 0 {
			return errors.New("new native tab lost its initial blank identity")
		}
		for unique, frame := range seed {
			if frame == string(client.TargetID) {
				if trusted != "" {
					return errors.New("new native tab has ambiguous initial realms")
				}
				trusted = unique
			}
		}
		if trusted == "" {
			return errors.New("new native tab has no authenticated initial realm")
		}
		t.committedCreated = false
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.current[sid] == nil {
		n.current[sid] = map[string]string{}
	}
	for unique, frame := range seed {
		p := n.producers[unique]
		if p == nil {
			p = &committedProducer{Frame: frame}
			n.producers[unique] = p
		}
		if p.Frame != frame || p.Closed {
			return errors.New("renderer seed identity changed")
		}
		p.Trusted = p.Trusted || unique == trusted
		n.current[sid][unique] = frame
		n.frames[cdp.FrameID(frame)] = true
	}
	return nil
}

// Current live native agents can flush their queued earlier request events.
// Historical app realms, including those with a destruction notification, are
// refused before commit; current-frame ACKs never stand in for their history.
func (n *committedNetwork) preparePrefix(q *StorageQuiescence) error {
	var docs []frameDocument
	for _, leased := range q.tabs {
		found, err := leased.tab.returnStateDocuments()
		if err != nil {
			return err
		}
		docs = append(docs, found...)
	}
	if len(docs) == 0 {
		return errors.New("native producer prefix has no live documents")
	}
	current := map[string]string{}
	for _, d := range docs {
		sid := d.target.client.SessionID
		n.mu.Lock()
		before := n.current[sid][d.unique] == string(d.id)
		n.mu.Unlock()
		if !before {
			return errors.New("native source producer identity is not current")
		}
		ctx, cancel := context.WithTimeout(d.target.ctx, timeout)
		yes := true
		result, err := cdp.Call(ctx, d.target.client, runtime.Evaluate, runtime.EvaluateParams{ContextID: d.execution, Expression: "void 0", ReturnByValue: &yes})
		cancel()
		if err != nil || result.ExceptionDetails != nil {
			return errors.Join(err, errors.New("native source admission flush is pending"))
		}
		n.mu.Lock()
		after := n.current[sid][d.unique] == string(d.id)
		n.mu.Unlock()
		if !after {
			return errors.New("native source changed while its admission prefix was flushed")
		}
		current[d.unique] = string(d.id)
	}
	if _, err := n.barrier(); err != nil {
		return err
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.err != nil {
		return n.err
	}
	if err := validateCommittedProducerHistory(n.producers, current); err != nil {
		return err
	}

	actual := map[committedAdmission]int{}
	for _, r := range n.history {
		if r.ignored || !r.owned {
			continue
		}
		if !r.resolved || !r.complete {
			return errors.New("native request prefix is still pending")
		}
		if r.redirectedFrom != "" {
			root := n.history[r.root]
			if r.parent == nil || !r.parent.owned || !r.parent.resolved || r.parent.ignored || r.parent.frame != r.frame || root == nil || root.redirectedFrom != "" || !root.owned || !root.resolved || root.frame != r.frame {
				return errors.New("native prefix redirect chain has no exact source root")
			}
			continue
		}
		if r.network != "" {
			actual[committedAdmission{r.network, string(r.frame), r.url, r.method}]++
		}
	}
	// Original current agents were positively flushed. Require their exact
	// native IDs; anonymous root attribution is reserved for the sealed tail.
	for _, request := range n.rendererRoots {
		if actual[request] == 0 {
			return fmt.Errorf("native request prefix has unmatched producer admissions for frame %s", request.Frame)
		}
		actual[request]--
	}

	return nil
}
func (n *committedNetwork) traceBarrier(t *committedTrace) (uint64, error) {
	if t == nil || !t.verified {
		return 0, errors.New("native terminal producer proof is pending")
	}
	revision, err := n.barrier()
	if err != nil {
		return 0, err
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	var actual []committedAdmission
	for _, r := range n.history {
		if r.serial <= t.cutoff || r.ignored || !r.owned {
			continue
		}
		if !r.resolved || !r.complete {
			return 0, errors.New("native traced response is still pending")
		}
		if r.redirectedFrom != "" {
			root := n.history[r.root]
			if r.parent == nil || r.parent.serial <= t.cutoff || !r.parent.owned || !r.parent.resolved || r.parent.ignored || r.parent.frame != r.frame || root == nil || root.serial <= t.cutoff || root.redirectedFrom != "" || !root.owned || !root.resolved || root.frame != r.frame {
				return 0, errors.New("native redirect chain has no exact covered source root")
			}
			continue
		}
		actual = append(actual, committedAdmission{r.network, string(r.frame), r.url, r.method})
	}
	if err = matchCommittedAdmissions(t.expected, actual); err != nil {
		return 0, err
	}
	return revision, nil
}

func validateCommittedProducerHistory(producers map[string]*committedProducer, current map[string]string) error {
	for unique, p := range producers {
		if !p.Trusted && !p.Removed && current[unique] != p.Frame {
			return errors.New("historical native application realm has no covered terminal admission receipt")
		}
	}
	return nil
}
