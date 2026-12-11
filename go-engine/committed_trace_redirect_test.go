package engine

import (
	"encoding/json"
	"testing"
	"time"
)

func TestCommittedTraceRedirectRootConservation(t *testing.T) {
	tr, fake := committedTraceControllerFixture(t)
	n := tr.n
	emit := func(id, parent string, status int) {
		event := map[string]any{"requestId": id, "frameId": "frame", "resourceType": "Fetch", "request": map[string]any{"url": "https://fixture.invalid/repeated", "method": "GET", "headers": map[string]string{}}}
		if parent != "" {
			event["redirectedRequestId"] = parent
		}
		method := "Fetch.continueRequest"
		if status != 0 {
			event["responseStatusCode"] = status
			method = "Fetch.continueResponse"
			if status == 302 {
				event["responseHeaders"] = []map[string]string{{"name": "Location", "value": "https://fixture.invalid/repeated"}}
			}
		}
		raw, _ := json.Marshal(event)
		n.observe("Fetch.requestPaused", raw)
		committedTraceReply(t, fake, method, "{}", nil)
	}
	emit("first", "", 0)
	emit("first", "", 302)
	emit("first-redirect", "first", 0)
	emit("first-redirect", "", 200)
	until := time.Now().Add(time.Second)
	for {
		n.mu.Lock()
		settled := n.working == 0 && len(n.requests) == 0
		n.mu.Unlock()
		if settled {
			break
		}
		if time.Now().After(until) {
			t.Fatal("controlled native chain did not settle")
		}
		time.Sleep(time.Millisecond)
	}
	tr.verified = true
	tr.expected = []committedAdmission{{ID: "renderer-first", Frame: "frame", URL: "https://fixture.invalid/repeated", Method: "GET"}, {ID: "renderer-delayed", Frame: "frame", URL: "https://fixture.invalid/repeated", Method: "GET"}}
	result := make(chan error, 1)
	go func() { _, err := n.traceBarrier(tr); result <- err }()
	committedTraceReply(t, fake, "Target.getTargets", "{}", nil)
	if err := <-result; err == nil {
		t.Fatal("one completed redirect chain replaced a missing independent same-URL request")
	}
	tr.expected = tr.expected[:1]
	go func() { _, err := n.traceBarrier(tr); result <- err }()
	committedTraceReply(t, fake, "Target.getTargets", "{}", nil)
	if err := <-result; err != nil {
		t.Fatal("one fully acknowledged native chain was not conserved", err)
	}
}

func TestCommittedTraceRedirectIdentityGrouping(t *testing.T) {
	document, markers := committedTraceTestPayload(t)
	events := document["traceEvents"].([]any)
	document["traceEvents"] = append(events, events[len(events)-1])
	raw, _ := json.Marshal(document)
	roots, err := verifyCommittedTrace(raw, markers)
	if err != nil || len(roots) != 1 {
		t.Fatal("redirect observations inflated independently initiated roots", err, len(roots))
	}
}
func TestCommittedTraceRedirectRequiresNativeSuccessor(t *testing.T) {
	tr, fake := committedTraceControllerFixture(t)
	n := tr.n
	request := map[string]any{"requestId": "redirect", "frameId": "frame", "resourceType": "Fetch", "request": map[string]any{"url": "https://fixture.invalid/repeated", "method": "GET", "headers": map[string]string{}}}
	raw, _ := json.Marshal(request)
	n.observe("Fetch.requestPaused", raw)
	committedTraceReply(t, fake, "Fetch.continueRequest", "{}", nil)
	request["responseStatusCode"] = 302
	raw, _ = json.Marshal(request)
	n.observe("Fetch.requestPaused", raw)
	committedTraceReply(t, fake, "Fetch.continueResponse", "{}", nil)
	until := time.Now().Add(time.Second)
	for {
		n.mu.Lock()
		working, pending := n.working, n.requests["redirect"] != nil
		n.mu.Unlock()
		if working == 0 {
			if !pending {
				t.Fatal("omitted Location metadata was mistaken for a terminal response")
			}
			break
		}
		if time.Now().After(until) {
			t.Fatal("native response ACK did not settle")
		}
		time.Sleep(time.Millisecond)
	}
}
