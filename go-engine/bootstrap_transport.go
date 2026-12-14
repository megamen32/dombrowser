package engine

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"sync/atomic"

	"github.com/chromedp/cdproto"
	jsonv2 "github.com/chromedp/cdproto/cdp/jsonv2"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

// The original autoattached session owns Chrome's startup waiter. Chromedp
// cannot adopt that session, so this bounded decorator routes its controls on
// the same official transport; ordinary sessions remain owned by Chromedp.
// Negative command IDs are disjoint from Chromedp's positive sequence.
type bootstrapTransport struct {
	chromedp.Transport
	write             chan struct{}
	mu                sync.Mutex
	next              atomic.Int64
	pending           map[int64]bootstrapReply
	controls          map[target.SessionID]*bootstrapControl
	owners            map[target.ID]*managedTargetOwner
	attachReplies     map[int64]*managedTargetOwner
	managed           map[target.SessionID]*managedTargetOwner
	sessionStorage    map[target.SessionID]*tabSessionStorage
	lifecycle         map[target.SessionID]*lifecycleObserver
	committedNetworks map[*committedNetwork]bool
	done              chan struct{}
	stopOnce          sync.Once
}
type bootstrapReply struct {
	session target.SessionID
	result  chan cdproto.Message
}
type bootstrapFuture struct {
	wait   func() (json.RawMessage, error)
	cancel func()
}

func newBootstrapTransport(inner chromedp.Transport) *bootstrapTransport {
	return &bootstrapTransport{Transport: inner, write: make(chan struct{}, 1), pending: map[int64]bootstrapReply{}, controls: map[target.SessionID]*bootstrapControl{}, owners: map[target.ID]*managedTargetOwner{}, attachReplies: map[int64]*managedTargetOwner{}, managed: map[target.SessionID]*managedTargetOwner{}, done: make(chan struct{})}
}
func (w *bootstrapTransport) SetDebugf(logf func(string, ...any)) {
	if logger, ok := w.Transport.(interface{ SetDebugf(func(string, ...any)) }); ok {
		logger.SetDebugf(logf)
	}
}
func (w *bootstrapTransport) Write(ctx context.Context, message *cdproto.Message) error {
	select {
	case w.write <- struct{}{}:
	case <-ctx.Done():
		return ctx.Err()
	case <-w.done:
		return ErrClosed
	}
	defer func() { <-w.write }()
	if err := ctx.Err(); err != nil {
		return err
	}
	select {
	case <-w.done:
		return ErrClosed
	default:
	}
	message = w.guardManagedAutoAttach(message)
	err := w.Transport.Write(ctx, message)
	if err != nil {
		w.dropManagedAttach(message.ID)
	}
	return err
}
func (w *bootstrapTransport) Read(ctx context.Context, message *cdproto.Message) error {
	for {
		if err := w.Transport.Read(ctx, message); err != nil {
			w.stopOnce.Do(func() { close(w.done) })
			w.clearManagedOwnership()
			return err
		}
		w.observeCommittedRenderer(message)
		w.observeSessionStorage(message)
		w.observeLifecycle(message)
		w.mapManagedAttachReply(message)
		w.mu.Lock()
		waiting, pending := w.pending[message.ID]
		control := w.controls[message.SessionID]
		w.mu.Unlock()
		if message.ID < 0 {
			if pending && waiting.session == message.SessionID {
				response := *message
				response.Result = append(response.Result[:0:0], message.Result...)
				select {
				case waiting.result <- response:
				default:
				}
			}
		} else if control != nil && message.ID == 0 {
			control.publish(string(message.Method), message.Params)
		} else {
			return nil
		}
		// Late replies to canceled commands still belong to this decorator.
		*message = cdproto.Message{}
	}
}
func (w *bootstrapTransport) Close() error {
	w.stopOnce.Do(func() { close(w.done) })
	w.clearManagedOwnership()
	return w.Transport.Close()
}
func (w *bootstrapTransport) send(ctx context.Context, session target.SessionID, method string, params any) (bootstrapFuture, error) {
	if session == "" {
		return bootstrapFuture{}, errors.New("missing bootstrap session")
	}
	if err := ctx.Err(); err != nil {
		return bootstrapFuture{}, err
	}
	raw, err := json.Marshal(params)
	if err != nil {
		return bootstrapFuture{}, err
	}
	id := -w.next.Add(1)
	reply := bootstrapReply{session: session, result: make(chan cdproto.Message, 1)}
	w.mu.Lock()
	if len(w.pending) >= 128 {
		w.mu.Unlock()
		return bootstrapFuture{}, errors.New("too many pending bootstrap commands")
	}
	w.pending[id] = reply
	w.mu.Unlock()
	cleanup := func() { w.mu.Lock(); delete(w.pending, id); w.mu.Unlock() }
	if err = w.Write(ctx, &cdproto.Message{ID: id, SessionID: session, Method: cdproto.MethodType(method), Params: raw}); err != nil {
		cleanup()
		return bootstrapFuture{}, err
	}
	return bootstrapFuture{cancel: cleanup, wait: func() (json.RawMessage, error) {
		defer cleanup()
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-w.done:
			return nil, ErrClosed
		case response := <-reply.result:
			if response.Error != nil {
				return nil, response.Error
			}
			return json.RawMessage(response.Result), nil
		}
	}}, nil
}
func (w *bootstrapTransport) call(ctx context.Context, session target.SessionID, method string, params any, result any) error {
	future, err := w.send(ctx, session, method, params)
	if err != nil {
		return err
	}
	raw, err := future.wait()
	if err == nil && result != nil {
		err = json.Unmarshal(raw, result)
	}
	return err
}

// Subscriptions exist only for the owned control session. Bounded queues fail
// closed through the owner's callback, rather than silently dropping policy.
type bootstrapControl struct {
	wire        *bootstrapTransport
	session     target.SessionID
	mu          sync.Mutex
	subscribers map[string]map[*bootstrapSubscription]struct{}
	queuedBytes int
	observer    func(string, []byte)
	closed      bool
	failOnce    sync.Once
	fail        func()
}
type bootstrapSubscription struct {
	queued chan jsonv2.Value
	output chan jsonv2.Value
	cancel context.CancelFunc
}

func (w *bootstrapTransport) control(session target.SessionID, fail func()) (*bootstrapControl, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.controls[session] != nil || len(w.controls) >= 512 {
		return nil, errors.New("bootstrap ownership unavailable")
	}
	c := &bootstrapControl{wire: w, session: session, subscribers: map[string]map[*bootstrapSubscription]struct{}{}, fail: fail}
	w.controls[session] = c
	return c, nil
}
func (c *bootstrapControl) Call(ctx context.Context, method string, params, result any) error {
	c.mu.Lock()
	closed := c.closed
	c.mu.Unlock()
	if closed {
		return ErrClosed
	}
	return c.wire.call(ctx, c.session, method, params, result)
}
func (c *bootstrapControl) releaseBytes(count int) {
	c.mu.Lock()
	c.queuedBytes -= count
	c.mu.Unlock()
}
func (c *bootstrapControl) Subscribe(method string) (<-chan jsonv2.Value, func()) {
	ctx, cancel := context.WithCancel(context.Background())
	sub := &bootstrapSubscription{queued: make(chan jsonv2.Value, 64), output: make(chan jsonv2.Value), cancel: cancel}
	c.mu.Lock()
	if c.closed {
		cancel()
	} else {
		if c.subscribers[method] == nil {
			c.subscribers[method] = map[*bootstrapSubscription]struct{}{}
		}
		c.subscribers[method][sub] = struct{}{}
	}
	c.mu.Unlock()
	go func() {
		defer close(sub.output)
		defer func() {
			for {
				select {
				case value := <-sub.queued:
					c.releaseBytes(len(value))
				default:
					return
				}
			}
		}()
		for {
			select {
			case <-ctx.Done():
				return
			case value := <-sub.queued:
				select {
				case sub.output <- value:
					c.releaseBytes(len(value))
				case <-ctx.Done():
					c.releaseBytes(len(value))
					return
				}
			}
		}
	}()
	var once sync.Once
	return sub.output, func() { once.Do(func() { c.mu.Lock(); delete(c.subscribers[method], sub); c.mu.Unlock(); cancel() }) }
}
func (c *bootstrapControl) setObserver(fn func(string, []byte)) {
	c.mu.Lock()
	c.observer = fn
	c.mu.Unlock()
}
func (c *bootstrapControl) publish(method string, raw jsonv2.Value) {
	c.mu.Lock()
	observer := c.observer
	c.mu.Unlock()
	if observer != nil {
		observer(method, raw)
	}
	c.mu.Lock()
	overflow := false
	for sub := range c.subscribers[method] {
		if len(raw) > 16_000_000 || c.queuedBytes+len(raw) > 16_000_000 {
			overflow = true
			break
		}
		value := append(jsonv2.Value(nil), raw...)
		select {
		case sub.queued <- value:
			c.queuedBytes += len(value)
		default:
			overflow = true
		}
	}
	c.mu.Unlock()
	if overflow {
		c.failOnce.Do(func() { go c.fail() })
	}
}
func (c *bootstrapControl) close() {
	c.wire.mu.Lock()
	c.wire.releaseManagedControlLocked(c)
	if c.wire.controls[c.session] == c {
		delete(c.wire.controls, c.session)
	}
	c.wire.mu.Unlock()
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return
	}
	c.closed = true
	for _, subscriptions := range c.subscribers {
		for sub := range subscriptions {
			sub.cancel()
		}
	}
	clear(c.subscribers)
}
