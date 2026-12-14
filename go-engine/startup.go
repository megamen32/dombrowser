package engine

import (
	"context"
	"time"
)

// The first Chromedp Do owns the target event-loop lifetime. Keep its permanent
// context and cancel that context only when startup itself exceeds its bound.
// A temporary first-Do context would also terminate a successfully opened tab.
func initializeWithDeadline(ctx context.Context, cancel context.CancelFunc, initialize func() error) error {
	return initializeWithStartupBudget(ctx, cancel, timeout, initialize)
}

func initializeWithStartupBudget(ctx context.Context, cancel context.CancelFunc, budget time.Duration, initialize func() error) error {
	timer := time.AfterFunc(budget, cancel)
	err := initialize()
	if !timer.Stop() {
		// Expiry can win before the callback runs; do not publish a target that is
		// about to be canceled. Chromedp's cancel also completes bounded cleanup.
		cancel()
		return context.DeadlineExceeded
	}
	if err != nil {
		return err
	}
	return ctx.Err()
}
