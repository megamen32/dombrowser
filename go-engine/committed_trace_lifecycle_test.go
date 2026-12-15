package engine

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/chromedp/cdproto"
	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/fetch"
)

func committedTraceControllerFixture(t *testing.T) (*committedTrace, *bootstrapFakeTransport) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	fake := newBootstrapFake()
	wire := newBootstrapTransport(fake)
	control, err := wire.control("committed-test", func() {})
	if err != nil {
		t.Fatal(err)
	}
	engine := &Engine{}
	n := &committedNetwork{session: &Session{root: ctx, engine: engine}, control: control, frames: map[cdp.FrameID]bool{"frame": true}, requests: map[fetch.RequestID]*committedRequest{}, history: map[fetch.RequestID]*committedRequest{}}
	tr := &committedTrace{n: n, complete: make(chan struct{}), collected: make(chan struct{}), started: true, startedAfter: time.Now().Add(-committedTraceDuration - 2*time.Second)}
	n.trace = tr
	if err = engine.acquireCommittedTrace(tr); err != nil {
		t.Fatal(err)
	}
	control.setObserver(n.observe)
	go func() {
		for {
			var m cdproto.Message
			if wire.Read(ctx, &m) != nil {
				return
			}
		}
	}()
	t.Cleanup(func() { cancel(); control.close(); _ = wire.Close() })
	return tr, fake
}
func committedTraceReply(t *testing.T, fake *bootstrapFakeTransport, method string, result string, problem *cdproto.Error) {
	t.Helper()
	var sent cdproto.Message
	select {
	case sent = <-fake.outgoing:
	case <-time.After(2 * time.Second):
		t.Fatal("native command not sent", method)
	}
	if string(sent.Method) != method {
		t.Fatalf("want native %s, got %s", method, sent.Method)
	}
	fake.incoming <- cdproto.Message{ID: sent.ID, SessionID: sent.SessionID, Result: []byte(result), Error: problem}
}
func committedTraceComplete(fake *bootstrapFakeTransport) {
	fake.incoming <- cdproto.Message{SessionID: "committed-test", Method: cdproto.MethodType("Tracing.tracingComplete"), Params: []byte(`{"stream":"proof-stream","dataLossOccurred":false}`)}
}
func TestCommittedTraceFailureReleasesOnlyNativeResources(t *testing.T) {
	tr, fake := committedTraceControllerFixture(t)
	tr.err = errors.New("source marker failed")
	go tr.expireOwnedTrace()
	committedTraceReply(t, fake, "Tracing.end", "{}", nil)
	committedTraceComplete(fake)
	committedTraceReply(t, fake, "IO.read", `{"data":"{}","eof":true}`, nil)
	committedTraceReply(t, fake, "IO.close", "{}", nil)
	select {
	case <-tr.collected:
	case <-time.After(2 * time.Second):
		t.Fatal("failed transfer retained completed native stream")
	}
	tr.n.session.engine.traceMu.Lock()
	owner := tr.n.session.engine.committedTrace
	tr.n.session.engine.traceMu.Unlock()
	if owner != nil || tr.n.session.closed {
		t.Fatal("native cleanup changed source ownership", owner, tr.n.session.closed)
	}
	if tr.finish() == nil {
		t.Fatal("source marker failure was reclassified as complete")
	}
	var wg sync.WaitGroup
	for i := 0; i < 5; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); tr.endNative() }()
	}
	wg.Wait()
	select {
	case m := <-fake.outgoing:
		t.Fatal("native End was replayed", m.Method)
	default:
	}
}
func TestCommittedTraceReadFailureClosesStream(t *testing.T) {
	tr, fake := committedTraceControllerFixture(t)
	go tr.expireOwnedTrace()
	committedTraceReply(t, fake, "Tracing.end", "{}", nil)
	committedTraceComplete(fake)
	committedTraceReply(t, fake, "IO.read", "", &cdproto.Error{Code: -32000, Message: "injected read failure"})
	committedTraceReply(t, fake, "IO.close", "{}", nil)
	select {
	case <-tr.collected:
	case <-time.After(2 * time.Second):
		t.Fatal("failed native read did not close its stream")
	}
	tr.mu.Lock()
	err := tr.collectErr
	body := tr.body
	tr.mu.Unlock()
	if err == nil || len(body) != 0 {
		t.Fatal("incomplete native stream became a usable proof", err)
	}
	if tr.n.session.closed {
		t.Fatal("stream cleanup disposed retained source")
	}
}
func TestCommittedTraceBusyReservationAndHistoricalRefusal(t *testing.T) {
	for _, reason := range []string{"swap", "remove"} {
		n := &committedNetwork{producers: map[string]*committedProducer{"old": {Frame: "frame"}}}
		n.observeRenderer("session", "Page.frameDetached", []byte(`{"frameId":"frame","reason":"`+reason+`"}`))
		if (validateCommittedProducerHistory(n.producers, nil) == nil) != (reason == "remove") {
			t.Fatal(reason)
		}
	}
	e := &Engine{}
	n := &committedNetwork{session: &Session{root: context.Background(), engine: e}}
	first, next := &committedTrace{n: n}, &committedTrace{n: n}
	if err := e.acquireCommittedTrace(first); err != nil {
		t.Fatal(err)
	}
	if err := e.acquireCommittedTrace(next); err == nil {
		t.Fatal("overlapping native trace owners accepted")
	}
	first.release()
	if err := e.acquireCommittedTrace(next); err != nil {
		t.Fatal("known pre-Start contention could not be retried", err)
	}
	next.release()
	for _, closed := range []bool{false, true} {
		historical := map[string]*committedProducer{"old": {Frame: "frame", Closed: closed}}
		if validateCommittedProducerHistory(historical, map[string]string{}) == nil {
			t.Fatal("historical context disappearance was accepted as an admission seal", closed)
		}
	}
	if err := validateCommittedProducerHistory(map[string]*committedProducer{"initial": {Frame: "frame", Trusted: true, Closed: true}, "current": {Frame: "frame"}}, map[string]string{"current": "frame"}); err != nil {
		t.Fatal(err)
	}
}
func TestCommittedTraceRetainsRepeatedCompletedFetchIdentity(t *testing.T) {
	tr, fake := committedTraceControllerFixture(t)
	n := tr.n
	original := &committedRequest{frame: "frame", network: "native", url: "https://fixture.invalid/original", method: "GET", owned: true, resolved: true, complete: true, serial: 1}
	n.history["job"] = original
	n.observe("Fetch.requestPaused", []byte(`{"requestId":"job","frameId":"frame","networkId":"native","resourceType":"Fetch","request":{"url":"https://fixture.invalid/changed","method":"GET","headers":{}}}`))
	committedTraceReply(t, fake, "Fetch.continueRequest", "{}", nil)
	until := time.Now().Add(time.Second)
	for {
		n.mu.Lock()
		working := n.working
		preserved, err := n.history["job"] == original, n.err
		n.mu.Unlock()
		if !preserved || err == nil {
			t.Fatal("repeated native identity erased historical evidence")
		}
		if working == 0 {
			break
		}
		if time.Now().After(until) {
			t.Fatal("native continuation did not settle")
		}
		time.Sleep(time.Millisecond)
	}
}
