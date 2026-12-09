package engine

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/chromedp/cdproto"
	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
	"github.com/chromedp/chromedp/remote"
)

// Delay only a selected browser command, not the shared CDP reader or writer.
// Other real Chromium contexts remain responsive while this command is pending.
type disposalGateTransport struct {
	chromedp.Transport
	mu       sync.Mutex
	writeMu  sync.Mutex
	method   cdproto.MethodType
	context  cdp.BrowserContextID
	entered  chan struct{}
	released chan struct{}
	done     chan struct{}
	enter    sync.Once
	release  sync.Once
	stop     sync.Once
	calls    atomic.Int32
}

func (g *disposalGateTransport) arm(method cdproto.MethodType, id cdp.BrowserContextID) {
	g.mu.Lock()
	g.method, g.context = method, id
	g.mu.Unlock()
}
func (g *disposalGateTransport) releaseCommand() { g.release.Do(func() { close(g.released) }) }
func (g *disposalGateTransport) write(ctx context.Context, message *cdproto.Message) error {
	g.writeMu.Lock()
	defer g.writeMu.Unlock()
	return g.Transport.Write(ctx, message)
}
func (g *disposalGateTransport) Write(ctx context.Context, message *cdproto.Message) error {
	g.mu.Lock()
	blocked := g.method != "" && message.Method == g.method
	if blocked && message.Method == "Target.disposeBrowserContext" {
		var params target.DisposeBrowserContextParams
		blocked = json.Unmarshal(message.Params, &params) == nil && params.BrowserContextID == g.context
	}
	g.mu.Unlock()
	if !blocked {
		return g.write(ctx, message)
	}
	g.calls.Add(1)
	copy := *message
	copy.Params = append(copy.Params[:0:0], message.Params...)
	g.enter.Do(func() { close(g.entered) })
	go func() {
		select {
		case <-g.released:
			if ctx.Err() == nil {
				_ = g.write(ctx, &copy)
			}
		case <-ctx.Done():
		case <-g.done:
		}
	}()
	return nil
}
func (g *disposalGateTransport) Close() error {
	g.stop.Do(func() { close(g.done) })
	return g.Transport.Close()
}

func disposalGateEngine(t *testing.T) (*Engine, *disposalGateTransport, func()) {
	t.Helper()
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	t.Cleanup(cancel)
	e, err := New(ctx, chrome, []byte("<title>Independent context</title>"), 2, 2)
	if err != nil {
		t.Fatal(err)
	}
	gate := &disposalGateTransport{entered: make(chan struct{}), released: make(chan struct{}), done: make(chan struct{})}
	var wire *bootstrapTransport
	opts := append([]chromedp.ExecAllocatorOption{}, chromedp.DefaultExecAllocatorOptions[:]...)
	opts = append(opts, chromedp.ExecPath(chrome), chromedp.Flag("no-sandbox", false),
		chromedp.Flag("proxy-server", proxy), chromedp.Flag("proxy-bypass-list", "<-loopback>"),
		chromedp.WithDialer(func(ctx context.Context, address string) (chromedp.Transport, error) {
			connection, err := remote.DialContext(ctx, address)
			if err != nil {
				return nil, err
			}
			gate.Transport = connection
			wire = newBootstrapTransport(gate)
			return wire, nil
		}))
	alloc, stopAlloc := chromedp.NewExecAllocator(ctx, opts...)
	root, stopRoot := chromedp.NewContext(alloc)
	t.Cleanup(func() { stopRoot(); stopAlloc() })
	if err := chromedp.Do(root); err != nil {
		t.Fatal(err)
	}
	e.root, e.bootstrap = root, wire
	e.stop = func() { stopRoot(); stopAlloc() }
	if err := e.startTargetGuard(); err != nil {
		t.Fatal(err)
	}
	e.running.Store(&browserGeneration{ctx: root})
	t.Cleanup(e.Close)
	// Release a pending command before cleanup even when the regression fails.
	t.Cleanup(gate.releaseCommand)
	return e, gate, stopRoot
}

func waitDisposalGate(t *testing.T, gate *disposalGateTransport) {
	t.Helper()
	select {
	case <-gate.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("owned disposal did not reach the test gate")
	}
}

func TestPendingCloseDoesNotBlockOtherContexts(t *testing.T) {
	for _, confirm := range []bool{false, true} {
		name := "dispose"
		if confirm {
			name = "confirm_absence"
		}
		t.Run(name, func(t *testing.T) {
			e, gate, _ := disposalGateEngine(t)
			closing, err := e.Open()
			if err != nil {
				t.Fatal(err)
			}
			method := cdproto.MethodType("Target.disposeBrowserContext")
			if confirm {
				browser := chromedp.FromContext(closing.root).Browser
				if _, err := cdp.Call(closing.root, browser, target.DisposeBrowserContext, target.DisposeBrowserContextParams{BrowserContextID: closing.id}); err != nil {
					t.Fatal(err)
				}
				method = "Target.getBrowserContexts"
			}
			gate.arm(method, closing.id)
			closed := make(chan error, 2)
			go func() { closed <- closing.Close() }()
			waitDisposalGate(t, gate)
			// A second Close must wait on this session, without taking Engine.mu.
			go func() { closed <- closing.Close() }()
			type opened struct {
				session *Session
				err     error
			}
			result := make(chan opened, 1)
			go func() { s, err := e.Open(); result <- opened{s, err} }()
			var other *Session
			select {
			case got := <-result:
				if got.err != nil {
					t.Fatal("unrelated context could not open", got.err)
				}
				other = got.session
			case <-time.After(2 * time.Second):
				t.Fatal("pending context disposal blocked an unrelated Open")
			}
			if !e.mu.TryLock() {
				t.Fatal("pending disposal retained the engine diagnostics lock")
			}
			accounted := len(e.sessions)
			e.mu.Unlock()
			if accounted != 2 {
				t.Fatalf("unconfirmed disposal released admission: %d contexts", accounted)
			}
			if _, err := e.Open(); err == nil {
				t.Fatal("unconfirmed disposal allowed capacity to be overcommitted")
			}
			alive := make(chan bool, 1)
			go func() { alive <- closing.Alive() }()
			select {
			case value := <-alive:
				if value {
					t.Fatal("closing context still reports alive")
				}
			case <-time.After(time.Second):
				t.Fatal("pending disposal blocked its liveness diagnostic")
			}
			tab, err := other.NewTab()
			if err != nil {
				t.Fatal(err)
			}
			if err := tab.Navigate(FixtureURL); err != nil {
				t.Fatal("unrelated real tab was blocked", err)
			}
			gate.releaseCommand()
			for i := 0; i < 2; i++ {
				select {
				case err := <-closed:
					if err != nil {
						t.Fatal("concurrent Close failed", err)
					}
				case <-time.After(5 * time.Second):
					t.Fatal("Close did not finish after its command was released")
				}
			}
			if gate.calls.Load() != 1 {
				t.Fatalf("concurrent Close repeated a disposal command: %d", gate.calls.Load())
			}
			e.mu.Lock()
			accounted = len(e.sessions)
			e.mu.Unlock()
			if accounted != 1 {
				t.Fatalf("confirmed disposal did not release exactly one slot: %d", accounted)
			}
		})
	}
}

func TestShutdownInterruptsPendingClose(t *testing.T) {
	e, gate, _ := disposalGateEngine(t)
	s, err := e.Open()
	if err != nil {
		t.Fatal(err)
	}
	gate.arm("Target.disposeBrowserContext", s.id)
	closed := make(chan error, 1)
	go func() { closed <- s.Close() }()
	waitDisposalGate(t, gate)
	stopped := make(chan struct{})
	go func() { e.Close(); close(stopped) }()
	select {
	case <-stopped:
	case <-time.After(2 * time.Second):
		t.Fatal("engine shutdown waited behind a pending session disposal")
	}
	select {
	case err := <-closed:
		if err != nil {
			t.Fatal("dead browser generation retained a disposal error", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("shutdown did not release the pending Close")
	}
	if _, err := e.Open(); !errors.Is(err, ErrClosed) {
		t.Fatal("closed engine admitted another context", err)
	}
}

func TestPendingCloseCannotRetireNewBrowserGeneration(t *testing.T) {
	e, gate, stopRoot := disposalGateEngine(t)
	s, err := e.Open()
	if err != nil {
		t.Fatal(err)
	}
	oldRoot := s.root
	gate.arm("Target.disposeBrowserContext", s.id)
	closed := make(chan error, 1)
	go func() { closed <- s.Close() }()
	waitDisposalGate(t, gate)
	stopRoot()
	other, err := e.Open()
	if err != nil {
		t.Fatal("replacement browser could not start", err)
	}
	select {
	case err := <-closed:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("old generation Close remained pending")
	}
	if other.root == oldRoot || !other.Alive() || !e.BrowserRunning() {
		t.Fatal("old Close invalidated the replacement browser generation")
	}
	e.mu.Lock()
	_, present := e.sessions[other]
	accounted := len(e.sessions)
	e.mu.Unlock()
	if !present || accounted != 1 {
		t.Fatal("old Close changed replacement generation accounting")
	}
}
