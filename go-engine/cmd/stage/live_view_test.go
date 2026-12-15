package main

import (
	"strings"
	"testing"
)

func TestLiveLayout(t *testing.T) {
	for _, tc := range []struct {
		color string
		ok    bool
	}{{"rgb(1, 2, 3)", true}, {"rgba(1, 2, 3, 0.5)", true}, {"url(https://example.org)", false}, {"red;display:none", false}} {
		nodes, err := liveLayout([]paintNode{{W: 20, H: 10, Text: "<script>", Color: tc.color}})
		if (err == nil) != tc.ok || err == nil && (len(nodes) != 1 || strings.Contains(nodes[0].Style, "script")) {
			t.Fatal(tc)
		}
	}
}
