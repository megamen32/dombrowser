package engine

import (
	"net"
	"testing"
	"time"
)

func TestProfileDisconnect(t *testing.T) {
	p, err := startPublicProxy()
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	a, err := p.sessionListener()
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	b, err := p.sessionListener()
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	connect := func(l *sessionListener) net.Conn {
		c, err := net.Dial("tcp", l.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.Close() })
		c.SetDeadline(time.Now().Add(3 * time.Second))
		return c
	}
	check := func(c net.Conn, want bool) {
		t.Helper()
		c.Write([]byte("GET http://localhost/ HTTP/1.1\r\nHost: localhost\r\n\r\n"))
		var buf [1]byte
		_, err := c.Read(buf[:])
		if (err == nil) != want {
			t.Fatal(want, err)
		}
	}
	original, other := connect(a), connect(b)
	a.setOffline(true)
	check(original, false)
	check(connect(a), false)
	check(other, true)
	a.setOffline(false)
	check(connect(a), true)
}
