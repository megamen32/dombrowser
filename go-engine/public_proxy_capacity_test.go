package engine

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestPublicProxyConcurrentTunnelsFollowWorkerCapacity(t *testing.T) {
	backend, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var serving sync.WaitGroup
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		for {
			conn, err := backend.Accept()
			if err != nil {
				return
			}
			serving.Add(1)
			go func() { defer serving.Done(); defer conn.Close(); _, _ = io.Copy(conn, conn) }()
		}
	}()
	// Construct the real worker proxy using its configured54-session capacity.
	// Chromium remains lazy; the regression exercises actual CONNECT sockets.
	e, err := New(context.Background(), "unused-chrome", []byte("fixture"), 54, 1, WithPublicWeb())
	if err != nil {
		backend.Close()
		<-stopped
		t.Fatal(err)
	}
	p := e.webProxy
	var clients []net.Conn
	t.Cleanup(func() {
		for _, conn := range clients {
			conn.Close()
		}
		e.Close()
		backend.Close()
		<-stopped
		serving.Wait()
	})
	var dials atomic.Int64
	p.lookup = func(_ context.Context, _, host string) ([]netip.Addr, error) {
		if host != "load.example.com." {
			t.Errorf("unexpected DNS host %q", host)
		}
		return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
	}
	p.dialTCP = func(ctx context.Context, network, addr string) (net.Conn, error) {
		if addr != "93.184.216.34:443" {
			t.Errorf("CONNECT destination was not pinned: %q", addr)
		}
		dials.Add(1)
		return (&net.Dialer{}).DialContext(ctx, network, backend.Addr().String())
	}
	connect := func(authority string) (net.Conn, int, error) {
		conn, err := net.DialTimeout("tcp", strings.TrimPrefix(p.addr, "http://"), 2*time.Second)
		if err != nil {
			return nil, 0, err
		}
		_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
		if _, err = fmt.Fprintf(conn, "CONNECT %s HTTP/1.1\r\nHost: %s\r\n\r\n", authority, authority); err != nil {
			conn.Close()
			return nil, 0, err
		}
		reply, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: http.MethodConnect})
		if err != nil {
			conn.Close()
			return nil, 0, err
		}
		if reply.StatusCode != http.StatusOK {
			io.Copy(io.Discard, io.LimitReader(reply.Body, 1024))
			reply.Body.Close()
			conn.Close()
			return nil, reply.StatusCode, nil
		}
		_ = conn.SetDeadline(time.Time{})
		return conn, reply.StatusCode, nil
	}
	if _, status, err := connect("127.0.0.1:443"); err != nil || status != http.StatusForbidden || dials.Load() != 0 {
		t.Fatalf("larger proxy bypassed private policy: status=%d dials=%d error=%v", status, dials.Load(), err)
	}
	const limit = 216 //54 sessions retain the existing default of4 slots/session.
	for i := 0; i < limit; i++ {
		conn, status, err := connect("load.example.com:443")
		if err != nil || status != http.StatusOK {
			t.Fatalf("tunnel%d of%d: HTTP%d %v", i+1, limit, status, err)
		}
		clients = append(clients, conn)
	}
	if _, status, err := connect("load.example.com:443"); err != nil || status != http.StatusServiceUnavailable {
		t.Fatalf("proxy did not enforce its finite bound: HTTP%d %v", status, err)
	}
	if dials.Load() != limit {
		t.Fatalf("over-capacity request dialed upstream: %d", dials.Load())
	}
	stats := e.PublicProxyStats()
	if stats.Limit != limit || stats.Active != limit || stats.Tunnels != limit || stats.Rejected != 1 {
		t.Fatalf("proxy diagnostics do not explain capacity rejection: %+v", stats)
	}
	clients[0].Close()
	deadline := time.Now().Add(2 * time.Second)
	for len(p.slots) == limit && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	conn, status, err := connect("load.example.com:443")
	if err != nil || status != http.StatusOK {
		t.Fatalf("closed tunnel slot was not reusable: HTTP%d %v", status, err)
	}
	clients = append(clients, conn)
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
	if _, err = conn.Write([]byte("ping")); err != nil {
		t.Fatal(err)
	}
	answer := make([]byte, 4)
	if _, err = io.ReadFull(conn, answer); err != nil || string(answer) != "ping" {
		t.Fatalf("CONNECT payload changed: %q %v", answer, err)
	}
}

func TestPublicProxyCapacityBounds(t *testing.T) {
	for _, tc := range []struct{ sessions, limit int }{{1, 64}, {16, 64}, {54, 216}, {1000, 4000}, {int(^uint(0) >> 1), 4096}} {
		t.Run(fmt.Sprint(tc.sessions), func(t *testing.T) {
			e, err := New(context.Background(), "unused-chrome", []byte("fixture"), tc.sessions, 1, WithPublicWeb())
			if err != nil {
				t.Fatal(err)
			}
			defer e.Close()
			if stats := e.PublicProxyStats(); stats.Limit != tc.limit || stats.Active != 0 || stats.Tunnels != 0 || stats.Rejected != 0 {
				t.Fatalf("capacity for%d sessions: %+v", tc.sessions, stats)
			}
		})
	}
	var noEngine *Engine
	if stats := noEngine.PublicProxyStats(); stats != (PublicProxyStats{}) {
		t.Fatal("disabled engine reports proxy activity", stats)
	}
}
