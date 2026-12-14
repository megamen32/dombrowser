package engine

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

// The extension's signing key is stable across releases; its worker filename is not.
const bezBrowserOrigin = "chrome-extension://gobhoocjlpfamhhjpnckaclmedbidoha/"

func bezBrowserLoaded(infos []*target.Info) bool {
	for _, info := range infos {
		if info != nil && info.Type == "service_worker" && strings.HasPrefix(info.URL, bezBrowserOrigin) {
			return true
		}
	}
	return false
}

func waitBezBrowser(root context.Context) error {
	ctx, cancel := context.WithTimeout(root, 5*time.Second)
	defer cancel()
	browser := chromedp.FromContext(root).Browser
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for {
		list, err := cdp.Call(ctx, browser, target.GetTargets, target.GetTargetsParams{})
		if err != nil {
			return err
		}
		if bezBrowserLoaded(list.TargetInfos) {
			return nil
		}
		select {
		case <-ctx.Done():
			return errors.New("BezBrowser service worker missing; use extension-capable Chromium")
		case <-tick.C:
		}
	}
}

func validateBezBrowser(path string, sessions int, manifest []byte) error {
	if sessions != 1 || !filepath.IsAbs(path) || strings.Contains(path, ",") {
		return errors.New("BezBrowser requires a dedicated single-session worker and one absolute extension path")
	}
	var info struct {
		Name    string `json:"name"`
		Version int    `json:"manifest_version"`
	}
	if json.Unmarshal(manifest, &info) != nil || info.Name != "bezbrowser" || info.Version != 3 {
		return errors.New("expected BezBrowser MV3 manifest")
	}
	return nil
}

func validBezBootstrap(data []byte) bool {
	var config struct {
		ServerURL string `json:"serverUrl"`
		DeviceKey string `json:"deviceKey"`
	}
	if json.Unmarshal(data, &config) != nil || strings.TrimSpace(config.DeviceKey) == "" {
		return false
	}
	u, err := url.Parse(config.ServerURL)
	if err != nil || u.Hostname() == "" || u.User != nil || u.Fragment != "" {
		return false
	}
	return u.Scheme == "wss" || u.Scheme == "ws" && u.Hostname() == "127.0.0.1"
}

// WithBezBrowser uses a separately installed unpacked extension, never a shared user profile.
func WithBezBrowser(path string) Option {
	return func(e *Engine) error {
		if _, err := resolveBezBrowser(path, e.maxSessions); err != nil {
			return err
		}
		e.bezBrowser = path
		return nil
	}
}

// Resolve current once per launch, so activation cannot mix two releases in one profile.
func resolveBezBrowser(source string, sessions int) (string, error) {
	path, err := filepath.EvalSymlinks(source)
	if err != nil {
		return "", err
	}
	manifest, err := os.ReadFile(filepath.Join(path, "manifest.json"))
	if err != nil {
		return "", err
	}
	if err := validateBezBrowser(path, sessions, manifest); err != nil {
		return "", err
	}
	bootstrap, err := os.ReadFile(filepath.Join(path, "bootstrap.json"))
	if err != nil {
		return "", err
	}
	if !validBezBootstrap(bootstrap) {
		return "", errors.New("BezBrowser requires a configured bridge and device key")
	}
	return path, nil
}
