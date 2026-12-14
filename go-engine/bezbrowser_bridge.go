package engine

import (
	"bufio"
	"encoding/json"
	"github.com/gorilla/websocket"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

func localBezBridge(data []byte) string {
	var b struct {
		ServerURL string `json:"serverUrl"`
	}
	if json.Unmarshal(data, &b) != nil {
		return ""
	}
	u, err := url.Parse(b.ServerURL)
	if err != nil || u.Hostname() != "127.0.0.1" || u.Port() == "" || b.ServerURL != "ws://"+u.Host+"/bridge" {
		return ""
	}
	return u.Host
}

func isBezUpgrade(req *http.Request, host string) bool {
	return req.Method == "GET" && req.Host == host && req.RequestURI == "/bridge" && req.ContentLength == 0 && len(req.TransferEncoding) == 0 && len(req.Header.Values("Origin")) == 1 && req.Header.Get("Origin") == strings.TrimSuffix(bezBrowserOrigin, "/") && websocket.IsWebSocketUpgrade(req)
}

// Terminate CONNECT here. Only a fresh, fixed WebSocket upgrade reaches the local daemon.
func (p *publicProxy) serveBezBridge(w http.ResponseWriter) {
	h, ok := w.(http.Hijacker)
	if !ok {
		return
	}
	client, buf, err := h.Hijack()
	if err != nil {
		return
	}
	defer client.Close()
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.tunnels[client] = struct{}{}
	p.mu.Unlock()
	defer func() { p.mu.Lock(); delete(p.tunnels, client); p.mu.Unlock() }()
	client.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := io.WriteString(client, "HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
		return
	}
	handshake := bufio.NewReader(io.LimitReader(buf.Reader, 16384))
	req, err := http.ReadRequest(handshake)
	if err != nil || handshake.Buffered() != 0 || !isBezUpgrade(req, p.bezBridge) {
		return
	}
	out, err := http.NewRequest("GET", "http://"+p.bezBridge+"/bridge", nil)
	if err != nil {
		return
	}
	for _, k := range []string{"Origin", "Sec-WebSocket-Key", "Sec-WebSocket-Version"} {
		out.Header.Set(k, req.Header.Get(k))
	}
	out.Header.Set("Connection", "Upgrade")
	out.Header.Set("Upgrade", "websocket")
	tr := &http.Transport{ResponseHeaderTimeout: 5 * time.Second, DisableKeepAlives: true}
	res, err := tr.RoundTrip(out)
	if err != nil {
		return
	}
	defer res.Body.Close()
	upstream, ok := res.Body.(io.ReadWriteCloser)
	if !ok || res.StatusCode != 101 {
		return
	}
	if _, err = io.WriteString(client, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: "+res.Header.Get("Sec-WebSocket-Accept")+"\r\n\r\n"); err != nil {
		return
	}
	client.SetDeadline(time.Time{})
	done := make(chan struct{}, 2)
	go func() { io.Copy(upstream, buf.Reader); done <- struct{}{} }()
	go func() { io.Copy(client, upstream); done <- struct{}{} }()
	<-done
	client.Close()
	upstream.Close()
	<-done
}
