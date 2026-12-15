package engine

import (
	"github.com/chromedp/cdproto/fetch"
	"github.com/chromedp/cdproto/network"
	"testing"
)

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
