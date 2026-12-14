package main

import (
	"reflect"
	"strings"
	"testing"
)

func modeTestEnv(values map[string]string) func(string) (string, bool) {
	return func(key string) (string, bool) { value, ok := values[key]; return value, ok }
}

func TestDisplayModesPolicyParsing(t *testing.T) {
	for _, tc := range []struct {
		name    string
		env     map[string]string
		want    []string
		initial string
		bad     bool
	}{
		{"legacy_defaults", nil, []string{"scramjet", "dom", "pixels"}, "dom", false},
		{"production", map[string]string{"DOMBROWSER_ENABLE_SCRAMJET": "false"}, []string{"dom", "pixels"}, "dom", false},
		{"screen_only", map[string]string{"DOMBROWSER_ENABLE_SCRAMJET": "0", "DOMBROWSER_ENABLE_DOM": "0", "DOMBROWSER_ENABLE_SCREEN": "1"}, []string{"pixels"}, "pixels", false},
		{"dom_only", map[string]string{"DOMBROWSER_ENABLE_SCRAMJET": "false", "DOMBROWSER_ENABLE_SCREEN": "false"}, []string{"dom"}, "dom", false},
		{"local_only", map[string]string{"DOMBROWSER_ENABLE_DOM": "false", "DOMBROWSER_ENABLE_SCREEN": "false"}, []string{"scramjet"}, "", false},
		{"trim_case", map[string]string{"DOMBROWSER_ENABLE_SCRAMJET": "  FALSE\t", "DOMBROWSER_ENABLE_DOM": "TrUe", "DOMBROWSER_ENABLE_SCREEN": " 0 "}, []string{"dom"}, "dom", false},
		{"empty", map[string]string{"DOMBROWSER_ENABLE_DOM": ""}, nil, "", true},
		{"malformed", map[string]string{"DOMBROWSER_ENABLE_SCREEN": "yes"}, nil, "", true},
		{"extra_numeric", map[string]string{"DOMBROWSER_ENABLE_DOM": "2"}, nil, "", true},
		{"single_letter", map[string]string{"DOMBROWSER_ENABLE_DOM": "t"}, nil, "", true},
		{"all_disabled", map[string]string{"DOMBROWSER_ENABLE_SCRAMJET": "false", "DOMBROWSER_ENABLE_DOM": "false", "DOMBROWSER_ENABLE_SCREEN": "false"}, nil, "", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			modes, err := displayModesFromEnv(modeTestEnv(tc.env))
			if tc.bad {
				if err == nil {
					t.Fatal("invalid mode configuration was accepted")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if got := modes.allowedModes(); !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("allowedModes=%v, want %v", got, tc.want)
			}
			mode, err := modes.nativeMode("")
			if tc.initial == "" {
				if err == nil {
					t.Fatal("Local-only policy allocated a native display")
				}
				return
			}
			if err != nil || mode != tc.initial {
				t.Fatalf("initial=%q, err=%v, want %q", mode, err, tc.initial)
			}
		})
	}
}

func TestDisplayModesExplicitSelectionAndFallback(t *testing.T) {
	for _, tc := range []struct {
		name      string
		env       map[string]string
		requested string
	}{
		{"disabled_dom", map[string]string{"DOMBROWSER_ENABLE_DOM": "false"}, "dom"},
		{"disabled_screen", map[string]string{"DOMBROWSER_ENABLE_SCREEN": "false"}, "pixels"},
		{"local_is_not_native", nil, "scramjet"},
		{"unknown_mode", nil, "screen"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			modes, err := displayModesFromEnv(modeTestEnv(tc.env))
			if err != nil {
				t.Fatal(err)
			}
			if mode, err := modes.nativeMode(tc.requested); err == nil {
				t.Fatalf("forbidden native selection accepted as %q", mode)
			}
		})
	}
	for _, tc := range []struct {
		name                     string
		dom, screen              bool
		forced, ready, want, bad bool
	}{
		{"ready_dom", true, true, false, true, false, false},
		{"manual_screen", true, true, true, true, true, false},
		{"automatic_screen", true, true, false, false, true, false},
		{"dom_only_ready", true, false, false, true, false, false},
		{"dom_only_no_silent_screen", true, false, false, false, false, true},
		{"dom_only_reject_forced_screen", true, false, true, true, false, true},
		{"screen_only_even_without_old_force_bit", false, true, false, true, true, false},
		{"local_only_no_native_frame", false, false, false, true, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			boolText := func(v bool) string {
				if v {
					return "true"
				}
				return "false"
			}
			modes, err := displayModesFromEnv(modeTestEnv(map[string]string{"DOMBROWSER_ENABLE_DOM": boolText(tc.dom), "DOMBROWSER_ENABLE_SCREEN": boolText(tc.screen)}))
			if err != nil {
				t.Fatal(err)
			}
			got, err := modes.fullPixels(tc.forced, tc.ready)
			if (err != nil) != tc.bad || err == nil && got != tc.want {
				t.Fatalf("fullPixels=%v, err=%v; want %v, error=%v", got, err, tc.want, tc.bad)
			}
		})
	}
}

func TestDisplayModesLegacyNilAndIndependentMetadata(t *testing.T) {
	var modes *displayModes
	first := modes.allowedModes()
	first[0] = "changed"
	if got := modes.allowedModes(); !reflect.DeepEqual(got, []string{"scramjet", "dom", "pixels"}) {
		t.Fatal(got)
	}
	if mode, err := modes.nativeMode(""); err != nil || mode != "dom" {
		t.Fatalf("nil mode=%q err=%v", mode, err)
	}
}

func TestServerOpenFieldsRejectTransferProtocol(t *testing.T) {
	id := `"open_operation_id":"op-1796900000000-12345678-1234-1234-1234-123456789abc"`
	for _, tc := range []struct {
		name, operation, body string
		valid                 bool
	}{
		{"blank_direct_open", "open-server", `{` + id + `}`, true},
		{"screen_direct_open", "open-server", `{` + id + `,"url":"about:blank","mode":"pixels"}`, true},
		{"exact_status", "open-server-status", `{` + id + `}`, true},
		{"exact_abort", "abort-server-open", `{` + id + `}`, true},
		{"missing_id", "open-server", `{}`, false},
		{"legacy_untimed_id", "open-server", `{"open_operation_id":"legacy-open-identity"}`, false},
		{"wrong_url_type", "open-server", `{` + id + `,"url":123}`, false},
		{"wrong_mode_type", "open-server", `{` + id + `,"mode":false}`, false},
		{"no_storage_scope", "open-server", `{` + id + `,"storage_scope":""}`, false},
		{"no_source_instance", "open-server", `{` + id + `,"source_instance":""}`, false},
		{"no_owner_digest", "open-server", `{` + id + `,"owner_capability_digest":""}`, false},
		{"no_activation", "open-server", `{` + id + `,"deferredActivationVersion":0}`, false},
		{"no_snapshot", "open-server", `{` + id + `,"storageState":null}`, false},
		{"no_mode_on_status", "open-server-status", `{` + id + `,"mode":"dom"}`, false},
		{"not_object", "open-server", `[]`, false},
		{"not_null", "open-server", `null`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := validateServerOpenFields(tc.operation, []byte(tc.body))
			if (err == nil) != tc.valid {
				t.Fatalf("valid=%v, err=%v, body=%s", tc.valid, err, tc.body)
			}
			if err != nil && strings.Contains(err.Error(), "1796900000000") {
				t.Fatal("validation error exposed operation identity")
			}
		})
	}
}
