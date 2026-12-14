package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/cdproto"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

func TestSessionStorageNativeDetachKeepsHistoricalUncertainty(t *testing.T) {
	m, bind, event := nativeSessionStorageFixture()
	bind("main")
	bind("retired")
	other := newTabSessionStorage(m.wire, true, nil)
	m.wire.sessionStorage = map[target.SessionID]*tabSessionStorage{"main": m, "retired": m, "other": other}
	event("main", "ItemAdded", "value", "", "old")
	event("retired", "ItemAdded", "value", "", "old")
	event("main", "ItemUpdated", "value", "old", "new")
	before, _ := json.Marshal(m.snapshotLocked())
	scope := m.scopes["https://example.com/"]
	retiredCursor, logLength, revision := scope.cursors["retired"], len(scope.log), m.revision
	if retiredCursor == logLength {
		t.Fatal("fixture lacks actual retained fanout lag")
	}
	message := &cdproto.Message{Method: "Target.detachedFromTarget", Params: []byte(`{"sessionId":"retired"}`)}
	m.wire.observeSessionStorage(message)
	if m.wire.sessionStorage["retired"] != nil || m.clients["retired"] != nil {
		t.Fatal("exact detached native route or client was retained")
	}
	if _, present := m.admitted["retired"]; present {
		t.Fatal("detached native admission identity was retained")
	}
	if m.wire.sessionStorage["main"] != m || m.wire.sessionStorage["other"] != other {
		t.Fatal("native retirement removed a different live route")
	}
	if cursor, present := scope.cursors["retired"]; !present || cursor != retiredCursor || len(scope.log) != logLength || m.revision != revision {
		t.Fatal("native routing retirement invented a historical data acknowledgement")
	}
	after, _ := json.Marshal(m.snapshotLocked())
	if string(after) != string(before) || m.synchronizedLocked() == nil {
		t.Fatal("retirement changed retained values or certified an incomplete stream")
	}
	m.wire.observeSessionStorage(message)
	event("main", "ItemUpdated", "value", "new", "later")
	if m.err != nil || m.synchronizedLocked() == nil || scope.cursors["retired"] != retiredCursor {
		t.Fatal("later live updates silently cleared retired-stream uncertainty", m.err)
	}
	t.Log("exact native route retired; historical cursor, values and fanout gap retained")
}

// Reuse the controlled public TLS frame fixture, but negotiate SS1 before the
// first application tab of a fresh original namespace. No populated namespace
// is retroactively declared empty.
func sessionStorageRetirementFixture(t *testing.T) (*Session, *Tab) {
	t.Helper()
	previous, _ := controlledFrameTab(t)
	engine := previous.engine
	if err := previous.Close(); err != nil {
		t.Fatal("close preliminary fixture namespace", err)
	}
	session, err := engine.OpenPublic()
	if err != nil {
		t.Fatal(err)
	}
	if err := session.EnableSessionStorageTransfer(SessionStorageTransferVersion); err != nil {
		t.Fatal(err)
	}
	tab, err := session.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	if err := tab.Navigate("https://root.example.com/"); err != nil {
		t.Fatal(err)
	}
	awaitReturnFixtureIdle(t, session)
	return session, tab
}

func sessionStorageNativeChildren(t *testing.T, tab *Tab) []target.SessionID {
	t.Helper()
	tab.frames.mu.Lock()
	defer tab.frames.mu.Unlock()
	ids := []target.SessionID{}
	for _, ref := range tab.frames.targets {
		if ref != tab.frames.main && ref.client != nil && ref.ctx.Err() == nil {
			ids = append(ids, ref.client.SessionID)
		}
	}
	return ids
}

func sessionStorageAwaitChildren(t *testing.T, tab *Tab) {
	t.Helper()
	popupWait(t, "actual nested OOPIFs did not become current", func() bool {
		docs, err := tab.returnStateDocuments()
		if err != nil {
			return false
		}
		found := 0
		for _, d := range docs {
			if d.target != tab.frames.main && d.target.ctx.Err() == nil {
				found++
			}
		}
		return found >= 2 && tab.session.PendingRequests() == 0
	})
}

func TestSessionStorageNativeDetachedRoutesRetireLive(t *testing.T) {
	session, tab := sessionStorageRetirementFixture(t)
	sessionStorageAwaitChildren(t, tab)
	m, wire := tab.sessionStorage, tab.sessionStorage.wire
	count := func() (int, int, int) {
		wire.mu.Lock()
		defer wire.mu.Unlock()
		m.mu.Lock()
		defer m.mu.Unlock()
		routes := 0
		for _, owner := range wire.sessionStorage {
			if owner == m {
				routes++
			}
		}
		return routes, len(m.clients), len(m.admitted)
	}
	baseRoutes, baseClients, baseAdmitted := count()
	if baseRoutes < 3 || baseRoutes != baseClients || baseClients != baseAdmitted {
		t.Fatal("native observer fixture is incomplete", baseRoutes, baseClients, baseAdmitted)
	}
	if value, err := tab.Evaluate("(()=>{globalThis.retirementSourceDocument=document;globalThis.retirementSourceHeap={value:'kept'};globalThis.retirementSourceOriginal=retirementSourceHeap;return true})()"); err != nil || value != "true" {
		t.Fatal("source identity seed", value, err)
	}
	docs, err := tab.returnStateDocuments()
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range docs {
		if d.target != tab.frames.main {
			lifecycleEval(t, tab, d, "sessionStorage.setItem('route-retirement-value','kept');true")
		}
	}
	before, err := session.SessionStorageState()
	if err != nil {
		t.Fatal("initial actual native namespace readback", err)
	}
	beforeRaw, _ := json.Marshal(before)
	m.mu.Lock()
	retainedCursors := 0
	for _, scope := range m.scopes {
		retainedCursors += len(scope.cursors)
	}
	m.mu.Unlock()
	if retainedCursors == 0 {
		t.Fatal("native fixture did not populate retained historical cursors")
	}
	for cycle := range 3 {
		old := sessionStorageNativeChildren(t, tab)
		if len(old) < 2 {
			t.Fatal("actual child sessions missing", cycle, old)
		}
		if _, err := tab.Evaluate("document.getElementById('outer').remove();true"); err != nil {
			t.Fatal(err)
		}
		popupWait(t, "exact detached native SS routes were retained", func() bool {
			wire.mu.Lock()
			defer wire.mu.Unlock()
			m.mu.Lock()
			defer m.mu.Unlock()
			for _, id := range old {
				_, admitted := m.admitted[id]
				if wire.sessionStorage[id] != nil || m.clients[id] != nil || admitted {
					return false
				}
			}
			return wire.sessionStorage[tab.frames.main.client.SessionID] == m
		})
		if _, err := tab.Evaluate(fmt.Sprintf("(()=>{const child=document.createElement('iframe');child.id='outer';child.src='https://frames.example.net/child';child.dataset.cycle='%d';document.body.appendChild(child);return true})()", cycle)); err != nil {
			t.Fatal(err)
		}
		sessionStorageAwaitChildren(t, tab)
		popupWait(t, "native route/client/admission registry accumulated retired OOPIFs", func() bool {
			a, b, c := count()
			return a == baseRoutes && b == baseClients && c == baseAdmitted
		})
	}
	m.mu.Lock()
	afterCursors := 0
	for _, scope := range m.scopes {
		afterCursors += len(scope.cursors)
	}
	m.mu.Unlock()
	if afterCursors < retainedCursors {
		t.Fatal("routing cleanup discarded historical cursor evidence")
	}
	after, err := session.SessionStorageState()
	if err != nil {
		t.Fatal("unchanged original namespace after native routing cleanup", err)
	}
	afterRaw, _ := json.Marshal(after)
	if string(afterRaw) != string(beforeRaw) {
		t.Fatal("routing retirement changed actual retained namespace values")
	}
	if value, err := tab.Evaluate("document===retirementSourceDocument&&retirementSourceHeap===retirementSourceOriginal&&retirementSourceHeap.value==='kept'"); err != nil || value != "true" {
		t.Fatal("native route cleanup changed original parent source", value, err)
	}
	t.Logf("three real nested OOPIF replacement cycles retained original namespace; live route/client/admission counts remain %d/%d/%d; historical cursors retained", baseRoutes, baseClients, baseAdmitted)
}

// A bounded diagnostic of the actual last-write/retire ordering. It can prove
// the observed native value or a source-preserving refusal; it cannot turn one
// successful observation into a general claim that detach flushes renderer data.
func TestSessionStorageNativeLastWriteRetireDiagnosticLive(t *testing.T) {
	session, tab := sessionStorageRetirementFixture(t)
	sessionStorageAwaitChildren(t, tab)
	docs, err := tab.returnStateDocuments()
	if err != nil {
		t.Fatal(err)
	}
	var child frameDocument
	for _, d := range docs {
		if d.url == "https://frames.example.net/child" {
			child = d
			break
		}
	}
	if child.target == nil || child.target == tab.frames.main {
		t.Fatal("actual cross-process child source missing")
	}
	prepare := "(()=>{globalThis.lastWriteSourceDocument=document;globalThis.lastWriteSourceHeap={value:'kept'};globalThis.lastWriteSourceOriginal=lastWriteSourceHeap;globalThis.lastWriteRetired=new Promise(resolve=>{const source=document.getElementById('outer').contentWindow;const listener=event=>{if(event.source!==source||event.data!=='ss-last-write-retire')return;window.removeEventListener('message',listener);document.getElementById('outer').remove();resolve(true)};window.addEventListener('message',listener)});return true})()"
	if _, err := tab.Evaluate(prepare); err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithTimeout(tab.ctx, 5*time.Second)
	evaluateErr := child.target.client.Call(ctx, "Runtime.evaluate", map[string]any{
		"contextId":     child.execution,
		"expression":    "sessionStorage.setItem('last-write-retire','kept-native-tail');parent.postMessage('ss-last-write-retire','*');true",
		"returnByValue": true,
	}, nil)
	stop()
	// A native reply may race the source's own parent-driven detach. Parent
	// receipt proves execution reached the line after the synchronous write.
	if value, err := tab.Evaluate("globalThis.lastWriteRetired"); err != nil || value != "true" {
		t.Fatal("source did not actually remove its child after the final write", value, err, evaluateErr)
	}
	snapshot, captureErr := session.SessionStorageState()
	captured := false
	for _, origin := range snapshot.Origins {
		if origin.Origin != "https://frames.example.net" {
			continue
		}
		for _, entry := range origin.Entries {
			if entry.Name == "last-write-retire" && entry.Value == "kept-native-tail" {
				captured = true
			}
		}
	}
	if _, err := tab.Evaluate("(()=>{const child=document.createElement('iframe');child.id='outer';child.src='https://frames.example.net/child';document.body.appendChild(child);return true})()"); err != nil {
		t.Fatal(err)
	}
	sessionStorageAwaitChildren(t, tab)
	docs, err = tab.returnStateDocuments()
	if err != nil {
		t.Fatal(err)
	}
	proved := false
	for _, d := range docs {
		if d.url == "https://frames.example.net/child" {
			proved = string(lifecycleEval(t, tab, d, "sessionStorage.getItem('last-write-retire')")) == `"kept-native-tail"`
		}
	}
	if !proved {
		t.Fatal("original native namespace did not retain the actual final value")
	}
	if captureErr == nil && !captured {
		t.Fatal("historical snapshot silently accepted a missing native final write")
	}
	if captureErr != nil {
		t.Logf("actual final-write diagnostic preserved source with refusal (not a successful transfer): %v", captureErr)
	} else {
		t.Log("actual final-write diagnostic captured this observed native tail; no general detach-flush guarantee is inferred")
	}
	if value, err := tab.Evaluate("document===lastWriteSourceDocument&&lastWriteSourceHeap===lastWriteSourceOriginal&&lastWriteSourceHeap.value==='kept'"); err != nil || value != "true" {
		t.Fatal("diagnostic changed original parent source", value, err)
	}
	if evaluateErr != nil && !strings.Contains(evaluateErr.Error(), "context") {
		t.Log("native final-write evaluation acknowledgement raced detach:", evaluateErr)
	}
}

func TestSessionStorageFailedObserverCleanupKeepsReplacement(t *testing.T) {
	for _, replacementOwner := range []bool{false, true} {
		t.Run(fmt.Sprintf("replacement_owner_%t", replacementOwner), func(t *testing.T) {
			m, bind, _ := nativeSessionStorageFixture()
			bind("failed")
			failed := m.clients["failed"]
			sticky := errors.New("existing failed observer")
			m.fail(sticky)
			replacement := &chromedp.Target{SessionID: "failed"}
			owner := m
			if replacementOwner {
				owner = newTabSessionStorage(m.wire, true, nil)
			}
			owner.clients["failed"] = replacement
			owner.admitted["failed"] = 77
			m.wire.sessionStorage = map[target.SessionID]*tabSessionStorage{"failed": owner}

			m.unregisterFailedSessionStorageObserver(failed)
			if m.wire.sessionStorage["failed"] != owner || owner.clients["failed"] != replacement || owner.admitted["failed"] != 77 {
				t.Fatal("failed publication cleanup removed a replacement client or route")
			}
			if m.err != sticky {
				t.Fatal("failed publication cleanup cleared its sticky uncertainty")
			}
			if replacementOwner {
				if m.clients["failed"] != nil {
					t.Fatal("old mirror retained its exact failed client")
				}
				if _, present := m.admitted["failed"]; present {
					t.Fatal("old mirror retained its failed admission")
				}
			}
		})
	}
}

func TestSessionStorageFailedObserverPublicationRetiresRouteLive(t *testing.T) {
	session, tab := sessionStorageRetirementFixture(t)
	sessionStorageAwaitChildren(t, tab)
	docs, err := tab.returnStateDocuments()
	if err != nil {
		t.Fatal(err)
	}
	var child frameDocument
	for _, d := range docs {
		if d.url == "https://frames.example.net/child" {
			child = d
			break
		}
	}
	if child.target == nil || child.target == tab.frames.main {
		t.Fatal("actual cross-process child source missing")
	}
	client := child.target.client
	m, wire := tab.sessionStorage, tab.sessionStorage.wire
	mainClient := tab.frames.main.client
	if value, err := tab.Evaluate("(()=>{globalThis.failedObserverSourceDocument=document;globalThis.failedObserverSourceHeap={kept:true};globalThis.failedObserverSourceOriginal=failedObserverSourceHeap;globalThis.failedObserverTicks=0;setInterval(()=>failedObserverTicks++,5);return true})()"); err != nil || value != "true" {
		t.Fatal("seed original source", value, err)
	}
	lifecycleEval(t, tab, child, "sessionStorage.setItem('failed-observer-retained','kept');true")
	if _, err := session.SessionStorageState(); err != nil {
		t.Fatal("initial actual namespace readback", err)
	}
	if _, err := tab.Evaluate("document.getElementById('outer').remove();true"); err != nil {
		t.Fatal(err)
	}
	popupWait(t, "exact native detach did not retire the original route", func() bool {
		wire.mu.Lock()
		defer wire.mu.Unlock()
		m.mu.Lock()
		defer m.mu.Unlock()
		_, admitted := m.admitted[client.SessionID]
		return wire.sessionStorage[client.SessionID] == nil && m.clients[client.SessionID] == nil && !admitted
	})

	m.mu.Lock()
	var history *tabSessionStorageScope
	var historyKey string
	var cursor int
	for key, scope := range m.scopes {
		if value, exists := scope.cursors[client.SessionID]; exists {
			history, historyKey, cursor = scope, key, value
			break
		}
	}
	before, marshalErr := json.Marshal(m.snapshotLocked())
	revision, retainedBytes, journalBytes := m.revision, m.bytes, m.journalBytes
	logLength := 0
	if history != nil {
		logLength = len(history.log)
	}
	initialFailure := m.err
	m.mu.Unlock()
	if history == nil || cursor == 0 || marshalErr != nil || initialFailure != nil {
		t.Fatal("fixture lacks successfully observed historical child data", marshalErr, initialFailure)
	}

	var sticky error
	for attempt := range 2 {
		ctx, stop := context.WithTimeout(tab.ctx, 5*time.Second)
		err := tab.enableSessionStorageObserver(ctx, client)
		contextErr := ctx.Err()
		stop()
		if err == nil || contextErr != nil {
			t.Fatal("detached native client did not reject observer startup promptly", err, contextErr)
		}
		wire.mu.Lock()
		m.mu.Lock()
		_, admitted := m.admitted[client.SessionID]
		clean := wire.sessionStorage[client.SessionID] == nil && m.clients[client.SessionID] == nil && !admitted &&
			wire.sessionStorage[mainClient.SessionID] == m && m.clients[mainClient.SessionID] == mainClient
		failure := m.err
		historyKept := m.scopes[historyKey] == history && history.cursors[client.SessionID] == cursor &&
			len(history.log) == logLength && m.revision == revision && m.bytes == retainedBytes && m.journalBytes == journalBytes
		after, marshalErr := json.Marshal(m.snapshotLocked())
		m.mu.Unlock()
		wire.mu.Unlock()
		if !clean {
			t.Fatal("failed native publication retained a route/client/admission or removed the live parent")
		}
		if failure == nil || sticky != nil && failure != sticky {
			t.Fatal("failed publication cleared or replaced its sticky uncertainty")
		}
		sticky = failure
		if !historyKept || marshalErr != nil || string(after) != string(before) {
			t.Fatal("failed publication cleanup changed historical cursors, journal or retained values", marshalErr)
		}
		t.Logf("actual detached native Enable failure %d removed only failed publication: %v", attempt+1, err)
	}
	if _, err := session.SessionStorageState(); err == nil {
		t.Fatal("failed observer startup was incorrectly certified as complete storage")
	}
	value, err := tab.Evaluate("new Promise(resolve=>{const before=failedObserverTicks;setTimeout(()=>resolve(document===failedObserverSourceDocument&&failedObserverSourceHeap===failedObserverSourceOriginal&&failedObserverSourceHeap.kept&&failedObserverTicks>before),25)})")
	if err != nil || value != "true" {
		t.Fatal("failed publication cleanup changed or stopped the original source", value, err)
	}
}
