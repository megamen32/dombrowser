package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"net/http/httptest"
	"testing"
)

func TestBinaryViewerFrame(t *testing.T) {
	jpeg := []byte{0xff, 0xd8, 1, 2, 3, 0xff, 0xd9}
	b, err := binaryFrame("1", jpeg)
	if err != nil {
		t.Fatal(err)
	}
	n := int(binary.BigEndian.Uint32(b[:4]))
	var h jpegEnvelope
	if err = json.Unmarshal(b[4:4+n], &h); err != nil {
		t.Fatal(err)
	}
	if h.Event != "mirror" || h.ID != "1" || h.Value.Pixels.Regions[0].Size != len(jpeg) || !bytes.Equal(b[4+n:], jpeg) {
		t.Fatal("wire mismatch")
	}
}
func TestViewerOrigin(t *testing.T) {
	r := httptest.NewRequest("GET", "http://localhost:18479/api/ws", nil)
	if viewerOrigin(r) {
		t.Fatal("missing origin")
	}
	r.Header.Set("Origin", "https://evil.invalid")
	if viewerOrigin(r) {
		t.Fatal("foreign origin")
	}
	r.Header.Set("Origin", "http://localhost:18479")
	if !viewerOrigin(r) {
		t.Fatal("same origin rejected")
	}
}
