package engine

import (
	"context"
	"math"
	"testing"
)

func number(v float64) *float64 { return &v }
func boolean(v bool) *bool      { return &v }
func TestNativeMediaValidation(t *testing.T) {
	valid := []MediaAction{{Operation: "ready"}, {Operation: "fallback"}, {Operation: "play"}, {Operation: "pause"}, {Operation: "seek", Time: number(0)}, {Operation: "rate", Rate: number(.25)}, {Operation: "volume", Volume: number(1), Muted: boolean(false)}}
	for _, a := range valid {
		if err := validateMediaAction(a); err != nil {
			t.Fatalf("valid %s: %v", a.Operation, err)
		}
	}
	invalid := []MediaAction{{Operation: "eval"}, {Operation: "seek"}, {Operation: "seek", Time: number(-1)}, {Operation: "seek", Time: number(math.Inf(1))}, {Operation: "rate", Rate: number(0)}, {Operation: "rate", Rate: number(5)}, {Operation: "volume", Volume: number(.4)}, {Operation: "volume", Volume: number(math.NaN()), Muted: boolean(false)}}
	for _, a := range invalid {
		if validateMediaAction(a) == nil {
			t.Fatalf("accepted invalid %s", a.Operation)
		}
	}
}
func TestNativeMediaRequiresIsolatedAssets(t *testing.T) {
	e, err := New(context.Background(), "unused", []byte("<title>test</title>"), 1, 1, WithMediaControl([]byte("async()=>({native:false})")), WithNativeMedia(true))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	if e.NativeMediaEnabled() {
		t.Fatal("enabled without separate resource origin")
	}
	e.resourceOrigin = "https://assets.example.com"
	e.rewriteSource = []byte("generated")
	if !e.NativeMediaEnabled() {
		t.Fatal("complete opt-in configuration disabled")
	}
}
func TestNativeMediaReadinessIsGenerationBound(t *testing.T) {
	tab := &Tab{nativeMedia: map[int64]nativeMediaReady{1: {generation: 2, src: "https://cdn.example.com/a.mp4"}, 2: {generation: 3, src: "https://cdn.example.com/b.mp4"}}}
	ready := tab.readyNativeMedia(3)
	if len(ready) != 1 || ready[0][0] != int64(2) || ready[0][1] != "https://cdn.example.com/b.mp4" {
		t.Fatalf("stale readiness survived: %v", ready)
	}
}
