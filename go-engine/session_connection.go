package engine

import (
	"net"
	"sync"
)

// Chrome selects the proxy per BrowserContext. A dedicated listener lets a
// manual switch drop that context's tunnels without touching other profiles.
type sessionListener struct {
	net.Listener
	mu          sync.Mutex
	offline     bool
	connections map[*sessionConn]struct{}
}
type sessionConn struct {
	net.Conn
	owner *sessionListener
}

func (p *publicProxy) sessionListener() (*sessionListener, error) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	l := &sessionListener{Listener: ln, connections: make(map[*sessionConn]struct{})}
	go p.server.Serve(l)
	return l, nil
}

func (l *sessionListener) Accept() (net.Conn, error) {
	for {
		raw, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		l.mu.Lock()
		if !l.offline {
			c := &sessionConn{raw, l}
			l.connections[c] = struct{}{}
			l.mu.Unlock()
			return c, nil
		}
		l.mu.Unlock()
		raw.Close()
	}
}
func (c *sessionConn) Close() error {
	c.owner.mu.Lock()
	defer c.owner.mu.Unlock()
	delete(c.owner.connections, c)
	return c.Conn.Close()
}
func (l *sessionListener) setOffline(offline bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.offline = offline
	if offline {
		for c := range l.connections {
			c.Conn.Close()
			delete(l.connections, c)
		}
	}
}
func (l *sessionListener) Close() error {
	if l == nil {
		return nil
	}
	l.setOffline(true)
	return l.Listener.Close()
}
func (l *sessionListener) isOffline() bool {
	if l == nil {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.offline && len(l.connections) == 0
}
