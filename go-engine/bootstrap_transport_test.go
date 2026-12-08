package engine

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/chromedp/cdproto"
)

type bootstrapFakeTransport struct {
	incoming chan cdproto.Message
	outgoing chan cdproto.Message
	block    chan struct{}
	entered  chan struct{}
	active   atomic.Int32
	max      atomic.Int32
	done     chan struct{}
	once     sync.Once
}

func newBootstrapFake() *bootstrapFakeTransport {
	return &bootstrapFakeTransport{incoming: make(chan cdproto.Message, 256), outgoing: make(chan cdproto.Message, 256), entered: make(chan struct{}, 256), done: make(chan struct{})}
}
func (f *bootstrapFakeTransport) Read(ctx context.Context, m *cdproto.Message) error {
	select {
	case message := <-f.incoming:
		*m = message
		return nil
	case <-ctx.Done():
		return ctx.Err()
	case <-f.done:
		return ErrClosed
	}
}
func (f *bootstrapFakeTransport) Write(ctx context.Context, m *cdproto.Message) error {
	n := f.active.Add(1)
	defer f.active.Add(-1)
	for old := f.max.Load(); n > old; old = f.max.Load() {
		if f.max.CompareAndSwap(old, n) {
			break
		}
	}
	f.entered <- struct{}{}
	if f.block != nil {
		select {
		case <-f.block:
		case <-ctx.Done():
			return ctx.Err()
		case <-f.done:
			return ErrClosed
		}
	}
	copy := *m
	copy.Params = append(copy.Params[:0:0], m.Params...)
	f.outgoing <- copy
	return nil
}
func (f *bootstrapFakeTransport) Close() error { f.once.Do(func() { close(f.done) }); return nil }

func TestBootstrapReplyOwnershipAndCancellation(t *testing.T) {
	fake := newBootstrapFake()
	wire := newBootstrapTransport(fake)
	defer wire.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	forwarded := make(chan cdproto.Message, 8)
	go func() {
		for {
			var m cdproto.Message
			if wire.Read(ctx, &m) != nil {
				return
			}
			forwarded <- m
		}
	}()
	call, stop := context.WithCancel(ctx)
	future, err := wire.send(call, "owned", "Runtime.enable", map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	sent := <-fake.outgoing
	if sent.ID >= 0 || sent.SessionID != "owned" {
		t.Fatalf("wrong outgoing route: %+v", sent)
	}
	answer := make(chan error, 1)
	go func() { _, err := future.wait(); answer <- err }()
	fake.incoming <- cdproto.Message{ID: sent.ID, SessionID: "different"}
	fake.incoming <- cdproto.Message{ID: 7}
	if received := <-forwarded; received.ID != 7 {
		t.Fatalf("ordinary reply altered: %+v", received)
	}
	select {
	case err := <-answer:
		t.Fatalf("wrong session completed call: %v", err)
	default:
	}
	stop()
	if err := <-answer; !errors.Is(err, context.Canceled) {
		t.Fatalf("cancellation: %v", err)
	}
	fake.incoming <- cdproto.Message{ID: sent.ID, SessionID: sent.SessionID}
	fake.incoming <- cdproto.Message{ID: 8}
	if received := <-forwarded; received.ID != 8 {
		t.Fatalf("late reply leaked to Chromedp: %+v", received)
	}
	wire.mu.Lock()
	pending := len(wire.pending)
	wire.mu.Unlock()
	if pending != 0 {
		t.Fatal("canceled command retained")
	}
	pendingCalls := make([]bootstrapFuture, 0, 128)
	for i := 0; i < 128; i++ {
		f, err := wire.send(ctx, "owned", "Page.enable", map[string]any{})
		if err != nil {
			t.Fatal(err)
		}
		pendingCalls = append(pendingCalls, f)
	}
	if _, err := wire.send(ctx, "owned", "Page.enable", map[string]any{}); err == nil {
		t.Fatal("pending call bound not enforced")
	}
	for _, f := range pendingCalls {
		f.cancel()
	}
}
func TestBootstrapWriteWaitHonorsDeadline(t *testing.T) {
	fake := newBootstrapFake()
	fake.block = make(chan struct{})
	wire := newBootstrapTransport(fake)
	defer wire.Close()
	first := make(chan error, 1)
	go func() { first <- wire.Write(context.Background(), &cdproto.Message{ID: 1}) }()
	<-fake.entered
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer cancel()
	if _, err := wire.send(ctx, "owned", "Runtime.enable", map[string]any{}); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("queued write deadline: %v", err)
	}
	close(fake.block)
	if err := <-first; err != nil {
		t.Fatal(err)
	}
	if fake.max.Load() != 1 {
		t.Fatal("transport writes overlapped")
	}
	wire.mu.Lock()
	pending := len(wire.pending)
	wire.mu.Unlock()
	if pending != 0 {
		t.Fatal("unsent canceled call retained")
	}
}
func TestBootstrapEventQueueFailsClosedOnce(t *testing.T) {
	fake := newBootstrapFake()
	wire := newBootstrapTransport(fake)
	defer wire.Close()
	var failed atomic.Int32
	failure := make(chan struct{}, 2)
	control, err := wire.control("owned", func() { failed.Add(1); failure <- struct{}{} })
	if err != nil {
		t.Fatal(err)
	}
	defer control.close()
	_, stop := control.Subscribe("Fetch.requestPaused")
	defer stop()
	for i := 0; i < 66; i++ {
		control.publish("Fetch.requestPaused", []byte(`{"requestId":"held"}`))
	}
	select {
	case <-failure:
	case <-time.After(time.Second):
		t.Fatal("overflow was silently dropped")
	}
	control.publish("Fetch.requestPaused", []byte(`{}`))
	if failed.Load() != 1 {
		t.Fatal("overflow spawned repeated cleanup")
	}
}
