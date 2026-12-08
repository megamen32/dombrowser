package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
)

type nativeMediaReady struct {
	generation uint64
	src        string
}

// The executable helper is shared with the existing Node engine at build time.
func WithMediaControl(source []byte) Option {
	return func(e *Engine) error {
		if len(source) == 0 || len(source) > 32768 {
			return errors.New("invalid native media helper")
		}
		e.mediaControlSource = string(source)
		return nil
	}
}
func WithNativeMedia(enabled bool) Option {
	return func(e *Engine) error { e.nativeMedia = enabled; return nil }
}
func (e *Engine) NativeMediaEnabled() bool {
	return e.nativeMedia && e.mediaControlSource != "" && len(e.rewriteSource) > 0 && e.resourceOrigin != ""
}

type MediaAction struct {
	Operation          string
	URL                string
	Time, Rate, Volume *float64
	Muted              *bool
}
type MediaState struct {
	Native       bool    `json:"native"`
	Paused       bool    `json:"paused"`
	CurrentTime  float64 `json:"currentTime"`
	PlaybackRate float64 `json:"playbackRate"`
	Volume       float64 `json:"volume"`
	Muted        bool    `json:"muted"`
}

func validateMediaAction(a MediaAction) error {
	finite := func(v *float64, lo, hi float64) bool {
		return v != nil && !math.IsNaN(*v) && !math.IsInf(*v, 0) && *v >= lo && *v <= hi
	}
	switch a.Operation {
	case "ready", "fallback", "play", "pause":
	case "seek":
		if !finite(a.Time, 0, 1e9) {
			return errors.New("invalid media time")
		}
	case "rate":
		if !finite(a.Rate, .25, 4) {
			return errors.New("invalid media rate")
		}
	case "volume":
		if !finite(a.Volume, 0, 1) || a.Muted == nil {
			return errors.New("invalid media volume")
		}
	default:
		return errors.New("invalid media operation")
	}
	if len(a.URL) > 32768 {
		return errors.New("invalid media URL")
	}
	return nil
}

// Called while the owning session lock is held, like graphical capture.
func (t *Tab) readyNativeMedia(generation uint64) [][2]any {
	result := make([][2]any, 0, len(t.nativeMedia))
	for id, v := range t.nativeMedia {
		if v.generation == generation {
			result = append(result, [2]any{id, v.src})
		} else {
			delete(t.nativeMedia, id)
		}
	}
	return result
}
func (t *Tab) ResetNativeMedia() {
	t.session.mu.Lock()
	t.nativeMedia = nil
	t.session.mu.Unlock()
}

// Media actions target the source element. rrweb remains authoritative for
// playback state. Upstream addresses are never returned in acknowledgements.
func (t *Tab) MediaAction(id int64, sourceGeneration uint64, action MediaAction) (MediaState, error) {
	var out MediaState
	if id <= 0 || id > 2147483647 {
		return out, errors.New("invalid media element")
	}
	if err := validateMediaAction(action); err != nil {
		return out, err
	}
	e := t.session.engine
	if !e.NativeMediaEnabled() || t.resourceToken == "" {
		return out, errors.New("native media is not enabled")
	}
	if t.MirrorGeneration() != sourceGeneration {
		return out, errors.New("stale media generation")
	}
	if action.Operation == "fallback" {
		err := t.withTab(func() error {
			if t.MirrorGeneration() != sourceGeneration {
				return errors.New("stale media generation")
			}
			delete(t.nativeMedia, id)
			return nil
		})
		return out, err
	}
	frameID, localID, err := t.resolveMirrorNode(id)
	if err != nil {
		return out, err
	}
	err = t.withNativeTarget(frameID, func(ctx context.Context, c *chromedp.Target) error {
		if t.MirrorGeneration() != sourceGeneration {
			return errors.New("stale media generation")
		}
		args, _ := json.Marshal(map[string]any{"id": localID, "op": action.Operation, "time": action.Time, "rate": action.Rate, "volume": action.Volume, "muted": action.Muted})
		var src string
		err := func() error {
			yes := true
			result, err := cdp.Call(ctx, c, runtime.Evaluate, runtime.EvaluateParams{Expression: "(" + e.mediaControlSource + ")({..." + string(args) + ",node:" + fmt.Sprintf(mirrorNodeExpression, localID) + "})", ContextID: nativeExecutionContext(ctx), AwaitPromise: &yes, ReturnByValue: &yes, UserGesture: &yes, Timeout: 5000})
			if err != nil {
				return err
			}
			if result.ExceptionDetails != nil || result.Result == nil {
				return errors.New("media element unavailable")
			}
			var state struct {
				MediaState
				Src string `json:"src"`
			}
			if err = json.Unmarshal(result.Result.Value, &state); err != nil {
				return errors.New("invalid media state")
			}
			out = state.MediaState
			src = state.Src
			return nil
		}()
		if err != nil {
			return err
		}
		if t.MirrorGeneration() != sourceGeneration {
			return errors.New("stale media generation")
		}
		if parseResourceURL(src, "") == nil || !t.session.AllowsURL(src) {
			out.Native = false
		}
		if action.Operation == "ready" {
			if !out.Native || action.URL != resourceURL(t.resourcePrefix(), src) {
				out.Native = false
				delete(t.nativeMedia, id)
				return nil
			}
			if t.nativeMedia == nil {
				t.nativeMedia = map[int64]nativeMediaReady{}
			}
			if len(t.nativeMedia) >= 128 {
				if _, exists := t.nativeMedia[id]; !exists {
					out.Native = false
					return nil
				}
			}
			t.nativeMedia[id] = nativeMediaReady{generation: sourceGeneration, src: src}
		}
		return nil
	})
	return out, err
}
