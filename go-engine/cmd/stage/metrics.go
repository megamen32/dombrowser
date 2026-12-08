package main

import (
	"crypto/sha256"
	"crypto/subtle"
	"net/http"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

type sessionMetrics struct {
	viewerBytes atomic.Uint64
	actions     atomic.Uint64
	actionNanos atomic.Uint64
}

// Small authenticated JSON diagnostics; URLs, cookies and storage never enter
// this response. The optional pool requires no telemetry service or database.
func (s *stage) metricsHTTP(w http.ResponseWriter, r *http.Request) bool {
	if r.URL.Path != "/internal/metrics" {
		return false
	}
	auth := r.Header.Get("Authorization")
	authorized := false
	if strings.HasPrefix(auth, "Bearer ") {
		h := sha256.Sum256([]byte(strings.TrimPrefix(auth, "Bearer ")))
		authorized = subtle.ConstantTimeCompare(h[:], s.mcpKey[:]) == 1
	}
	if s.clientEnabled {
		h := sha256.Sum256([]byte(auth))
		authorized = authorized || subtle.ConstantTimeCompare(h[:], s.clientKey[:]) == 1
	}
	if s.pool.enabled() {
		h := sha256.Sum256([]byte(auth))
		authorized = authorized || subtle.ConstantTimeCompare(h[:], s.pool.secretDigest[:]) == 1
	}
	if !authorized {
		http.Error(w, "unauthorized", 401)
		return true
	}
	if r.Method != "GET" {
		w.WriteHeader(405)
		return true
	}
	s.mu.Lock()
	copyMap := make(map[string]*session, len(s.sessions))
	for id, st := range s.sessions {
		copyMap[id] = st
	}
	s.mu.Unlock()
	rows := make([]map[string]any, 0, len(copyMap))
	var logical, stored, bytes, actions, nanos uint64
	viewers, tabs, skipped := 0, 0, 0
	for id, st := range copyMap {
		if !st.mu.TryLock() {
			skipped++
			continue
		}
		var l, z int
		for _, t := range st.tabs {
			stats := t.MirrorStats()
			l += stats.LogicalBytes
			z += stats.StoredBytes
		}
		kind := "preview"
		if st.mcpOwned {
			kind = "mcp"
		}
		if st.handoff {
			kind = "client-first"
		}
		b, n, ns := st.metrics.viewerBytes.Load(), st.metrics.actions.Load(), st.metrics.actionNanos.Load()
		row := map[string]any{"session_id": id, "kind": kind, "tabs": len(st.tabs), "viewers": st.viewers, "idleMs": time.Since(st.last).Milliseconds(), "historyLogicalBytes": l, "historyStoredBytes": z, "viewerBytes": b, "viewerActions": n}
		if n > 0 {
			row["viewerActionMeanMs"] = float64(ns) / float64(n) / 1e6
		}
		rows = append(rows, row)
		logical += uint64(l)
		stored += uint64(z)
		bytes += b
		actions += n
		nanos += ns
		viewers += st.viewers
		tabs += len(st.tabs)
		st.mu.Unlock()
	}
	var mem runtime.MemStats
	runtime.ReadMemStats(&mem)
	result := map[string]any{"capacity": s.capacity(), "publicProxy": s.engine.PublicProxyStats(), "chromiumRunning": s.engine != nil && s.engine.BrowserRunning(), "sessions": rows, "busySessionsSkipped": skipped, "tabs": tabs, "viewers": viewers, "historyLogicalBytes": logical, "historyStoredBytes": stored, "viewerBytes": bytes, "viewerActions": actions, "goHeapBytes": mem.HeapAlloc, "goroutines": runtime.NumGoroutine()}
	if actions > 0 {
		result["viewerActionMeanMs"] = float64(nanos) / float64(actions) / 1e6
	}
	result["logicalCPUs"] = runtime.NumCPU()
	if raw, err := os.ReadFile("/proc/loadavg"); err == nil {
		parts := strings.Fields(string(raw))
		if len(parts) >= 3 {
			values := []float64{}
			for _, p := range parts[:3] {
				if n, err := strconv.ParseFloat(p, 64); err == nil {
					values = append(values, n)
				}
			}
			if len(values) == 3 {
				result["hostLoadAverage"] = values
			}
		}
	}
	writeJSON(w, result)
	return true
}
