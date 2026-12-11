package main

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strings"

	engine "github.com/megamen32/dombrowser/go-engine"
)

type poolConfig struct {
	routeID           string
	instanceID        string
	transferJournalID string
	secretDigest      [32]byte
	displayModes      *displayModes
}

func poolConfigFromEnv(getenv func(string) string, readFile func(string) ([]byte, error)) (poolConfig, error) {
	if getenv == nil {
		getenv = os.Getenv
	}
	if readFile == nil {
		readFile = os.ReadFile
	}
	routeID, path := getenv("DOM_MIRROR_ROUTE_ID"), getenv("DOM_POOL_SECRET_FILE")
	if routeID == "" && path == "" {
		return poolConfig{}, nil
	}
	if !engine.ValidRouteID(routeID) || path == "" {
		return poolConfig{}, errors.New("pool worker requires a valid DOM_MIRROR_ROUTE_ID and DOM_POOL_SECRET_FILE")
	}
	raw, err := readFile(path)
	if err != nil {
		return poolConfig{}, errors.New("could not read dedicated pool credential")
	}
	secret := strings.TrimSpace(string(raw))
	if len(secret) < 32 {
		return poolConfig{}, errors.New("dedicated pool credential must have at least 32 characters")
	}
	instanceID, err := engine.NewCapability("", 24)
	if err != nil {
		return poolConfig{}, errors.New("could not initialize pool worker identity")
	}
	return poolConfig{routeID: routeID, instanceID: instanceID, secretDigest: sha256.Sum256([]byte("Pool " + secret))}, nil
}
func (p poolConfig) enabled() bool { return p.routeID != "" }
func (p poolConfig) newSessionID() string {
	id, err := engine.NewCapability(p.routeID, 24)
	if err != nil {
		panic(err)
	}
	return id
}
func (s *stage) newSessionID() string { return s.pool.newSessionID() }

// Authentication happens before sampling process/host resources. The gateway
// probes this private endpoint; its public allowlist never forwards it.
func (p poolConfig) serveStatus(w http.ResponseWriter, r *http.Request, capacity func() engine.BrowserCapacity) bool {
	if !p.enabled() || r.URL.Path != "/internal/pool/status" {
		return false
	}
	w.Header().Set("Cache-Control", "no-store")
	got := sha256.Sum256([]byte(r.Header.Get("Authorization")))
	if subtle.ConstantTimeCompare(got[:], p.secretDigest[:]) != 1 {
		w.WriteHeader(http.StatusUnauthorized)
		return true
	}
	if r.Method != "GET" {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return true
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(struct {
		Version                         int      `json:"version"`
		RouteID                         string   `json:"routeId"`
		InstanceID                      string   `json:"instanceId"`
		ServerOpenVersion               int      `json:"serverOpenVersion"`
		AllowedModes                    []string `json:"allowedModes"`
		TransferJournalID               string   `json:"transferJournalId,omitempty"`
		CommittedStorageTransferVersion int      `json:"committedStorageTransferVersion,omitempty"`
		Kind                            string   `json:"kind"`
		engine.BrowserCapacity
	}{Version: 1, RouteID: p.routeID, InstanceID: p.instanceID, ServerOpenVersion: 1, AllowedModes: p.displayModes.allowedModes(), TransferJournalID: p.transferJournalID, CommittedStorageTransferVersion: func() int {
		if p.transferJournalID != "" {
			return committedStorageTransferVersion
		}
		return 0
	}(), Kind: "mcp", BrowserCapacity: capacity()})
	return true
}

func (p poolConfig) validateMCPSecret(secret string) error {
	if !p.enabled() {
		return nil
	}
	got := sha256.Sum256([]byte("Pool " + strings.TrimSpace(secret)))
	if subtle.ConstantTimeCompare(got[:], p.secretDigest[:]) == 1 {
		return errors.New("pool and MCP require separate credentials")
	}
	return nil
}
