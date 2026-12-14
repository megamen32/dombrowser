package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"time"
)

func bezBackend(config, extension string) (http.Handler, error) {
	var c struct {
		Host, DeviceKey, BearerToken string
		Port                         int
	}
	var b struct{ DeviceKey string }
	data, err := os.ReadFile(config)
	if err != nil {
		return nil, err
	}
	bootstrap, err := os.ReadFile(filepath.Join(extension, "bootstrap.json"))
	if err != nil {
		return nil, err
	}
	if json.Unmarshal(data, &c) != nil || json.Unmarshal(bootstrap, &b) != nil || c.Host != "127.0.0.1" || c.Port < 1 || c.Port > 65535 || len(c.BearerToken) < 32 || c.DeviceKey == "" || c.DeviceKey != b.DeviceKey {
		return nil, errors.New("expected matching dedicated local BezBrowser backend")
	}
	endpoint := &url.URL{Scheme: "http", Host: fmt.Sprintf("127.0.0.1:%d", c.Port), Path: "/mcp"}
	proxy := &httputil.ReverseProxy{Rewrite: func(p *httputil.ProxyRequest) {
		dst := *endpoint
		p.Out.URL = &dst
		p.Out.Host = dst.Host
		p.Out.Header = make(http.Header)
		for _, name := range []string{"Content-Type", "Accept", "MCP-Protocol-Version", "MCP-Method", "MCP-Name"} {
			if value := p.In.Header.Get(name); value != "" {
				p.Out.Header.Set(name, value)
			}
		}
		p.Out.Header.Set("Authorization", "Bearer "+c.BearerToken)
		p.Out.Header.Set("X-BezBrowser-Client-Id", fmt.Sprintf("dom-%x", sha256.Sum256([]byte(p.In.Header.Get("X-DOMBrowser-Session")))))
	}}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
		defer cancel()
		proxy.ServeHTTP(w, r.WithContext(ctx))
	}), nil
}
