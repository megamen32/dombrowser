package main

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

const viewerProtocol = "dombrowser-v1"

type region struct {
	X      int `json:"x"`
	Y      int `json:"y"`
	Width  int `json:"width"`
	Height int `json:"height"`
	Size   int `json:"jpeg_size"`
}
type pixelSet struct {
	Regions []region `json:"regions"`
}
type jpegEnvelope struct {
	Event string `json:"event"`
	ID    string `json:"id"`
	Value struct {
		Fallback bool     `json:"fallback"`
		Pixels   pixelSet `json:"pixels"`
	} `json:"value"`
}

// Same envelope and binary framing as engine/viewer-wire.mjs: big-endian
// metadata length, JSON metadata, then raw JPEG regions. No base64.
func binaryFrame(id string, jpeg []byte) ([]byte, error) {
	if len(jpeg) == 0 || len(jpeg) > 8*1024*1024 {
		return nil, errors.New("invalid JPEG size")
	}
	var e jpegEnvelope
	e.Event = "mirror"
	e.ID = id
	e.Value.Fallback = true
	e.Value.Pixels.Regions = []region{{Width: 920, Height: 650, Size: len(jpeg)}}
	header, err := json.Marshal(e)
	if err != nil {
		return nil, err
	}
	result := make([]byte, 4+len(header)+len(jpeg))
	binary.BigEndian.PutUint32(result[:4], uint32(len(header)))
	copy(result[4:], header)
	copy(result[4+len(header):], jpeg)
	return result, nil
}

func viewerOrigin(r *http.Request) bool {
	origin, err := url.Parse(r.Header.Get("Origin"))
	return err == nil && origin != nil && (origin.Scheme == "http" || origin.Scheme == "https") &&
		strings.EqualFold(origin.Host, r.Host) && origin.User == nil && origin.Path == "" && origin.RawQuery == "" && origin.Fragment == ""
}

func (s *stage) serveWS(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" || !viewerOrigin(r) {
		http.Error(w, "invalid origin", http.StatusForbidden)
		return
	}
	if !strings.Contains(","+strings.ReplaceAll(r.Header.Get("Sec-WebSocket-Protocol"), " ", "")+",", ","+viewerProtocol+",") {
		http.Error(w, "invalid protocol", 400)
		return
	}
	_, st := s.get(r)
	if st == nil {
		http.Error(w, "unknown session", 401)
		return
	}
	tabID := r.URL.Query().Get("tab")
	mode := r.URL.Query().Get("mode")
	if mode != "dom" && mode != "jpeg" {
		http.Error(w, "invalid mode", 400)
		return
	}
	st.mu.Lock()
	tab := st.tabs[tabID]
	closed := st.closed || st.activationPending()
	st.mu.Unlock()
	if mode == "dom" && st.browser.Public() {
		http.Error(w, "public web uses JPEG", 400)
		return
	}
	if closed || tab == nil {
		http.Error(w, "unknown tab", 404)
		return
	}
	select {
	case s.sockets <- struct{}{}:
		defer func() { <-s.sockets }()
	default:
		http.Error(w, "stream capacity", 503)
		return
	}
	u := websocket.Upgrader{Subprotocols: []string{viewerProtocol}, CheckOrigin: viewerOrigin, HandshakeTimeout: 5 * time.Second}
	ws, err := u.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer ws.Close()
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	ws.SetReadLimit(1024)
	_ = ws.SetReadDeadline(time.Now().Add(45 * time.Second))
	ws.SetPongHandler(func(string) error { return ws.SetReadDeadline(time.Now().Add(45 * time.Second)) })
	go func() {
		defer cancel()
		// A viewer is receive-only. Control frames are handled by Gorilla;
		// any application message is a protocol violation.
		if _, _, err := ws.ReadMessage(); err == nil {
			_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1008, "receive only"), time.Now().Add(time.Second))
		}
	}()
	tick := time.NewTicker(200 * time.Millisecond)
	defer tick.Stop()
	ping := time.NewTicker(15 * time.Second)
	defer ping.Stop()
	var gen uint64
	var cursor int
	var last [32]byte
	haveFrame := false
	ready := false
	seq := 0
	for {
		select {
		case <-ctx.Done():
			return
		case <-ping.C:
			if ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(2*time.Second)) != nil {
				return
			}
		case <-tick.C:
			// No queued frames. Slow consumers block this producer only, and the
			// deadline disconnects them. The session lock never covers network writes.
			st.mu.Lock()
			if st.closed || st.tabs[tabID] != tab {
				st.mu.Unlock()
				return
			}
			st.last = time.Now()
			var payload []byte
			typ := websocket.TextMessage
			var err error
			seq++
			id := strconv.Itoa(seq)
			if mode == "jpeg" {
				var jpeg []byte
				jpeg, err = tab.JPEG()
				if err == nil {
					hash := sha256.Sum256(jpeg)
					if !haveFrame || hash != last {
						payload, err = binaryFrame(id, jpeg)
						typ = websocket.BinaryMessage
						last = hash
						haveFrame = true
					}
				}
			} else {
				b, e := tab.MirrorLimit(gen, cursor, 3_000_000)
				err = e
				if err == nil && (b.Reset || len(b.Events) > 0 || ready != b.Ready || seq == 1) {
					payload, err = json.Marshal(map[string]any{"event": "mirror", "id": id, "value": b})
					gen, cursor, ready = b.Generation, b.Cursor, b.Ready
				}
			}
			st.mu.Unlock()
			if err != nil {
				return
			}
			if len(payload) == 0 {
				continue
			}
			_ = ws.SetWriteDeadline(time.Now().Add(5 * time.Second))
			if ws.WriteMessage(typ, payload) != nil {
				return
			}
		}
	}
}
