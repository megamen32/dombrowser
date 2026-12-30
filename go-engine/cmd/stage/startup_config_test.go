package main

import (
	"testing"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
)

func TestDurationSetting(t *testing.T) {
	for _, tc := range []struct {
		value string
		want  time.Duration
		ok    bool
	}{
		{"", 30 * time.Second, true},
		{"22500", 22500 * time.Millisecond, true},
		{"0", 0, true}, // The idle setting permits zero; the startup option rejects it.
		{"-1", 0, false},
		{"30s", 0, false},
		{"86400001", 0, false},
	} {
		t.Run(tc.value, func(t *testing.T) {
			got, err := durationSetting(chromeStartupSetting, tc.value, engine.DefaultBrowserStartupTimeout)
			if got != tc.want || (err == nil) != tc.ok {
				t.Errorf("durationSetting(%q) = %v, %v; want %v, ok = %v", tc.value, got, err, tc.want, tc.ok)
			}
		})
	}
}
