package browser

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/airlockrun/agentsdk"
)

// Reply is the browser's native HTTP result. The JSON names are retained for
// the common viewer bridge, not because an MCP server is involved.
type Content struct {
	Type     string `json:"type"`
	Text     string `json:"text,omitempty"`
	Data     string `json:"data,omitempty"`
	MimeType string `json:"mimeType,omitempty"`
}
type Reply struct {
	StructuredContent json.RawMessage `json:"structuredContent,omitempty"`
	Meta              json.RawMessage `json:"_meta,omitempty"`
	Content           []Content       `json:"content,omitempty"`
	IsError           bool            `json:"isError,omitempty"`
}
type ConfigValue func(context.Context) (string, error)
type NativeClient struct {
	mu                  sync.Mutex
	client              *http.Client
	caDigest            [32]byte
	ca, endpoint, token ConfigValue
}

func NewNativeClient(ca, endpoint, token ConfigValue) *NativeClient {
	return &NativeClient{ca: ca, endpoint: endpoint, token: token}
}
func (c *NativeClient) httpClient(ctx context.Context) (*http.Client, error) {
	pem, err := c.ca(ctx)
	if err != nil {
		return nil, err
	}
	digest := sha256.Sum256([]byte(pem))
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.client != nil && c.caDigest == digest {
		return c.client, nil
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM([]byte(pem)) {
		return nil, errors.New("Configure the browser worker TLS trust certificate")
	}
	tr := &http.Transport{TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}, DialContext: (&net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}).DialContext, ResponseHeaderTimeout: 30 * time.Second, IdleConnTimeout: 60 * time.Second, MaxIdleConnsPerHost: 8}
	if c.client != nil {
		c.client.CloseIdleConnections()
	}
	c.client = &http.Client{Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	c.caDigest = digest
	return c.client, nil
}
func owner(ctx context.Context) (string, error) {
	c := agentsdk.CallerFromContext(ctx)
	u, ok := c.User()
	if !ok || u.ID == "" || c.Access() != agentsdk.AccessAdmin {
		return "", errors.New("Требуется личный административный доступ")
	}
	sum := sha256.Sum256([]byte("airlock-dombrowser:v1:" + u.ID))
	return hex.EncodeToString(sum[:]), nil
}
func (c *NativeClient) request(ctx context.Context, path string, data map[string]any) (*http.Response, error) {
	id, e := owner(ctx)
	if e != nil {
		return nil, e
	}
	endpoint, e := c.endpoint(ctx)
	if e != nil {
		return nil, e
	}
	token, e := c.token(ctx)
	if e != nil {
		return nil, e
	}
	if len(token) < 32 {
		return nil, errors.New("Служебное подключение браузера ещё не настроено")
	}
	u, e := url.Parse(endpoint)
	if e != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
		return nil, errors.New("Некорректный приватный адрес браузера")
	}
	data["owner"] = id
	b, e := json.Marshal(data)
	if e != nil {
		return nil, e
	}
	req, e := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(endpoint, "/")+path, bytes.NewReader(b))
	if e != nil {
		return nil, e
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	client, e := c.httpClient(ctx)
	if e != nil {
		return nil, e
	}
	r, e := client.Do(req)
	if e != nil {
		return nil, fmt.Errorf("Приватный браузер недоступен: %w", e)
	}
	if r.StatusCode != 200 {
		r.Body.Close()
		return nil, fmt.Errorf("Браузерный сервис HTTP %d", r.StatusCode)
	}
	return r, nil
}
func (c *NativeClient) Call(ctx context.Context, name string, args any) (*Reply, error) {
	r, e := c.request(ctx, "/rpc", map[string]any{"name": name, "args": args})
	if e != nil {
		return nil, e
	}
	defer r.Body.Close()
	var out Reply
	if e = json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&out); e != nil {
		return nil, e
	}
	return &out, nil
}
func (c *NativeClient) Events(ctx context.Context, id string, after *int) (io.ReadCloser, error) {
	args := map[string]any{"session_id": id}
	if after != nil {
		args["after"] = *after
	}
	r, e := c.request(ctx, "/events", args)
	if e != nil {
		return nil, e
	}
	if !strings.HasPrefix(r.Header.Get("Content-Type"), "text/event-stream") {
		defer r.Body.Close()
		var out Reply
		if e = json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&out); e == nil && out.IsError && len(out.Content) > 0 {
			return nil, errors.New(out.Content[0].Text)
		}
		return nil, errors.New("Браузер не открыл поток событий")
	}
	return r.Body, nil
}
