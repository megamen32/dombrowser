// Opt-in synthetic memory test. Identical event construction to the earlier
// Node history.mjs benchmark. Compare raw Go byte slices and compact gzip.
// No Chromium, user data or production connections.
package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"runtime"
	"runtime/debug"
	"sort"
	"strconv"
	"strings"
	"time"
)

const budget = 16_000_000
const sessions = 10

type entry struct {
	data       []byte
	logical    int
	compressed bool
}
type memory struct {
	PSSMiB  float64 `json:"pss_mib"`
	USSMiB  float64 `json:"uss_mib"`
	HeapMiB float64 `json:"heap_alloc_mib"`
}

func mem() memory {
	runtime.GC()
	runtime.GC()
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	raw, err := os.ReadFile("/proc/self/smaps_rollup")
	if err != nil {
		log.Fatal(err)
	}
	var result memory
	for _, line := range strings.Split(string(raw), "\n") {
		f := strings.Fields(line)
		if len(f) < 2 {
			continue
		}
		v, _ := strconv.ParseFloat(f[1], 64)
		switch f[0] {
		case "Pss:":
			result.PSSMiB = v / 1024
		case "Private_Clean:", "Private_Dirty:":
			result.USSMiB += v / 1024
		}
	}
	result.HeapMiB = float64(m.HeapAlloc) / 1048576
	return result
}
func event(n, seq int) []byte {
	raw := make([]byte, 0, 32000)
	raw = fmt.Appendf(raw, `{"type":3,"timestamp":%d,"data":{"source":0,"adds":[`, 1700000000000+seq)
	for i := 0; i < 120; i++ {
		if i > 0 {
			raw = append(raw, ',')
		}
		id := 100000*seq + i
		raw = fmt.Appendf(raw, `{"parentId":%d,"nextId":null,"node":{"type":2,"id":%d,"tagName":"div","attributes":{"data-index":"%d","class":"item","title":"Example item number %d"},"childNodes":[{"type":3,"id":%d,"textContent":"Synthetic mutation %d %d %d"}]}}`, 100+i, id, i, i, id+1000, n, seq, i)
	}
	return append(raw, `],"texts":[],"attributes":[],"removes":[]}}`...)
}
func main() {
	if len(os.Args) != 2 || (os.Args[1] != "raw" && os.Args[1] != "gzip") {
		log.Fatal("usage: history raw|gzip")
	}
	mode := os.Args[1]
	useGzip := mode == "gzip"
	baseline := mem()
	retained := 0
	logical := 0
	count := 0
	all := make([][]entry, 0, sessions)
	var buf bytes.Buffer
	var z *gzip.Writer
	var err error
	if useGzip {
		z, err = gzip.NewWriterLevel(io.Discard, gzip.BestSpeed)
		if err != nil {
			log.Fatal(err)
		}
	}
	start := time.Now()
	var storeTime time.Duration
	for n := 0; n < sessions; n++ {
		entries := make([]entry, 0, 600)
		used := 0
		for seq := 0; ; seq++ {
			raw := event(n, seq)
			if used+len(raw) > budget {
				break
			}
			t := time.Now()
			// Same event-header parse as the current raw history implementation.
			var h struct {
				Type *int `json:"type"`
			}
			if err := json.Unmarshal(raw, &h); err != nil || h.Type == nil {
				log.Fatal("invalid fixture event")
			}
			ent := entry{logical: len(raw)}
			if useGzip && len(raw) >= 4096 {
				buf.Reset()
				z.Reset(&buf)
				if _, err = z.Write(raw); err != nil {
					log.Fatal(err)
				}
				if err = z.Close(); err != nil {
					log.Fatal(err)
				}
				if buf.Len() < len(raw) {
					ent.data = bytes.Clone(buf.Bytes())
					ent.compressed = true
				}
			}
			if ent.data == nil {
				ent.data = bytes.Clone(raw)
			}
			storeTime += time.Since(t)
			entries = append(entries, ent)
			used += ent.logical
			retained += len(ent.data)
			count++
		}
		logical += used
		all = append(all, entries)
	}
	elapsed := time.Since(start)
	after := mem()
	debug.FreeOSMemory()
	scavenged := mem()
	var readTimes []float64
	for _, entries := range all {
		t := time.Now()
		size := 0
		for _, e := range entries {
			if size+e.logical > 3_000_000 {
				break
			}
			raw := e.data
			if e.compressed {
				zr, err := gzip.NewReader(bytes.NewReader(e.data))
				if err != nil {
					log.Fatal(err)
				}
				raw, err = io.ReadAll(io.LimitReader(zr, int64(e.logical)+1))
				zr.Close()
				if err != nil || len(raw) != e.logical {
					log.Fatal("bad compressed event")
				}
			}
			if len(raw) != e.logical {
				log.Fatal("bad event")
			}
			size += len(raw)
		}
		readTimes = append(readTimes, float64(time.Since(t))/1e6)
	}
	sort.Float64s(readTimes)
	runtime.KeepAlive(all)
	result := map[string]any{"mode": mode, "sessions": sessions, "logical_bytes": logical, "retained_bytes": retained, "entries": count, "build_ms": float64(elapsed) / 1e6, "store_ms": float64(storeTime) / 1e6, "read_3mb_p50_ms": readTimes[4], "read_3mb_max_ms": readTimes[9], "baseline": baseline, "after_gc": after, "after_scavenge": scavenged, "delta_pss_gc_mib": after.PSSMiB - baseline.PSSMiB, "delta_pss_scavenged_mib": scavenged.PSSMiB - baseline.PSSMiB}
	if err = json.NewEncoder(os.Stdout).Encode(result); err != nil {
		log.Fatal(err)
	}
}
