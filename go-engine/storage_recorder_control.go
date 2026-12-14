package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"sync/atomic"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/chromedp"
)

const recorderControllerProperty = "__dombrowserRecorderController"

var recorderLeaseSequence atomic.Uint64

// The native function handle belongs to one actual Document and V8 context.
// The function itself captures the engine's record/stop instances before guest
// scripts. Mutable globals are compatibility exports, never transfer controls.
type quiescentRecorder struct {
	tab      *Tab
	document frameDocument
	objectID string
	resumed  bool // confirmed under Session.mu; native groups may already be released
	observer *lifecycleObserver
	lifetime *lifecycleContext
}
type recorderControlState struct {
	Version      int    `json:"version"`
	SameDocument bool   `json:"sameDocument"`
	Owned        bool   `json:"owned"`
	Running      bool   `json:"running"`
	Paused       bool   `json:"paused"`
	Busy         bool   `json:"busy"`
	Failed       bool   `json:"failed"`
	Ready        string `json:"ready"`
}

// Only recorder rebinding intentionally changes its mirror token. The actual
// native Document/default context and target generation must remain current.
func (t *Tab) recorderNativeDocumentCurrent(d frameDocument) bool {
	h := t.frames
	h.mu.Lock()
	defer h.mu.Unlock()
	now := h.docs[d.id]
	return t.ctx.Err() == nil && d.unique != "" && d.execution != 0 &&
		now != nil && now.unique == d.unique &&
		now.execution == d.execution && now.target == d.target &&
		now.target != nil && h.frameTargetCurrentLocked(now.target)
}

func (t *Tab) hasOwnedRecorder() bool {
	return t.session.engine.recorder != "" && (!t.session.public || t.rewriter != nil)
}

func (t *Tab) documentRecorderControl(ctx context.Context, d frameDocument, group string, rebind bool) (*quiescentRecorder, error) {
	current := func() bool {
		if rebind {
			return t.recorderNativeDocumentCurrent(d)
		}
		return t.frameCurrent(d)
	}
	if !current() {
		return nil, errors.New("recorder document changed; current session is preserved")
	}
	session := d.target.client
	var evaluated struct {
		Result           *lifecycleRemote `json:"result"`
		ExceptionDetails json.RawMessage  `json:"exceptionDetails"`
	}
	if err := session.Call(ctx, "Runtime.evaluate", map[string]any{"expression": "this.document", "contextId": d.execution, "returnByValue": false, "objectGroup": group}, &evaluated); err != nil {
		return nil, err
	}
	if evaluated.Result == nil || evaluated.Result.ObjectID == "" || len(evaluated.ExceptionDetails) > 0 {
		return nil, errors.New("native recorder document unavailable")
	}
	var properties lifecycleProperties
	if err := session.Call(ctx, "Runtime.getProperties", map[string]any{"objectId": evaluated.Result.ObjectID, "ownProperties": true}, &properties); err != nil {
		return nil, err
	}
	var control *lifecycleRemote
	present := false
	for _, p := range properties.Result {
		if p.Name != recorderControllerProperty {
			continue
		}
		present = true
		if p.Get == nil && !p.Writable && !p.Configurable && p.Value != nil && p.Value.Type == "function" {
			control = p.Value
		}
		break
	}
	if !present {
		if !current() {
			return nil, errors.New("recorder document changed during inspection; current session is preserved")
		}
		// In-process descendants can replace their initial Document without
		// creating a new V8 context. They may have no local recorder instance;
		// the owning ancestor is paused separately. Every current document
		// still must pass strict terminal-listener and opaque-listener checks.
		// Target roots cannot take this path: their asynchronous ensure hook
		// could otherwise install a new recorder after final validation.
		if !rebind && d.parent != "" && d.id != cdp.FrameID(session.TargetID) {
			return nil, nil
		}
		return nil, errors.New("immutable recorder controller missing; current session is preserved")
	}
	if control == nil {
		return nil, errors.New("immutable recorder controller malformed; current session is preserved")
	}
	location, err := nativeLifecycleLocation(ctx, session, control.ObjectID)
	if err != nil {
		return nil, err
	}
	observer := t.lifecycleObserver(session)
	if observer == nil {
		return nil, errors.New("recorder native observer missing")
	}
	source, err := observer.trustedSource(ctx, session, location.ScriptID)
	if err != nil {
		return nil, err
	}
	if source == "" {
		return nil, errors.New("recorder controller is not engine-owned; current session is preserved")
	}
	observer.mu.Lock()
	lifetime := observer.contexts[int64(d.execution)]
	if lifetime == nil || lifetime.unique != d.unique || lifetime.retired {
		lifetime = nil
	}
	observer.mu.Unlock()
	if lifetime == nil || !current() {
		return nil, errors.New("recorder document changed during authentication; current session is preserved")
	}
	return &quiescentRecorder{tab: t, document: d, objectID: control.ObjectID, observer: observer, lifetime: lifetime}, nil
}

// Registry replacement alone is not native retirement. Retained handles keep
// the exact authenticated context lifetime even after it leaves the observer.
func (r *quiescentRecorder) nativeContextRetired() bool {
	if r.observer == nil || r.lifetime == nil {
		return false
	}
	r.observer.mu.Lock()
	defer r.observer.mu.Unlock()
	return r.lifetime.retired
}

func (r *quiescentRecorder) call(ctx context.Context, action string) error {
	current := func() bool {
		if action == "rebind" {
			return r.tab.recorderNativeDocumentCurrent(r.document)
		}
		return r.tab.frameCurrent(r.document)
	}
	// Rollback owns this exact authenticated function handle. A mirror token
	// or frame registry change cannot justify abandoning a live paused
	// recorder; the captured controller checks its actual native Document.
	if action != "resume" && !current() {
		return errors.New("owned recorder document changed; current session is preserved")
	}
	var result struct {
		Result           *lifecycleRemote `json:"result"`
		ExceptionDetails json.RawMessage  `json:"exceptionDetails"`
	}
	err := r.document.target.client.Call(ctx, "Runtime.callFunctionOn", map[string]any{
		"objectId": r.objectID, "functionDeclaration": "function(action){return this(action);}",
		"arguments": []map[string]any{{"value": action}}, "returnByValue": true,
	}, &result)
	if err != nil {
		return err
	}
	var state recorderControlState
	if result.Result == nil || len(result.ExceptionDetails) > 0 || json.Unmarshal(result.Result.Value, &state) != nil || state.Version != 1 || state.Busy || state.Failed {
		return errors.New("owned recorder control did not complete; current session is preserved")
	}
	if !state.SameDocument {
		if action == "resume" {
			// The authenticated native handle has proved its captured Document
			// was replaced, without acting on the replacement document.
			return nil
		}
		return errors.New("owned recorder document changed; current session is preserved")
	}
	if action == "pause" && (!state.Paused || state.Running) {
		return errors.New("owned recorder pause was not confirmed; current session is preserved")
	}
	if (action == "resume" || action == "rebind") && (state.Paused || (state.Owned && state.Ready != "loading" && !state.Running)) {
		return errors.New("owned recorder restart was not confirmed; current session is preserved")
	}
	if action != "resume" && !current() {
		return errors.New("owned recorder document changed during control; current session is preserved")
	}
	return nil
}

// Call only after all page freeze events have settled, and before any final
// storage read. Register rollback ownership before each fallible native call.
func (q *StorageQuiescence) pauseRecordersLocked() error {
	q.recorderGroup = "DOMBrowser recorder lease " + strconv.FormatUint(recorderLeaseSequence.Add(1), 10)
	q.recorderTargets = map[*frameTarget]struct{}{}
	for _, page := range q.tabs {
		tab := page.tab
		if !tab.hasOwnedRecorder() {
			continue
		}
		docs, err := tab.returnStateDocuments()
		if err != nil {
			return err
		}
		for _, d := range docs {
			q.recorderTargets[d.target] = struct{}{}
			ctx, stop := context.WithTimeout(q.startup.ctx, timeout)
			control, err := tab.documentRecorderControl(ctx, d, q.recorderGroup, false)
			if err == nil && control != nil {
				q.recorders = append(q.recorders, control)
				err = control.call(ctx, "pause")
			}
			stop()
			if err != nil {
				return fmt.Errorf("source recorder could not be paused: %w", err)
			}
		}
	}
	return nil
}

func (q *StorageQuiescence) resumeRecordersLocked(tab *Tab) error {
	var result error
	for _, control := range q.recorders {
		if control.resumed || control.tab != tab {
			continue
		}
		if control.nativeContextRetired() {
			control.resumed = true
			continue
		}
		if control.document.target.ctx.Err() != nil {
			continue
		}
		ctx, stop := context.WithTimeout(control.document.target.ctx, timeout)
		err := control.call(ctx, "resume")
		stop()
		if err == nil || control.nativeContextRetired() {
			control.resumed = true
			err = nil
		}
		result = errors.Join(result, err)
	}
	return result
}
func (q *StorageQuiescence) releaseRecorderObjectsLocked() error {
	var result error
	for ref := range q.recorderTargets {
		if ref.ctx.Err() != nil {
			delete(q.recorderTargets, ref)
			continue
		}
		ctx, stop := context.WithTimeout(ref.ctx, timeout)
		err := ref.client.Call(ctx, "Runtime.releaseObjectGroup", map[string]any{"objectGroup": q.recorderGroup}, nil)
		stop()
		if err == nil {
			delete(q.recorderTargets, ref)
		} else {
			result = errors.Join(result, err)
		}
	}
	if len(q.recorderTargets) == 0 {
		q.recorders = nil
		q.recorderTargets = nil
	}
	return result
}

// Popup adoption changes the native binding owner while retaining this exact
// Document. Rebind its captured controller rather than invoking a guest global.
func (t *Tab) rebindDocumentRecorder(ctx context.Context, session *chromedp.Target) error {
	if !t.hasOwnedRecorder() {
		return nil
	}
	h := t.frames
	h.mu.Lock()
	var document frameDocument
	for _, d := range h.docs {
		if d.id == cdp.FrameID(session.TargetID) && d.target == h.main {
			document = *d
			break
		}
	}
	h.mu.Unlock()
	if document.execution == 0 || document.unique == "" {
		return errors.New("popup recorder document unavailable")
	}
	group := "DOMBrowser recorder rebind " + strconv.FormatUint(recorderLeaseSequence.Add(1), 10)
	defer session.Call(ctx, "Runtime.releaseObjectGroup", map[string]any{"objectGroup": group}, nil)
	control, err := t.documentRecorderControl(ctx, document, group, true)
	if err != nil {
		return err
	}
	if control == nil {
		return errors.New("popup recorder controller unavailable")
	}
	return control.call(ctx, "rebind")
}
