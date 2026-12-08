package engine

import (
	"strings"
	"testing"
)

func TestPoolCapabilities(t *testing.T) {
	for _, route := range []string{"", "a", "node100-m", strings.Repeat("a", 63)} {
		token, err := NewCapability(route, 24)
		if err != nil || !ValidCapability(token, 32) {
			t.Fatalf("mint route=%q token=%q err=%v", route, token, err)
		}
		if route != "" && !strings.HasPrefix(token, route+"~") {
			t.Fatal("route prefix missing")
		}
		want := 32
		if route != "" {
			want += len(route) + 1
		}
		if len(token) != want {
			t.Fatalf("length=%d want%d", len(token), want)
		}
	}
	for _, route := range []string{"A", "a/b", "a~b", "-a", strings.Repeat("a", 64)} {
		if _, err := NewCapability(route, 24); err == nil {
			t.Fatalf("accepted bad route %q", route)
		}
	}
	for _, token := range []string{"", strings.Repeat("a", 31), "route~" + strings.Repeat("a", 31), "Route~" + strings.Repeat("a", 32), "a~b~" + strings.Repeat("a", 32), strings.Repeat("!", 32)} {
		if ValidCapability(token, 32) {
			t.Fatalf("accepted bad capability %q", token)
		}
	}
}
