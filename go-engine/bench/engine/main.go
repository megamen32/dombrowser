// Opt-in benchmark of the actual Go engine on the registered synthetic fixture.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
)

type trial struct {
	tab            *engine.Tab
	gen            uint64
	cursor, clicks int
	x, y           float64
}

func read(p string) []byte {
	b, e := os.ReadFile(p)
	if e != nil {
		log.Fatal(e)
	}
	return b
}
func ms(t time.Time) float64 { return float64(time.Since(t)) / float64(time.Millisecond) }
func pct(a []float64, p float64) float64 {
	b := append([]float64(nil), a...)
	sort.Float64s(b)
	return b[int(math.Ceil(p*float64(len(b))))-1]
}
func fail(e error) {
	if e != nil {
		panic(e)
	}
}
func main() {
	root := os.Getenv("BENCH_NODE_ENGINE")
	assets := os.Getenv("CANONICAL_ASSETS")
	if root == "" || assets == "" {
		log.Fatal("BENCH_NODE_ENGINE and CANONICAL_ASSETS required")
	}
	maxN := 25
	if raw := os.Getenv("BENCH_MAX_CONTEXTS"); raw != "" {
		v, e := strconv.Atoi(raw)
		fail(e)
		maxN = v
	}
	if maxN < 1 || maxN > 25 {
		log.Fatal("benchmark limited to 25 contexts")
	}
	e, err := engine.New(context.Background(), "/usr/bin/google-chrome", read(filepath.Join(root, "fixture.html")), maxN, 1, engine.WithRecorder(read(filepath.Join(root, "node_modules/rrweb/dist/rrweb.umd.min.cjs"))), engine.WithPixelGeometry(read(filepath.Join(assets, "pixel-geometry.js"))))
	fail(err)
	defer e.Close()
	sessions := []*engine.Session{}
	defer func() {
		for _, s := range sessions {
			_ = s.Close()
		}
	}()
	trials := []*trial{}
	scanner := bufio.NewScanner(os.Stdin)
	enc := json.NewEncoder(os.Stdout)
	for _, n := range []int{1, 5, 10, 25} {
		if n > maxN {
			break
		}
		opens := []float64{}
		for len(trials) < n {
			start := time.Now()
			s, err := e.Open()
			fail(err)
			sessions = append(sessions, s)
			tab, err := s.NewTab()
			fail(err)
			fail(tab.Navigate(engine.FixtureURL))
			_, err = tab.AX()
			fail(err)
			var tr *trial
			for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); {
				b, err := tab.Mirror(0, 0)
				fail(err)
				if b.Ready {
					p, err := tab.PixelRegions()
					fail(err)
					if len(p) > 0 {
						r := p[0]
						tr = &trial{tab: tab, gen: b.Generation, cursor: b.Cursor, x: float64(r.X) + float64(r.Width)/2, y: float64(r.Y) + float64(r.Height)/2}
						break
					}
				}
				time.Sleep(20 * time.Millisecond)
			}
			if tr == nil {
				panic("DOM+canvas did not become ready")
			}
			trials = append(trials, tr)
			opens = append(opens, ms(start))
		}
		acts, elapsed, payload := []float64{}, []float64{}, []float64{}
		for i := 0; i < 25; i++ {
			t := trials[i%len(trials)]
			start := time.Now()
			fail(t.tab.ClickAt(t.x, t.y))
			acts = append(acts, ms(start))
			t.clicks++
			target := fmt.Sprintf("Canvas clicks: %d", t.clicks)
			found := false
			for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); {
				b, err := t.tab.Mirror(t.gen, t.cursor)
				fail(err)
				t.gen, t.cursor = b.Generation, b.Cursor
				raw, err := json.Marshal(b.Events)
				fail(err)
				if strings.Contains(string(raw), target) {
					p, err := t.tab.PixelRegions()
					fail(err)
					if len(p) > 0 {
						payload = append(payload, float64(len(raw)))
						found = true
						break
					}
				}
				time.Sleep(5 * time.Millisecond)
			}
			if !found {
				panic("missing canvas mutation " + target)
			}
			elapsed = append(elapsed, ms(start))
		}
		runtime.GC()
		runtime.GC()
		time.Sleep(750 * time.Millisecond)
		fail(enc.Encode(map[string]any{"kind": "stage", "n": n, "opened": len(opens), "open_ms_p50": pct(opens, .5), "action_p50_ms": pct(acts, .5), "action_p95_ms": pct(acts, .95), "dom_pixel_p50_ms": pct(elapsed, .5), "dom_pixel_p95_ms": pct(elapsed, .95), "event_bytes_p50": pct(payload, .5)}))
		if !scanner.Scan() {
			return
		}
	}
}
