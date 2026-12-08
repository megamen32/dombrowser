package engine

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"testing"
	"time"

	"github.com/chromedp/cdproto"
	"github.com/chromedp/cdproto/target"
)

func managedOwnershipFixture(t *testing.T) (*bootstrapTransport, *bootstrapFakeTransport, *bootstrapControl) {
	t.Helper()
	fake := newBootstrapFake()
	wire := newBootstrapTransport(fake)
	control, err := wire.control("original", func() {})
	if err != nil {
		t.Fatal(err)
	}
	if err := control.claimManagedTarget("popup"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { control.close(); _ = wire.Close() })
	return wire, fake, control
}

func managedOwnershipWrite(t *testing.T, wire *bootstrapTransport, fake *bootstrapFakeTransport, message cdproto.Message) cdproto.Message {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := wire.Write(ctx, &message); err != nil {
		t.Fatal(err)
	}
	select {
	case sent := <-fake.outgoing:
		<-fake.entered
		return sent
	case <-ctx.Done():
		t.Fatal("transport write did not reach Chrome")
		return cdproto.Message{}
	}
}

func managedOwnershipReply(t *testing.T, wire *bootstrapTransport, fake *bootstrapFakeTransport, message cdproto.Message) {
	t.Helper()
	fake.incoming <- message
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	var received cdproto.Message
	if err := wire.Read(ctx, &received); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(received, message) {
		t.Fatalf("Chrome reply changed: got %+v, want %+v", received, message)
	}
}

func managedOwnershipAttach(t *testing.T, wire *bootstrapTransport, fake *bootstrapFakeTransport, id int64, pageID, session string) {
	t.Helper()
	managedOwnershipWrite(t, wire, fake, cdproto.Message{
		ID: id, Method: cdproto.MethodType(target.AttachToTarget.Method),
		Params: []byte(fmt.Sprintf("{\"targetId\":%q,\"flatten\":true}", pageID)),
	})
	managedOwnershipReply(t, wire, fake, cdproto.Message{
		ID: id, Result: []byte(fmt.Sprintf("{\"sessionId\":%q}", session)),
	})
}

func managedOwnershipEmpty(t *testing.T, wire *bootstrapTransport) {
	t.Helper()
	wire.mu.Lock()
	defer wire.mu.Unlock()
	if len(wire.owners) != 0 || len(wire.attachReplies) != 0 || len(wire.managed) != 0 {
		t.Fatalf("retired ownership retained: owners=%d pending=%d sessions=%d", len(wire.owners), len(wire.attachReplies), len(wire.managed))
	}
}

func TestBootstrapManagedOwnershipExactDefault(t *testing.T) {
	wire, fake, _ := managedOwnershipFixture(t)
	managedOwnershipAttach(t, wire, fake, 1, "popup", "managed")
	params := []byte(`{"autoAttach":true,"waitForDebuggerOnStart":false,"flatten":true}`)
	original := cdproto.Message{ID: 2, SessionID: "managed", Method: cdproto.MethodType(target.SetAutoAttach.Method), Params: params}
	sent := managedOwnershipWrite(t, wire, fake, original)
	if string(sent.Params) != `{"autoAttach":false,"waitForDebuggerOnStart":false,"flatten":true}` ||
		sent.ID != original.ID || sent.SessionID != original.SessionID || sent.Method != original.Method {
		t.Fatalf("wrong owned default command: %+v", sent)
	}
	if string(original.Params) != string(params) || string(params) != `{"autoAttach":true,"waitForDebuggerOnStart":false,"flatten":true}` {
		t.Fatal("caller-owned command was mutated")
	}
	// The decorator must forward the real Chrome reply, including failures.
	managedOwnershipReply(t, wire, fake, cdproto.Message{ID: 2, SessionID: "managed", Error: &cdproto.Error{Code: -32000, Message: "fixture rejected command"}})
	original.ID = 3
	if sent := managedOwnershipWrite(t, wire, fake, original); string(sent.Params) != string(params) {
		t.Fatal("a later intentional autoattach command was rewritten")
	}
}

func TestBootstrapManagedOwnershipLeavesExplicitPoliciesAlone(t *testing.T) {
	defaultParams := `{"autoAttach":true,"flatten":true}`
	cases := []struct {
		name, session, params string
		id                    int64
	}{
		{"original control", "original", defaultParams, -9},
		{"original positive command", "original", defaultParams, 10},
		{"browser controller", "", defaultParams, 10},
		{"ordinary page", "normal", defaultParams, 10},
		{"iframe controller", "iframe", defaultParams, 10},
		{"explicit empty filter", "managed", `{"autoAttach":true,"flatten":true,"filter":[]}`, 10},
		{"explicit null filter", "managed", `{"autoAttach":true,"flatten":true,"filter":null}`, 10},
		{"pausing policy", "managed", `{"autoAttach":true,"flatten":true,"waitForDebuggerOnStart":true}`, 10},
		{"invalid null wait", "managed", `{"autoAttach":true,"flatten":true,"waitForDebuggerOnStart":null}`, 10},
		{"nested protocol", "managed", `{"autoAttach":true,"flatten":false}`, 10},
		{"explicit disable", "managed", `{"autoAttach":false,"flatten":true}`, 10},
		{"additional option", "managed", `{"autoAttach":true,"flatten":true,"futureOption":true}`, 10},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			wire, fake, _ := managedOwnershipFixture(t)
			managedOwnershipAttach(t, wire, fake, 1, "popup", "managed")
			managedOwnershipAttach(t, wire, fake, 2, "ordinary-page", "normal")
			managedOwnershipAttach(t, wire, fake, 3, "child-iframe", "iframe")
			message := cdproto.Message{ID: tc.id, SessionID: target.SessionID(tc.session), Method: cdproto.MethodType(target.SetAutoAttach.Method), Params: []byte(tc.params)}
			if sent := managedOwnershipWrite(t, wire, fake, message); !reflect.DeepEqual(sent, message) {
				t.Fatalf("unrelated/explicit policy changed: got %+v, want %+v", sent, message)
			}
			// A pass-through must not consume the one SDK initialization command.
			sent := managedOwnershipWrite(t, wire, fake, cdproto.Message{ID: 20, SessionID: "managed", Method: cdproto.MethodType(target.SetAutoAttach.Method), Params: []byte(defaultParams)})
			if string(sent.Params) != `{"autoAttach":false,"waitForDebuggerOnStart":false,"flatten":true}` {
				t.Fatal("pass-through consumed the SDK initialization guard")
			}
		})
	}
}

func TestBootstrapManagedOwnershipRequiresOfficialAttachReply(t *testing.T) {
	wire, fake, _ := managedOwnershipFixture(t)
	managedOwnershipWrite(t, wire, fake, cdproto.Message{ID: 1, Method: cdproto.MethodType(target.AttachToTarget.Method), Params: []byte(`{"targetId":"popup","flatten":true}`)})
	managedOwnershipReply(t, wire, fake, cdproto.Message{ID: 1, SessionID: "different-parent", Result: []byte(`{"sessionId":"wrong"}`)})
	managedOwnershipReply(t, wire, fake, cdproto.Message{ID: 99, Result: []byte(`{"sessionId":"unrelated"}`)})
	for _, session := range []target.SessionID{"wrong", "unrelated", "managed"} {
		message := cdproto.Message{ID: 2, SessionID: session, Method: cdproto.MethodType(target.SetAutoAttach.Method), Params: []byte(`{"autoAttach":true,"flatten":true}`)}
		if sent := managedOwnershipWrite(t, wire, fake, message); !reflect.DeepEqual(sent, message) {
			t.Fatal("unconfirmed managed session changed")
		}
	}
	managedOwnershipReply(t, wire, fake, cdproto.Message{ID: 1, Result: []byte(`{"sessionId":"managed"}`)})
	sent := managedOwnershipWrite(t, wire, fake, cdproto.Message{ID: 3, SessionID: "managed", Method: cdproto.MethodType(target.SetAutoAttach.Method), Params: []byte(`{"autoAttach":true,"flatten":true}`)})
	if string(sent.Params) != `{"autoAttach":false,"waitForDebuggerOnStart":false,"flatten":true}` {
		t.Fatal("matching official attachment reply was not recognized")
	}
}

func TestBootstrapManagedOwnershipRetiresPendingAndMappedSessions(t *testing.T) {
	for _, mapped := range []bool{false, true} {
		t.Run(fmt.Sprint("mapped=", mapped), func(t *testing.T) {
			wire, fake, control := managedOwnershipFixture(t)
			managedOwnershipWrite(t, wire, fake, cdproto.Message{ID: 1, Method: cdproto.MethodType(target.AttachToTarget.Method), Params: []byte(`{"targetId":"popup","flatten":true}`)})
			if mapped {
				managedOwnershipReply(t, wire, fake, cdproto.Message{ID: 1, Result: []byte(`{"sessionId":"managed"}`)})
			}
			control.close()
			managedOwnershipEmpty(t, wire)
			managedOwnershipReply(t, wire, fake, cdproto.Message{ID: 1, Result: []byte(`{"sessionId":"managed"}`)})
			managedOwnershipEmpty(t, wire)
			if err := control.claimManagedTarget("late"); err == nil {
				t.Fatal("closed controller reclaimed a target")
			}
			message := cdproto.Message{ID: 2, SessionID: "managed", Method: cdproto.MethodType(target.SetAutoAttach.Method), Params: []byte(`{"autoAttach":true,"flatten":true}`)}
			if sent := managedOwnershipWrite(t, wire, fake, message); !reflect.DeepEqual(sent, message) {
				t.Fatal("retired controller changed a later command")
			}
		})
	}
}

type managedOwnershipWriteFailure struct {
	*bootstrapFakeTransport
	err error
}

func (f *managedOwnershipWriteFailure) Write(context.Context, *cdproto.Message) error { return f.err }

func TestBootstrapManagedOwnershipFailedAttachCanRetry(t *testing.T) {
	t.Run("protocol error", func(t *testing.T) {
		wire, fake, _ := managedOwnershipFixture(t)
		managedOwnershipWrite(t, wire, fake, cdproto.Message{ID: 1, Method: cdproto.MethodType(target.AttachToTarget.Method), Params: []byte(`{"targetId":"popup","flatten":true}`)})
		managedOwnershipReply(t, wire, fake, cdproto.Message{ID: 1, Error: &cdproto.Error{Code: -32000, Message: "fixture attach failed"}})
		managedOwnershipAttach(t, wire, fake, 2, "popup", "managed")
		sent := managedOwnershipWrite(t, wire, fake, cdproto.Message{ID: 3, SessionID: "managed", Method: cdproto.MethodType(target.SetAutoAttach.Method), Params: []byte(`{"autoAttach":true,"flatten":true}`)})
		if string(sent.Params) != `{"autoAttach":false,"waitForDebuggerOnStart":false,"flatten":true}` {
			t.Fatal("failed attachment prevented a valid retry")
		}
	})
	t.Run("transport error", func(t *testing.T) {
		failed := errors.New("fixture write failed")
		fake := &managedOwnershipWriteFailure{bootstrapFakeTransport: newBootstrapFake(), err: failed}
		wire := newBootstrapTransport(fake)
		defer wire.Close()
		control, err := wire.control("original", func() {})
		if err != nil {
			t.Fatal(err)
		}
		defer control.close()
		if err := control.claimManagedTarget("popup"); err != nil {
			t.Fatal(err)
		}
		err = wire.Write(context.Background(), &cdproto.Message{ID: 1, Method: cdproto.MethodType(target.AttachToTarget.Method), Params: []byte(`{"targetId":"popup","flatten":true}`)})
		if !errors.Is(err, failed) {
			t.Fatalf("transport failure hidden: %v", err)
		}
		wire.mu.Lock()
		pending, reserved := len(wire.attachReplies), wire.owners["popup"].pending
		wire.mu.Unlock()
		if pending != 0 || reserved != 0 {
			t.Fatal("unsent attachment remained reserved")
		}
	})
}

func TestBootstrapManagedOwnershipBoundAndTransportShutdown(t *testing.T) {
	wire, fake, control := managedOwnershipFixture(t)
	for i := 1; i < 512; i++ {
		if err := control.claimManagedTarget(target.ID(fmt.Sprintf("popup-%d", i))); err != nil {
			t.Fatal(err)
		}
	}
	if err := control.claimManagedTarget("overflow"); err == nil {
		t.Fatal("ownership bound was silently exceeded")
	}
	for i := 0; i < 512; i++ {
		id := "popup"
		if i > 0 {
			id = fmt.Sprintf("popup-%d", i)
		}
		managedOwnershipWrite(t, wire, fake, cdproto.Message{ID: int64(i + 1), Method: cdproto.MethodType(target.AttachToTarget.Method), Params: []byte(fmt.Sprintf("{\"targetId\":%q,\"flatten\":true}", id))})
	}
	wire.mu.Lock()
	pending := len(wire.attachReplies)
	wire.mu.Unlock()
	if pending != 512 {
		t.Fatalf("pending ownership count %d", pending)
	}
	for i := 0; i < 512; i++ {
		managedOwnershipReply(t, wire, fake, cdproto.Message{ID: int64(i + 1), Result: []byte(fmt.Sprintf("{\"sessionId\":\"managed-%d\"}", i))})
	}
	if err := wire.Close(); err != nil {
		t.Fatal(err)
	}
	managedOwnershipEmpty(t, wire)
	if err := control.claimManagedTarget("after-close"); !errors.Is(err, ErrClosed) {
		t.Fatalf("closed transport accepted new ownership: %v", err)
	}
}

func TestBootstrapManagedOwnershipReaderFailureReleasesState(t *testing.T) {
	wire, fake, control := managedOwnershipFixture(t)
	managedOwnershipAttach(t, wire, fake, 1, "popup", "managed")
	if err := fake.Close(); err != nil {
		t.Fatal(err)
	}
	var message cdproto.Message
	if err := wire.Read(context.Background(), &message); !errors.Is(err, ErrClosed) {
		t.Fatalf("transport failure hidden: %v", err)
	}
	managedOwnershipEmpty(t, wire)
	if err := control.claimManagedTarget("after-read-failure"); !errors.Is(err, ErrClosed) {
		t.Fatalf("failed transport accepted new ownership: %v", err)
	}
}
