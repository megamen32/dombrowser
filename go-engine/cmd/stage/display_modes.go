package main

import (
	"errors"
	"fmt"
	"strings"
)

// nil preserves the defaults of embedded library users and existing fixtures.
// The executable always parses its explicit environment before serving traffic.
type displayModes struct{ scramjet, dom, screen bool }

func displayModesFromEnv(lookup func(string) (string, bool)) (*displayModes, error) {
	m := &displayModes{true, true, true}
	for _, entry := range []struct {
		name  string
		value *bool
	}{
		{"DOMBROWSER_ENABLE_SCRAMJET", &m.scramjet},
		{"DOMBROWSER_ENABLE_DOM", &m.dom},
		{"DOMBROWSER_ENABLE_SCREEN", &m.screen},
	} {
		text, present := lookup(entry.name)
		if !present {
			continue
		}
		switch strings.ToLower(strings.TrimSpace(text)) {
		case "true", "1":
			*entry.value = true
		case "false", "0":
			*entry.value = false
		default:
			return nil, fmt.Errorf("%s must be true, false, 1, or 0", entry.name)
		}
	}
	if !m.scramjet && !m.dom && !m.screen {
		return nil, errors.New("at least one browser mode must be enabled")
	}
	return m, nil
}

func (m *displayModes) enabled(mode string) bool {
	switch mode {
	case "scramjet":
		return m == nil || m.scramjet
	case "dom":
		return m == nil || m.dom
	case "pixels":
		return m == nil || m.screen
	default:
		return false
	}
}

func (m *displayModes) allowedModes() []string {
	out := []string{}
	for _, mode := range []string{"scramjet", "dom", "pixels"} {
		if m.enabled(mode) {
			out = append(out, mode)
		}
	}
	return out
}

func (m *displayModes) nativeMode(requested string) (string, error) {
	if requested == "" {
		for _, mode := range []string{"dom", "pixels"} {
			if m.enabled(mode) {
				return mode, nil
			}
		}
		return "", errors.New("all server display modes are disabled")
	}
	if requested != "dom" && requested != "pixels" {
		return "", errors.New("invalid server display mode")
	}
	if !m.enabled(requested) {
		return "", fmt.Errorf("%s display mode is disabled", requested)
	}
	return requested, nil
}

func (m *displayModes) fullPixels(forced, domReady bool) (bool, error) {
	if forced || !m.enabled("dom") {
		if !m.enabled("pixels") {
			return false, errors.New("Screen display mode is disabled")
		}
		return true, nil
	}
	if domReady {
		return false, nil
	}
	if !m.enabled("pixels") {
		return false, errors.New("DOM display is not ready and Screen mode is disabled")
	}
	return true, nil
}

func (st *session) allowedModes() []string {
	allowed := st.modes.allowedModes()
	if st.handoff || st.localEligible {
		return allowed
	}
	out := []string{}
	for _, mode := range allowed {
		if mode != "scramjet" {
			out = append(out, mode)
		}
	}
	return out
}
