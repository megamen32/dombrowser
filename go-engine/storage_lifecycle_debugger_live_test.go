package engine

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/chromedp/cdproto/debugger"
	"github.com/chromedp/chromedp"
)

// The debugger statements below belong to real parser and timer tasks. The
// Runtime.evaluate calls in this test only observe their completion markers.
func TestStorageReturnLifecycleDebuggerNavigationLive(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	bundle, err := os.ReadFile("../engine/node_modules/rrweb/dist/rrweb.umd.min.cjs")
	if err != nil {
		t.Fatal(err)
	}
	const otherURL = "https://lifecycle-debugger.example.net/fixture"
	const html = `<!doctype html><title>Debugger continuity</title><script>
globalThis.__debuggerContinuity={
  token:crypto.randomUUID(),url:location.href,
  recorderBefore:Boolean(globalThis.__dombrowserRecorderInstalled),
  firstBefore:true,firstAfter:false,timerBefore:false,timerAfter:false
};
debugger;
__debuggerContinuity.firstAfter=true;
setTimeout(()=>{
  __debuggerContinuity.timerBefore=true;
  debugger;
  __debuggerContinuity.timerAfter=true;
  document.title='Debugger continuity complete';
},20);
</script><p>Native parser and timer debugger fixture</p>`
	e, err := New(context.Background(), chrome, []byte(html), 1, 1,
		WithRecorder(bundle), func(e *Engine) error {
			e.fixtures[otherURL] = []byte(html)
			return nil
		})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(e.Close)
	s, err := e.Open()
	if err != nil {
		t.Fatal(err)
	}
	tab, err := s.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	client := tab.frames.main.client
	initialSID, initialTarget := client.SessionID, client.TargetID
	var pauseMu sync.Mutex
	var pauses []string
	if err := chromedp.Listen(tab.ctx, func(event any) {
		if paused, ok := event.(*debugger.EventPaused); ok {
			pauseMu.Lock()
			pauses = append(pauses, string(paused.Reason))
			pauseMu.Unlock()
		}
	}); err != nil {
		t.Fatal(err)
	}
	assertNoPause := func(phase string) {
		t.Helper()
		pauseMu.Lock()
		copy := append([]string(nil), pauses...)
		pauseMu.Unlock()
		if len(copy) != 0 {
			t.Fatalf("%s: lifecycle observer paused real guest execution: %v", phase, copy)
		}
	}
	complete, unsubscribe := client.Subscribe("Tracing.tracingComplete")
	t.Cleanup(unsubscribe)
	traceActive := false
	call := func(method string, params, result any) error {
		ctx, cancel := context.WithTimeout(tab.ctx, 5*time.Second)
		defer cancel()
		return client.Call(ctx, method, params, result)
	}
	// Resume is cleanup after a recorded test failure, never a success path.
	t.Cleanup(func() {
		if t.Failed() {
			ctx, cancel := context.WithTimeout(tab.ctx, 2*time.Second)
			_ = client.Call(ctx, "Debugger.resume", map[string]any{}, nil)
			cancel()
		}
		if traceActive {
			ctx, cancel := context.WithTimeout(tab.ctx, 2*time.Second)
			_ = client.Call(ctx, "Tracing.end", map[string]any{}, nil)
			cancel()
		}
	})
	// Start on this page's browser-side tracing handler. It identifies the
	// actual WebContents and emits native root-frame-to-renderer-PID records.
	if err := call("Tracing.start", map[string]any{
		"transferMode": "ReturnAsStream", "streamFormat": "json",
		"traceConfig": map[string]any{
			"recordMode": "recordUntilFull", "traceBufferSizeInKb": 4096,
			// A disabled-only include list otherwise enables every ordinary category.
			"includedCategories": []string{"disabled-by-default-devtools.timeline"},
			"excludedCategories": []string{"*"},
		},
	}, nil); err != nil {
		t.Fatal("start native renderer identity trace", err)
	}
	traceActive = true

	await := func(phase, expectedURL, previousToken, expectedNavigation string) lifecycleDebuggerDocument {
		t.Helper()
		until := time.Now().Add(5 * time.Second)
		for time.Now().Before(until) {
			assertNoPause(phase)
			ctx, cancel := context.WithTimeout(tab.ctx, time.Second)
			raw, err := evalPageJSON(ctx, client, `globalThis.__debuggerContinuity
				? {...__debuggerContinuity,navigation:performance.getEntriesByType('navigation')[0]?.type}
				: null`)
			cancel()
			assertNoPause(phase)
			if err != nil {
				t.Fatal(phase, "observe real guest progress", err)
			}
			var state *lifecycleDebuggerDocument
			if err := json.Unmarshal(raw, &state); err != nil {
				t.Fatal(phase, "decode fixture marker", err)
			}
			if state != nil && state.Token != "" && state.Token != previousToken &&
				state.URL == expectedURL && state.FirstBefore && state.FirstAfter &&
				state.TimerBefore && state.TimerAfter {
				if !state.RecorderBefore {
					t.Fatal(phase, "engine recorder did not precede the first app script")
				}
				if state.Navigation != expectedNavigation {
					t.Fatalf("%s: native navigation type %q, want %q", phase, state.Navigation, expectedNavigation)
				}
				var tree struct {
					FrameTree struct {
						Frame struct {
							ID       string `json:"id"`
							LoaderID string `json:"loaderId"`
							URL      string `json:"url"`
						} `json:"frame"`
					} `json:"frameTree"`
				}
				if err := call("Page.getFrameTree", map[string]any{}, &tree); err != nil {
					t.Fatal(phase, "native frame identity", err)
				}
				frame := tree.FrameTree.Frame
				if frame.ID == "" || frame.LoaderID == "" || frame.URL != expectedURL {
					t.Fatalf("%s: incomplete native frame identity: %+v", phase, frame)
				}
				state.Frame, state.Loader = frame.ID, frame.LoaderID
				if client.SessionID != initialSID || client.TargetID != initialTarget {
					t.Fatal(phase, "test lost the original native target/session observer")
				}
				if !tab.mirror.status().Ready {
					time.Sleep(20 * time.Millisecond)
					continue
				}
				awaitReturnFixtureIdle(t, s)
				lease, err := s.QuiesceStorage()
				if err != nil {
					if lease != nil {
						_ = lease.Resume()
					}
					t.Fatal(phase, "quiesce owned recorders before strict validation", err)
				}
				validationErr := s.ValidateReturnPageState()
				resumeErr := lease.Resume()
				if validationErr != nil {
					t.Fatal(phase, "quiesced recorder-only final provenance validation", validationErr)
				}
				if resumeErr != nil {
					t.Fatal(phase, "resume exact-document recorder", resumeErr)
				}
				assertNoPause(phase)
				return *state
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatal(phase, "real parser/timer did not complete before deadline")
		return lifecycleDebuggerDocument{}
	}
	if err := tab.Navigate(FixtureURL); err != nil {
		assertNoPause("first navigation")
		t.Fatal("first navigation", err)
	}
	first := await("first navigation", FixtureURL, "", "navigate")
	if err := call("Page.reload", map[string]any{"ignoreCache": true}, nil); err != nil {
		t.Fatal("native reload", err)
	}
	reloaded := await("reload", FixtureURL, first.Token, "reload")
	if reloaded.Frame != first.Frame || reloaded.Loader == first.Loader {
		t.Fatal("reload did not replace the document in the original native root frame")
	}
	if err := tab.Navigate(otherURL); err != nil {
		assertNoPause("cross-site navigation")
		t.Fatal("cross-site navigation", err)
	}
	cross := await("cross-site navigation", otherURL, reloaded.Token, "navigate")
	if cross.Frame != first.Frame || cross.Loader == reloaded.Loader {
		t.Fatal("cross-site navigation did not commit in the original native root frame")
	}

	if err := call("Tracing.end", map[string]any{}, nil); err != nil {
		t.Fatal("finish native renderer identity trace", err)
	}
	traceActive = false
	var traceResult struct {
		Stream           string `json:"stream"`
		DataLossOccurred bool   `json:"dataLossOccurred"`
		TraceFormat      string `json:"traceFormat"`
		Compression      string `json:"streamCompression"`
	}
	completeBytes := 0
	select {
	case raw, ok := <-complete:
		if !ok {
			t.Fatal("native trace completion subscription closed")
		}
		completeBytes = len(raw)
		if err := json.Unmarshal(raw, &traceResult); err != nil {
			t.Fatal("native trace completion", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("native trace completion timeout")
	}
	t.Logf("native trace completion: stream_present=%t data_loss=%t format=%q compression=%q completion_bytes=%d", traceResult.Stream != "", traceResult.DataLossOccurred, traceResult.TraceFormat, traceResult.Compression, completeBytes)
	if traceResult.Stream == "" {
		t.Fatal("native renderer trace completion has no stream handle")
	}
	trace, err := readLifecycleDebuggerTrace(tab.ctx, client, traceResult.Stream)
	if err != nil {
		t.Fatal("read native renderer identity trace", err)
	}
	if traceResult.DataLossOccurred {
		// Keep the failure while extracting bounded identity diagnostics below.
		t.Errorf("native renderer trace reported data loss; received %d bytes", len(trace))
	}
	var records struct {
		Events []struct {
			Name string          `json:"name"`
			Time float64         `json:"ts"`
			Args json.RawMessage `json:"args"`
		} `json:"traceEvents"`
	}
	if err := json.Unmarshal(trace, &records); err != nil {
		t.Fatal("decode native renderer identity trace", err)
	}
	type commit struct {
		at  float64
		pid int64
		url string
	}
	var commits []commit
	for _, event := range records.Events {
		if event.Name != "FrameCommittedInBrowser" {
			continue
		}
		var args struct {
			Data struct {
				Frame     string `json:"frame"`
				URL       string `json:"url"`
				Parent    string `json:"parent"`
				ProcessID int64  `json:"processId"`
				Outermost bool   `json:"isOutermostMainFrame"`
			} `json:"data"`
		}
		if err := json.Unmarshal(event.Args, &args); err != nil {
			t.Fatal("decode native frame commit", err)
		}
		d := args.Data
		if strings.EqualFold(d.Frame, first.Frame) && d.Parent == "" && d.Outermost &&
			(d.URL == FixtureURL || d.URL == otherURL) {
			if d.ProcessID <= 0 {
				t.Fatal("native commit has no authoritative renderer PID")
			}
			commits = append(commits, commit{event.Time, d.ProcessID, d.URL})
		}
	}
	sort.Slice(commits, func(i, j int) bool { return commits[i].at < commits[j].at })
	var sourceCommits, crossCommits []commit
	for _, c := range commits {
		if c.url == FixtureURL {
			sourceCommits = append(sourceCommits, c)
		} else {
			crossCommits = append(crossCommits, c)
		}
	}
	if len(sourceCommits) < 2 || len(crossCommits) != 1 {
		t.Fatalf("missing exact native navigation/reload/cross-site commit records: %+v", commits)
	}
	old, next := sourceCommits[len(sourceCommits)-1], crossCommits[0]
	if next.at <= old.at || next.pid == old.pid {
		t.Fatalf("cross-site navigation did not prove a native renderer process change: %+v", commits)
	}
	// A synchronous protocol barrier also precedes the final pause assertion.
	if err := call("Page.getFrameTree", map[string]any{}, nil); err != nil {
		t.Fatal(err)
	}
	assertNoPause("final native barrier")
	t.Logf("real HTML+timer debugger statements completed on first load, reload and cross-site navigation; root=%s renderer PID=%d -> %d; no Debugger.paused; recorder provenance intact", first.Frame, old.pid, next.pid)
}

type lifecycleDebuggerDocument struct {
	Token          string `json:"token"`
	URL            string `json:"url"`
	Navigation     string `json:"navigation"`
	RecorderBefore bool   `json:"recorderBefore"`
	FirstBefore    bool   `json:"firstBefore"`
	FirstAfter     bool   `json:"firstAfter"`
	TimerBefore    bool   `json:"timerBefore"`
	TimerAfter     bool   `json:"timerAfter"`
	Frame          string
	Loader         string
}

func readLifecycleDebuggerTrace(parent context.Context, client *chromedp.Target, handle string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(parent, 5*time.Second)
	defer cancel()
	defer func() {
		closeCtx, stop := context.WithTimeout(parent, time.Second)
		defer stop()
		_ = client.Call(closeCtx, "IO.close", map[string]any{"handle": handle}, nil)
	}()
	const limit = 16 * 1024 * 1024
	var all []byte
	for reads := 0; reads < 512; reads++ {
		var result struct {
			Data   string `json:"data"`
			Base64 bool   `json:"base64Encoded"`
			EOF    bool   `json:"eof"`
		}
		if err := client.Call(ctx, "IO.read", map[string]any{"handle": handle, "size": 65536}, &result); err != nil {
			return nil, err
		}
		part := []byte(result.Data)
		if result.Base64 {
			var err error
			part, err = base64.StdEncoding.DecodeString(result.Data)
			if err != nil {
				return nil, err
			}
		}
		if len(part) > limit-len(all) {
			return nil, fmt.Errorf("native trace exceeded %d bytes", limit)
		}
		all = append(all, part...)
		if result.EOF {
			return all, nil
		}
	}
	return nil, fmt.Errorf("native trace did not reach EOF within bounded reads")
}
