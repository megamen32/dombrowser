package engine

import (
	"encoding/json"
	"testing"
)

func committedTraceTestPayload(t *testing.T) (map[string]any, map[string]string) {
	t.Helper()
	buffer := map[string]any{"buffer_size": 8388608.0}
	for _, key := range []string{"abi_violations", "bytes_overwritten", "chunks_discarded", "chunks_overwritten", "patches_failed", "readaheads_failed", "trace_writer_packet_loss", "sequence_packet_loss", "incremental_sequences_dropped", "data_loss_chunk_corrupted", "data_loss_orphan_continuation", "data_loss_overwrite", "data_loss_read_gap", "data_loss_reassembly_broken_chain", "data_loss_reassembly_gap", "data_loss_smb_full", "data_loss_writer_abort"} {
		buffer[key] = 0.0
	}
	stats := map[string]any{"traced_final_flush_succeeded": 1.0, "traced_final_flush_failed": 0.0, "traced_flushes_requested": 1.0, "traced_flushes_succeeded": 1.0, "traced_flushes_failed": 0.0, "traced_chunks_discarded": 0.0, "traced_patches_discarded": 0.0, "traced_total_buffers": 1.0, "traced_buf": []any{buffer}}
	markers := map[string]string{"source-proof": "frame", "carrier-proof": "frame"}
	events := []any{}
	for message, frame := range markers {
		events = append(events, map[string]any{"name": "TimeStamp", "args": map[string]any{"data": map[string]any{"frame": frame, "message": message}}})
	}
	events = append(events, map[string]any{"name": "ResourceSendRequest", "args": map[string]any{"data": map[string]any{"frame": "frame", "requestId": "native-1", "url": "https://fixture.invalid/tail", "requestMethod": "GET"}}})
	return map[string]any{"metadata": map[string]any{"trace_processor_stats": stats}, "traceEvents": events}, markers
}
func TestRetiredStoragePairs(t *testing.T) {
	for _, text := range []string{`null`, `[[]]`, `[["key",null]]`, `[["key","value"]]`, `[]`} {
		var pairs [][]json.RawMessage
		if err := json.Unmarshal([]byte(text), &pairs); err != nil {
			t.Fatal(err)
		}
		_, err := decodeSessionEntries(pairs)
		if (err == nil) != (text == `[["key","value"]]` || text == `[]`) {
			t.Fatal(text, err)
		}
	}
}
func TestCommittedTraceRequiresAffirmativeReceipts(t *testing.T) {
	cases := []struct {
		name   string
		change func(map[string]any)
	}{
		{"native_positive", func(map[string]any) {}},
		{"prior_trace_discards", func(d map[string]any) {
			d["metadata"].(map[string]any)["trace_processor_stats"].(map[string]any)["traced_chunks_discarded"] = 3.0
		}},
		{"current_buffer_discards", func(d map[string]any) {
			d["metadata"].(map[string]any)["trace_processor_stats"].(map[string]any)["traced_buf"].([]any)[0].(map[string]any)["chunks_discarded"] = 1.0
		}},
		{"missing_final_flush", func(d map[string]any) {
			delete(d["metadata"].(map[string]any)["trace_processor_stats"].(map[string]any), "traced_final_flush_succeeded")
		}},
		{"zero_final_flush", func(d map[string]any) {
			d["metadata"].(map[string]any)["trace_processor_stats"].(map[string]any)["traced_final_flush_succeeded"] = 0.0
		}},
		{"missing_marker", func(d map[string]any) { d["traceEvents"] = d["traceEvents"].([]any)[1:] }},
		{"wrong_frame_marker", func(d map[string]any) {
			d["traceEvents"].([]any)[0].(map[string]any)["args"].(map[string]any)["data"].(map[string]any)["frame"] = "other"
		}},
		{"duplicate_marker", func(d map[string]any) { e := d["traceEvents"].([]any); d["traceEvents"] = append(e, e[0]) }},
		{"buffer_loss", func(d map[string]any) {
			d["metadata"].(map[string]any)["trace_processor_stats"].(map[string]any)["traced_buf"].([]any)[0].(map[string]any)["sequence_packet_loss"] = 1.0
		}},
		{"missing_loss_counter", func(d map[string]any) {
			delete(d["metadata"].(map[string]any)["trace_processor_stats"].(map[string]any)["traced_buf"].([]any)[0].(map[string]any), "sequence_packet_loss")
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			d, markers := committedTraceTestPayload(t)
			tc.change(d)
			raw, _ := json.Marshal(d)
			got, err := verifyCommittedTrace(raw, markers)
			if tc.name == "native_positive" || tc.name == "prior_trace_discards" {
				if err != nil || len(got) != 1 {
					t.Fatalf("actual affirmative receipt rejected: %v %+v", err, got)
				}
			} else if err == nil {
				t.Fatal("incomplete trace accepted")
			}
		})
	}
}
func TestCommittedTraceConservesDuplicateNativeAdmissions(t *testing.T) {
	a := committedAdmission{Frame: "frame", ID: "one", URL: "https://fixture.invalid/repeated", Method: "POST"}
	b := a
	b.ID = "two"
	empty := a
	empty.ID = ""
	if err := matchCommittedAdmissions([]committedAdmission{a, b}, []committedAdmission{a, empty}); err != nil {
		t.Fatal(err)
	}
	for _, actual := range [][]committedAdmission{{empty}, {empty, empty, empty}, {a, a}} {
		if err := matchCommittedAdmissions([]committedAdmission{a, b}, actual); err == nil {
			t.Fatal("native request identity/count mismatch accepted", actual)
		}
	}
	bad := empty
	bad.Method = "GET"
	if err := matchCommittedAdmissions([]committedAdmission{a, b}, []committedAdmission{a, bad}); err == nil {
		t.Fatal("HTTP method mismatch accepted")
	}
	redirected := a
	redirected.URL = "https://fixture.invalid/redirected"
	if err := matchCommittedAdmissions([]committedAdmission{a, redirected}, []committedAdmission{a, redirected}); err != nil {
		t.Fatal("distinct redirect hops lost", err)
	}
}
