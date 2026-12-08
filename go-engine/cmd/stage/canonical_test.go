package main

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"github.com/gorilla/websocket"
	"testing"
)

func TestCanonicalMultiRegionWire(t *testing.T) {
	images := [][]byte{{0xff, 0xd8, 1, 0xff, 0xd9}, {0xff, 0xd8, 2, 3, 4, 0xff, 0xd9}}
	f := canonicalFrame{SessionID: "fixture", Events: []json.RawMessage{json.RawMessage(`{"type":3}`)}, Pixels: canonicalPixels{Regions: []canonicalRegion{
		{NodeID: 5, Width: 100, Height: 100, jpeg: images[0]},
		{NodeID: 9, X: 50, Y: 50, Width: 80, Height: 80, jpeg: images[1]},
	}}}
	typ, raw, err := viewWire(f)
	if err != nil {
		t.Fatal(err)
	}
	if typ != websocket.BinaryMessage {
		t.Fatal("expected binary frame")
	}
	n := int(binary.BigEndian.Uint32(raw[:4]))
	if n > len(raw)-4 {
		t.Fatal("bad header")
	}
	var h struct {
		Value canonicalFrame `json:"value"`
	}
	if err = json.Unmarshal(raw[4:4+n], &h); err != nil {
		t.Fatal(err)
	}
	if len(h.Value.Pixels.Regions) != 2 || h.Value.Fallback || len(h.Value.Events) != 1 {
		t.Fatal("lost hybrid frame")
	}
	offset := 4 + n
	for i, r := range h.Value.Pixels.Regions {
		if r.JPEG != "" || r.NodeID != f.Pixels.Regions[i].NodeID || r.JPEGSize != len(images[i]) || !bytes.Equal(raw[offset:offset+r.JPEGSize], images[i]) {
			t.Fatalf("bad region %d", i)
		}
		offset += r.JPEGSize
	}
	if offset != len(raw) {
		t.Fatal("trailing bytes")
	}
	httpFrame := jsonFrame(f)
	for i, r := range httpFrame.Pixels.Regions {
		b, err := base64.StdEncoding.DecodeString(r.JPEG)
		if err != nil || !bytes.Equal(b, images[i]) {
			t.Fatal("HTTP fallback changed image")
		}
	}
	if f.Pixels.Regions[0].JPEG != "" || f.Pixels.Regions[0].JPEGSize != 0 {
		t.Fatal("wire encoding mutated source")
	}
}
