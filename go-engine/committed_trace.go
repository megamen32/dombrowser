package engine

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
)

const committedTraceDuration = 10 * time.Second
const committedTraceLimit = 16 * 1024 * 1024

type committedAdmission struct{ ID, Frame, URL, Method string }
type committedAdmissionTuple struct{ Frame, URL, Method string }

func (a committedAdmission) tuple() committedAdmissionTuple {
	return committedAdmissionTuple{a.Frame, a.URL, a.Method}
}

// Native IDs may be absent on browser-owned keepalive requests. In that case
// count conservation uses the exact native frame/URL/method tuple. Distinct
// Fetch jobs and repeated identical requests remain distinct counted entries.
func matchCommittedAdmissions(expected, actual []committedAdmission) error {
	counts := map[committedAdmissionTuple]int{}
	ids := map[committedAdmission]int{}
	for _, a := range expected {
		counts[a.tuple()]++
		ids[a]++
	}
	for _, a := range actual {
		if a.ID == "" {
			continue
		}
		if ids[a] == 0 {
			return errors.New("native request identity disagrees with producer inventory")
		}
		ids[a]--
		counts[a.tuple()]--
	}
	for _, a := range actual {
		if a.ID != "" {
			continue
		}
		if counts[a.tuple()] <= 0 {
			return errors.New("native request multiplicity exceeds producer inventory")
		}
		counts[a.tuple()]--
	}
	for _, count := range counts {
		if count != 0 {
			return errors.New("native request completion inventory is incomplete")
		}
	}
	return nil
}

var committedTraceBufferCounters = []string{"abi_violations", "bytes_overwritten", "chunks_discarded", "chunks_overwritten", "patches_failed", "readaheads_failed", "trace_writer_packet_loss", "sequence_packet_loss", "incremental_sequences_dropped", "data_loss_chunk_corrupted", "data_loss_orphan_continuation", "data_loss_overwrite", "data_loss_read_gap", "data_loss_reassembly_broken_chain", "data_loss_reassembly_gap", "data_loss_smb_full", "data_loss_writer_abort"}

func verifyCommittedTrace(body []byte, markers map[string]string) ([]committedAdmission, error) {
	if len(body) == 0 || len(body) > committedTraceLimit || len(markers) < 2 {
		return nil, errors.New("native trace proof is unavailable")
	}
	var d struct {
		Metadata struct {
			Stats map[string]any `json:"trace_processor_stats"`
		} `json:"metadata"`
		Events []struct {
			Name string `json:"name"`
			Args struct {
				Data struct {
					ID      string `json:"requestId"`
					Frame   string `json:"frame"`
					URL     string `json:"url"`
					Method  string `json:"requestMethod"`
					Message string `json:"message"`
				} `json:"data"`
			} `json:"args"`
		} `json:"traceEvents"`
	}
	if err := json.Unmarshal(body, &d); err != nil {
		return nil, err
	}
	stat := func(key string) (float64, error) {
		v, ok := d.Metadata.Stats[key].(float64)
		if !ok {
			return 0, fmt.Errorf("native trace statistic %s is missing", key)
		}
		return v, nil
	}
	// Perfetto's service-wide discarded chunks include late writes to prior traces.
	// Check this trace's buffer counters below, including chunks_discarded.
	want := map[string]float64{"traced_final_flush_succeeded": 1, "traced_final_flush_failed": 0, "traced_flushes_failed": 0, "traced_total_buffers": 1}
	for key, value := range want {
		actual, err := stat(key)
		if err != nil {
			return nil, err
		}
		if actual != value {
			return nil, fmt.Errorf("native trace statistic %s is not affirmative", key)
		}
	}
	requested, err := stat("traced_flushes_requested")
	if err != nil {
		return nil, err
	}
	succeeded, err := stat("traced_flushes_succeeded")
	if err != nil {
		return nil, err
	}
	if requested < 1 || requested != succeeded {
		return nil, errors.New("native final flush did not acknowledge every producer")
	}
	buffers, ok := d.Metadata.Stats["traced_buf"].([]any)
	if !ok || len(buffers) != 1 {
		return nil, errors.New("native trace buffer accounting is missing")
	}
	buffer, ok := buffers[0].(map[string]any)
	if !ok {
		return nil, errors.New("native trace buffer is malformed")
	}
	if size, ok := buffer["buffer_size"].(float64); !ok || size != 8388608 {
		return nil, errors.New("native trace buffer configuration changed")
	}
	for _, key := range committedTraceBufferCounters {
		value, ok := buffer[key].(float64)
		if !ok || value != 0 {
			return nil, fmt.Errorf("native trace loss counter %s is missing or nonzero", key)
		}
	}
	// New native loss counters must not silently become acceptable merely because
	// the current parser did not know their exact indexed placement.
	var check func(string, any) error
	check = func(path string, value any) error {
		switch v := value.(type) {
		case map[string]any:
			for key, x := range v {
				if err := check(path+"."+key, x); err != nil {
					return err
				}
			}
		case []any:
			for _, x := range v {
				if err := check(path, x); err != nil {
					return err
				}
			}
		case float64:
			if v > 0 && (strings.Contains(path, "data_loss") || strings.Contains(path, "packet_loss") || strings.Contains(path, "sequences_dropped")) {
				return fmt.Errorf("native trace reports loss at %s", path)
			}
		}
		return nil
	}
	if err = check("stats", d.Metadata.Stats); err != nil {
		return nil, err
	}
	frames := map[string]bool{}
	observed := map[string]int{}
	var admissions []committedAdmission
	seenRequests := map[string]string{}
	for _, frame := range markers {
		if frame == "" {
			return nil, errors.New("native source marker has no frame")
		}
		frames[frame] = true
	}
	for _, event := range d.Events {
		data := event.Args.Data
		if frame, exists := markers[data.Message]; exists {
			if event.Name != "TimeStamp" || data.Frame != frame {
				return nil, errors.New("native source marker identity changed")
			}
			observed[data.Message]++
		}
		if event.Name == "ResourceSendRequest" && frames[data.Frame] {
			if data.ID == "" || data.URL == "" || data.Method == "" {
				return nil, errors.New("native producer request identity is incomplete")
			}
			// Native redirects retain InspectorId (ResourceRequest::CreateRedirectRequest).
			// One producer ID denotes one independently initiated request; later redirect
			// events must not inflate the count of independent same-URL requests.
			if frame, seen := seenRequests[data.ID]; seen {
				if frame != data.Frame {
					return nil, errors.New("native request chain changed source frame")
				}
				continue
			}
			seenRequests[data.ID] = data.Frame
			admissions = append(admissions, committedAdmission{data.ID, data.Frame, data.URL, data.Method})
		}
	}
	for marker := range markers {
		if observed[marker] != 1 {
			return nil, errors.New("native source or retirement marker is missing or repeated")
		}
	}
	return admissions, nil
}

// These are the pinned native Perfetto TraceConfig/DataSourceConfig/ChromeConfig
// field numbers. Chrome converts its legacy category configuration to track_event.
func committedTraceConfig() string {
	varint := func(v uint64) []byte {
		var out []byte
		for v >= 128 {
			out = append(out, byte(v)|128)
			v >>= 7
		}
		return append(out, byte(v))
	}
	number := func(field, value uint64) []byte { return append(varint(field<<3), varint(value)...) }
	bytes := func(field uint64, value []byte) []byte {
		out := varint(field<<3 | 2)
		out = append(out, varint(uint64(len(value)))...)
		return append(out, value...)
	}
	buffer := append(number(1, 8192), number(4, 2)...)
	chrome := bytes(1, []byte(`{"record_mode":"record-until-full","included_categories":["devtools.timeline"],"excluded_categories":["*"]}`))
	chrome = append(chrome, number(3, 1)...)
	source := bytes(1, []byte("org.chromium.trace_event"))
	source = append(source, number(2, 0)...)
	source = append(source, bytes(101, chrome)...)
	config := bytes(1, buffer)
	config = append(config, bytes(2, bytes(1, source))...)
	config = append(config, number(3, uint64(committedTraceDuration/time.Millisecond))...)
	return base64.StdEncoding.EncodeToString(config)
}

type committedTrace struct {
	n                                          *committedNetwork
	mu                                         sync.Mutex
	complete                                   chan struct{}
	completed                                  bool
	stream                                     string
	streamErr                                  error
	markers                                    map[string]string
	nonce                                      string
	startedBefore, startedAfter, retirementAck time.Time
	started, ended, verified                   bool
	cutoff                                     uint64
	digest                                     string
	expected                                   []committedAdmission
	err                                        error
	endOnce                                    sync.Once
	endErr                                     error
	collectOnce                                sync.Once
	collected                                  chan struct{}
	body                                       []byte
	collectErr                                 error
}

func (t *committedTrace) observe(raw []byte) {
	var event struct {
		Stream string `json:"stream"`
		Loss   *bool  `json:"dataLossOccurred"`
	}
	err := json.Unmarshal(raw, &event)
	t.mu.Lock()
	if t.completed {
		t.mu.Unlock()
		return
	}
	if err != nil || event.Loss == nil || *event.Loss || event.Stream == "" {
		t.streamErr = errors.New("native trace completion is incomplete or lost data")
	}
	t.stream = event.Stream
	t.completed = true
	close(t.complete)
	t.mu.Unlock()
	t.release()
	go t.collectNativeStream()
}
func (t *committedTrace) release() {
	e := t.n.session.engine
	e.traceMu.Lock()
	if e.committedTrace == t {
		e.committedTrace = nil
	}
	e.traceMu.Unlock()
}
func (n *committedNetwork) beginTrace(q *StorageQuiescence) (*committedTrace, error) {
	if err := n.preparePrefix(q); err != nil {
		return nil, err
	}
	t := &committedTrace{n: n, complete: make(chan struct{}), collected: make(chan struct{}), markers: map[string]string{}}
	token := make([]byte, 24)
	if _, err := rand.Read(token); err != nil {
		return nil, err
	}
	t.nonce = hex.EncodeToString(token)
	if err := n.session.engine.acquireCommittedTrace(t); err != nil {
		return nil, err
	}
	n.mu.Lock()
	t.cutoff = n.nextAdmission
	n.trace = t
	n.mu.Unlock()
	ctx, cancel := context.WithTimeout(n.session.root, timeout)
	defer cancel()
	t.startedBefore = time.Now()
	err := n.control.Call(ctx, "Tracing.start", map[string]any{"transferMode": "ReturnAsStream", "streamFormat": "json", "streamCompression": "none", "perfettoConfig": committedTraceConfig()}, nil)
	t.startedAfter = time.Now()
	if err != nil {
		t.err = fmt.Errorf("native trace start outcome is pending: %w", err)
		return t, t.err
	}
	t.started = true
	go t.expireOwnedTrace()
	for _, leased := range q.tabs {
		docs, err := leased.tab.returnStateDocuments()
		if err != nil {
			t.err = err
			return t, err
		}
		for _, d := range docs {
			call, done := context.WithTimeout(d.target.ctx, timeout)
			world, err := cdp.Call(call, d.target.client, page.CreateIsolatedWorld, page.CreateIsolatedWorldParams{FrameID: d.id, WorldName: "DOMBrowser committed trace " + t.nonce})
			if err != nil {
				done()
				t.err = err
				return t, err
			}
			marker := "source:" + t.nonce + ":" + string(d.id) + ":" + d.unique
			encoded, _ := json.Marshal(marker)
			yes := true
			result, err := cdp.Call(call, d.target.client, runtime.Evaluate, runtime.EvaluateParams{ContextID: world.ExecutionContextID, Expression: "console.timeStamp(" + string(encoded) + ")", ReturnByValue: &yes})
			done()
			if err != nil || result.ExceptionDetails != nil || !leased.tab.frameCurrent(d) {
				t.err = errors.Join(err, errors.New("native trace source marker is uncertain"))
				return t, t.err
			}
			t.markers[marker] = string(d.id)
		}
	}
	if len(t.markers) == 0 || !time.Now().Before(t.startedBefore.Add(committedTraceDuration)) {
		t.err = errors.New("native source tracing budget expired before retirement")
		return t, t.err
	}
	return t, nil
}
func (t *committedTrace) markRetired(r *CommittedRetirement) error {
	if t == nil || !t.started {
		return errors.New("native source trace was not started")
	}
	if t.err != nil {
		return t.err
	}
	if !t.retirementAck.IsZero() {
		return nil
	}
	carrier, detach := chromedp.NewContext(t.n.session.root, chromedp.WithTargetID(r.target), chromedp.WithDetachOnCancel())
	defer detach()
	if err := chromedp.Do(carrier); err != nil {
		t.err = err
		return err
	}
	ctx, cancel := context.WithTimeout(carrier, timeout)
	defer cancel()
	client := chromedp.FromContext(carrier).Target
	tree, err := cdp.Call(ctx, client, page.GetFrameTree, cdp.Empty{})
	if err != nil || tree.FrameTree == nil || tree.FrameTree.Frame == nil || tree.FrameTree.Frame.ID != cdp.FrameID(r.target) || tree.FrameTree.Frame.LoaderID != r.carrier || tree.FrameTree.Frame.URL != "about:blank" || len(tree.FrameTree.ChildFrames) > 0 {
		t.err = errors.Join(err, errors.New("native retirement carrier identity changed"))
		return t.err
	}
	marker := "retired:" + t.nonce
	encoded, _ := json.Marshal(marker)
	yes := true
	result, err := cdp.Call(ctx, client, runtime.Evaluate, runtime.EvaluateParams{Expression: "console.timeStamp(" + string(encoded) + ")", ReturnByValue: &yes})
	ack := time.Now()
	if err != nil || result.ExceptionDetails != nil || !ack.Before(t.startedBefore.Add(committedTraceDuration)) {
		t.err = errors.Join(err, errors.New("native retirement was not acknowledged before the earliest possible final flush"))
		return t.err
	}
	t.markers[marker] = string(r.target)
	t.retirementAck = ack
	return nil
}
func (t *committedTrace) finish() error {
	if t == nil {
		return errors.New("native trace proof is missing")
	}
	if t.err != nil {
		return t.err
	}
	if t.verified {
		return nil
	}
	if t.retirementAck.IsZero() {
		return errors.New("native source retirement has not been traced")
	}
	ctx, cancel := context.WithTimeout(t.n.session.root, 35*time.Second)
	defer cancel()
	if remaining := time.Until(t.startedAfter.Add(committedTraceDuration + time.Second)); remaining > 0 {
		select {
		case <-time.After(remaining):
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	t.endNative()
	t.mu.Lock()
	endErr, completed := t.endErr, t.completed
	t.mu.Unlock()
	if endErr != nil && !completed {
		return fmt.Errorf("native trace collection outcome is pending: %w", endErr)
	}
	select {
	case <-t.complete:
	case <-ctx.Done():
		return ctx.Err()
	}
	t.collectNativeStream()
	t.mu.Lock()
	body, err := t.body, t.collectErr
	t.mu.Unlock()
	if err != nil {
		t.err = err
		return err
	}

	expected, err := verifyCommittedTrace(body, t.markers)
	if err != nil {
		t.err = err
		return err
	}
	// Trace collection closes producer admissions; browser Fetch may still be
	// delivering already admitted requests. Such tails remain retryable pending.
	t.expected = expected
	digest := sha256.Sum256(body)
	t.digest = hex.EncodeToString(digest[:])
	t.verified = true
	return nil
}

func (e *Engine) acquireCommittedTrace(t *committedTrace) error {
	e.traceMu.Lock()
	defer e.traceMu.Unlock()
	if previous := e.committedTrace; previous != nil && previous.n.session.root.Err() == nil {
		return errors.New("native transfer trace is already owned by another operation")
	}
	e.committedTrace = t
	return nil
}

// A confirmed owner sends End once. Only its actual native completion, or loss
// of the entire browser generation, releases global ownership.
func (t *committedTrace) endNative() {
	t.endOnce.Do(func() {
		ctx, cancel := context.WithTimeout(t.n.session.root, timeout)
		defer cancel()
		err := t.n.control.Call(ctx, "Tracing.end", map[string]any{}, nil)
		t.mu.Lock()
		t.endErr = err
		t.mu.Unlock()
	})
}
func (t *committedTrace) expireOwnedTrace() {
	delay := time.Until(t.startedAfter.Add(committedTraceDuration + time.Second))
	if delay > 0 {
		timer := time.NewTimer(delay)
		defer timer.Stop()
		select {
		case <-timer.C:
		case <-t.n.session.root.Done():
			t.release()
			return
		}
	}
	t.endNative()
}

// Collection is independent of transfer success. An early marker failure keeps
// the source/journal, but cannot leave a finished native stream or trace owner
// allocated indefinitely. Body/error publication is serialized by collectOnce.
func (t *committedTrace) collectNativeStream() {
	t.collectOnce.Do(func() {
		t.mu.Lock()
		handle, err := t.stream, t.streamErr
		t.mu.Unlock()
		var body []byte
		defer func() {
			if handle != "" {
				closeCtx, done := context.WithTimeout(t.n.session.root, timeout)
				closeErr := t.n.control.Call(closeCtx, "IO.close", map[string]any{"handle": handle}, nil)
				done()
				err = errors.Join(err, closeErr)
			}
			t.mu.Lock()
			if err == nil {
				t.body = body
			}
			t.collectErr = err
			t.mu.Unlock()
			close(t.collected)
		}()
		if err != nil {
			return
		}
		ctx, cancel := context.WithTimeout(t.n.session.root, 20*time.Second)
		defer cancel()
		for {
			var part struct {
				Data   string `json:"data"`
				EOF    bool   `json:"eof"`
				Base64 bool   `json:"base64Encoded"`
			}
			if err = t.n.control.Call(ctx, "IO.read", map[string]any{"handle": handle, "size": 131072}, &part); err != nil {
				return
			}
			chunk := []byte(part.Data)
			if part.Base64 {
				chunk, err = base64.StdEncoding.DecodeString(part.Data)
				if err != nil {
					return
				}
			}
			body = append(body, chunk...)
			if len(body) > committedTraceLimit {
				err = errors.New("native trace proof exceeded its bounded capacity")
				return
			}
			if part.EOF {
				return
			}
		}
	})
}
func (t *committedTrace) cleanup() {
	if t == nil || !t.started {
		return
	}
	t.endNative()
	ctx, cancel := context.WithTimeout(t.n.session.root, timeout)
	defer cancel()
	select {
	case <-t.complete:
	case <-ctx.Done():
		return
	}
	t.collectNativeStream()
}
