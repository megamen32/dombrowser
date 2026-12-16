package engine

import (
	"errors"
	"testing"

	"github.com/chromedp/cdproto"
	"github.com/chromedp/cdproto/fetch"
	"github.com/chromedp/cdproto/network"
)

func TestRendererPreflight(t *testing.T) {
	for _, tc := range []struct {
		method, initiator string
		ok                bool
	}{{"OPTIONS", "preflight", true}, {"POST", "preflight", false}, {"OPTIONS", "script", false}} {
		n := &committedNetwork{}
		n.observeRenderer("s", "Network.requestWillBeSent", []byte(`{"requestId":"a","request":{"url":"https://fonts.example.org/","method":"`+tc.method+`"},"initiator":{"type":"`+tc.initiator+`","requestId":"parent"}}`))
		if (n.err == nil) != tc.ok {
			t.Error(tc, n.err)
		}
	}
}

func TestCancelledReadAdmission(t *testing.T) {
	for _, tc := range []struct {
		method, id      string
		cancelled, done bool
	}{
		{"GET", "7.1", true, true}, {"GET", "other", true, false}, {"POST", "7.1", true, false}, {"GET", "", true, false}, {"GET", "7.1", false, false},
	} {
		r := &committedRequest{network: "7.1", method: tc.method, owned: true, resolved: true}
		n := &committedNetwork{requests: map[fetch.RequestID]*committedRequest{"one": r}}
		n.frameEvent(nil, nil, &network.EventLoadingFailed{RequestID: network.RequestID(tc.id), Canceled: tc.cancelled})
		if r.complete != tc.done || n.requests["one"] != r {
			t.Fatal(tc)
		}
	}
}

func TestAbortedInterception(t *testing.T) {
	r := &committedRequest{network: "id", frame: "f", method: "GET", url: "https://example.org/", owned: true, resolved: true}
	for _, tc := range []struct {
		id     string
		status int64
		ok     bool
	}{{"id", 0, true}, {"other", 0, false}, {"id", 200, false}, {"", 0, false}} {
		e := fetch.EventRequestPaused{NetworkID: network.RequestID(tc.id), FrameID: r.frame, ResponseStatusCode: tc.status, ResponseErrorReason: network.ErrorReasonAborted, Request: &network.Request{URL: r.url, Method: r.method}}
		if abortedInterception(r, e) != tc.ok {
			t.Fatal(tc)
		}
	}
}

func TestLateMediaFailure(t *testing.T) {
	r := committedRequest{method: "GET", network: "7.1", frame: "f", url: "https://example.org/a", owned: true, resolved: true, complete: true}
	e := fetch.EventRequestPaused{NetworkID: "7.1", FrameID: "f", ResourceType: network.ResourceTypeMedia, ResponseErrorReason: network.ErrorReasonFailed, Request: &network.Request{URL: r.url, Method: "GET"}}
	for _, tc := range []struct {
		err error
		ok  bool
	}{
		{&cdproto.Error{Code: -32602, Message: "Invalid InterceptionId."}, true},
		{&cdproto.Error{Code: -32000, Message: "Invalid state for continueInterceptedRequest"}, true},
		{errors.New("Invalid InterceptionId."), false},
		{&cdproto.Error{Code: -32602, Message: "other"}, false},
	} {
		if interceptionGone(tc.err) != tc.ok {
			t.Fatal(tc.err)
		}
	}
	for _, tc := range []struct {
		name   string
		change func(*committedRequest, *fetch.EventRequestPaused)
		ok     bool
	}{
		{"late playback failure", func(*committedRequest, *fetch.EventRequestPaused) {}, true},
		{"other frame", func(_ *committedRequest, e *fetch.EventRequestPaused) { e.FrameID = "other" }, false},
		{"other network", func(_ *committedRequest, e *fetch.EventRequestPaused) { e.NetworkID = "other" }, false},
		{"other url", func(r *committedRequest, _ *fetch.EventRequestPaused) { r.url += "?other" }, false},
		{"write", func(r *committedRequest, _ *fetch.EventRequestPaused) { r.method = "POST" }, false},
		{"not complete", func(r *committedRequest, _ *fetch.EventRequestPaused) { r.complete = false }, false},
		{"response", func(_ *committedRequest, e *fetch.EventRequestPaused) {
			e.ResponseErrorReason = ""
			e.ResponseStatusCode = 200
		}, false},
	} {
		a, b := r, e
		tc.change(&a, &b)
		if lateMediaFailure(&a, b) != tc.ok {
			t.Error(tc.name)
		}
	}
	if lateMediaFailure(nil, e) {
		t.Fatal("unknown request")
	}
}
