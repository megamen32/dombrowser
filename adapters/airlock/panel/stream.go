package panel

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"agent/browser"
	"github.com/airlockrun/agentsdk"
)

// Stream relays one native worker subscription. A change to the user's
// active browser context cancels that subscription and selects the next one.
func (p *Panel) Stream(w http.ResponseWriter, r *http.Request) (retErr error) {
	if r.Header.Get("Sec-Fetch-Site") == "cross-site" {
		return &agentsdk.HTTPError{Status: 403, Message: "Forbidden"}
	}
	select {
	case p.streams <- struct{}{}:
		defer func() { <-p.streams }()
	default:
		return &agentsdk.HTTPError{Status: 503, Message: "Browser stream capacity reached"}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 55*time.Second)
	defer cancel()
	defer func() {
		if ctx.Err() != nil {
			retErr = nil
		}
	}()
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	ctl := http.NewResponseController(w)
	write := func(data []byte) error {
		if err := ctl.SetWriteDeadline(time.Now().Add(8 * time.Second)); err != nil && !strings.Contains(err.Error(), "not supported") {
			return err
		}
		if _, e := w.Write(data); e != nil {
			return e
		}
		return ctl.Flush()
	}
	send := func(event string, value any) error {
		b, e := json.Marshal(value)
		if e != nil {
			return e
		}
		return write([]byte("event: " + event + "\ndata: " + string(b) + "\n\n"))
	}
	fail := func(e error) error { return send("browser-error", map[string]string{"message": e.Error()}) }
	if e := write([]byte(": DOMBrowser native\nretry: 1500\n\n")); e != nil {
		return e
	}
	if _, e := p.svc.Ensure(ctx); e != nil {
		return fail(e)
	}
	resume := r.Header.Get("Last-Event-ID")
	for ctx.Err() == nil {
		current, changed, e := p.svc.WatchCurrent(ctx)
		if e != nil {
			return fail(e)
		}
		var active browser.Result
		if e = json.Unmarshal(current.StructuredContent, &active); e != nil {
			return fail(e)
		}
		if active.SessionID == "" {
			select {
			case <-changed:
				continue
			case <-ctx.Done():
				return nil
			}
		}
		var cursor *int
		if prefix, rest, ok := strings.Cut(resume, ":"); ok && prefix == active.SessionID {
			if n, err := strconv.Atoi(rest); err == nil && n >= 0 {
				cursor = &n
			}
		}
		resume = ""
		if e = send("session", current); e != nil {
			return e
		}
		subCtx, subCancel := context.WithCancel(ctx)
		done := make(chan struct{})
		go func() {
			select {
			case <-changed:
				subCancel()
			case <-done:
			case <-subCtx.Done():
			}
		}()
		body, e := p.svc.Events(subCtx, active.SessionID, cursor)
		if e != nil {
			close(done)
			subCancel()
			select {
			case <-changed:
				continue
			default:
			}
			if strings.Contains(strings.ToLower(e.Error()), "unknown or expired") {
				p.svc.Invalidate(ctx, active.SessionID)
				if _, e = p.svc.Ensure(ctx); e == nil {
					continue
				}
			}
			if ctx.Err() != nil {
				return nil
			}
			return fail(e)
		}
		e = relayEvents(body, write)
		body.Close()
		close(done)
		subCancel()
		select {
		case <-changed:
			continue
		default:
		}
		if ctx.Err() != nil {
			return nil
		}
		if e != nil && !errors.Is(e, io.EOF) {
			return fail(e)
		}
		// Normal EOF lets EventSource reconnect with its last acknowledged cursor.
		return nil
	}
	return nil
}
func relayEvents(body io.Reader, write func([]byte) error) error {
	scanner := bufio.NewScanner(body)
	scanner.Buffer(make([]byte, 64<<10), 2<<20)
	event := make([]byte, 0, 64<<10)
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(event)+len(line) > 2<<20 {
			return fmt.Errorf("browser event too large")
		}
		event = append(event, line...)
		event = append(event, '\n')
		if len(line) == 0 {
			if e := write(event); e != nil {
				return e
			}
			event = event[:0]
		}
	}
	if e := scanner.Err(); e != nil {
		return e
	}
	return io.EOF
}
