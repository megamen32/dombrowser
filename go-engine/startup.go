package engine

import (
	"context"
	"errors"
	"fmt"
	"time"
)

// DefaultBrowserStartupTimeout covers process launch through the initial CDP
// target becoming ready. Navigation and subsequent CDP commands have their own bounds.
const DefaultBrowserStartupTimeout = 30 * time.Second

const maxBrowserStartupTimeout = 45 * time.Second

// WithBrowserStartupTimeout sets the cold-start budget for the shared Chrome process.
func WithBrowserStartupTimeout(budget time.Duration) Option {
	return func(e *Engine) error {
		if err := validateBrowserStartupTimeout(budget); err != nil {
			return err
		}
		e.browserStartupTimeout = budget
		return nil
	}
}

func validateBrowserStartupTimeout(budget time.Duration) error {
	if budget < time.Millisecond || budget > maxBrowserStartupTimeout {
		return fmt.Errorf("Chrome startup timeout must be between 1ms and %s", maxBrowserStartupTimeout)
	}
	return nil
}

type chromeStartupDeadlineError struct{ budget time.Duration }

func (e chromeStartupDeadlineError) Error() string {
	return fmt.Sprintf("Chrome не успел запуститься за %s", e.budget)
}

func (e chromeStartupDeadlineError) Unwrap() error { return context.DeadlineExceeded }

func chromeStartupFailure(err error, budget time.Duration) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, context.DeadlineExceeded):
		return chromeStartupDeadlineError{budget}
	default:
		return fmt.Errorf("Не удалось запустить Chrome: %w", err)
	}
}

// The first Chromedp Do owns the target event-loop lifetime. Keep its permanent
// context and cancel that context only when startup itself exceeds its bound.
// A temporary first-Do context would also terminate a successfully opened tab.
func initializeWithDeadline(ctx context.Context, cancel context.CancelFunc, initialize func() error) error {
	return initializeBy(ctx, cancel, time.Now().Add(timeout), initialize)
}

func initializeBy(ctx context.Context, cancel context.CancelFunc, deadline time.Time, initialize func() error) error {
	timer := time.AfterFunc(time.Until(deadline), cancel)
	err := initialize()
	if startupExpired(deadline, time.Now(), timer.Stop()) {
		// The callback may not have run yet. Do not publish a target past the
		// deadline or while cancellation is in flight.
		cancel()
		return context.DeadlineExceeded
	}
	if err != nil {
		return err
	}
	return ctx.Err()
}

func startupExpired(deadline, completed time.Time, timerStopped bool) bool {
	return !timerStopped || !completed.Before(deadline)
}
