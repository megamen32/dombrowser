package engine

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"
)

func TestBrowserStartupTimeout(t *testing.T) {
	for _, tc := range []struct {
		name   string
		budget time.Duration
		ok     bool
	}{
		{"negative", -time.Second, false},
		{"zero", 0, false},
		{"below minimum", time.Millisecond - time.Nanosecond, false},
		{"minimum", time.Millisecond, true},
		{"default", DefaultBrowserStartupTimeout, true},
		{"maximum", 45 * time.Second, true},
		{"above maximum", 45*time.Second + time.Millisecond, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := &Engine{browserStartupTimeout: DefaultBrowserStartupTimeout}
			err := WithBrowserStartupTimeout(tc.budget)(e)
			want := DefaultBrowserStartupTimeout
			if tc.ok {
				want = tc.budget
			}
			if (err == nil) != tc.ok || e.browserStartupTimeout != want {
				t.Errorf("budget = %v, err = %v; want %v, ok = %v", e.browserStartupTimeout, err, want, tc.ok)
			}
		})
	}
}

func TestStartupExpired(t *testing.T) {
	deadline := time.Unix(42, 0)
	for _, tc := range []struct {
		name         string
		delta        time.Duration
		timerStopped bool
		want         bool
	}{
		{"ready before deadline", -time.Nanosecond, true, false},
		{"timer won after readiness", -time.Nanosecond, false, true},
		{"ready exactly at deadline", 0, true, true},
		{"late even if callback is not scheduled", time.Nanosecond, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := startupExpired(deadline, deadline.Add(tc.delta), tc.timerStopped); got != tc.want {
				t.Errorf("startupExpired = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestChromeStartupFailure(t *testing.T) {
	exit := errors.New("chrome exited")
	for _, tc := range []struct {
		name  string
		err   error
		cause error
		text  string
	}{
		{"ready", nil, nil, ""},
		{"deadline", fmt.Errorf("DevTools: %w", context.DeadlineExceeded), context.DeadlineExceeded, "Chrome не успел запуститься за 7s"},
		{"exited", exit, exit, "Не удалось запустить Chrome: chrome exited"},
		{"canceled", context.Canceled, context.Canceled, "Не удалось запустить Chrome: context canceled"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := chromeStartupFailure(tc.err, 7*time.Second)
			if !errors.Is(err, tc.cause) || (err != nil && err.Error() != tc.text) {
				t.Errorf("error = %v, want %q with cause %v", err, tc.text, tc.cause)
			}
		})
	}
}
