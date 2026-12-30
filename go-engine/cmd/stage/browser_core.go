package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"maps"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
)

type agentCursor struct {
	OperationID string  `json:"operationId"`
	Action      string  `json:"action"`
	TabID       string  `json:"tabId"`
	DocumentID  string  `json:"documentId"`
	Seq         uint64  `json:"seq"`
	X           float64 `json:"x"`
	Y           float64 `json:"y"`
	Width       float64 `json:"width"`
	Height      float64 `json:"height"`
}
type coreSnapshot struct {
	Truncated  bool   `json:"truncated"`
	DocumentID string `json:"documentId"`
	Revision   int    `json:"revision"`
	TabID      string `json:"tabId"`
	Nodes      []struct {
		axLine
		Actions []string `json:"actions"`
	} `json:"nodes"`
}
type coreReceipt struct {
	request [32]byte
	status  string
}
type coreState struct {
	last       coreSnapshot
	cursor     *agentCursor
	generation uint64
	until      time.Time
	receipts   map[string]coreReceipt
}

func (c *coreState) visibleCursor(tab string, generation uint64, now time.Time) *agentCursor {
	if c.cursor == nil || c.cursor.TabID != tab || generation != c.generation || !now.Before(c.until) {
		return nil
	}
	return c.cursor
}

func (c *coreState) snapshot(ctx context.Context, tab *engine.Tab, id string) ([]axLine, error) {
	raw, err := tab.ContextAction(ctx, map[string]string{"name": "browser_snapshot", "tabId": id})
	if err != nil {
		return nil, err
	}
	var snap coreSnapshot
	if json.Unmarshal(raw, &snap) != nil || snap.DocumentID == "" || snap.TabID != id {
		return nil, errors.New("BezBrowser snapshot unavailable")
	}
	all := make([]axLine, 0, len(snap.Nodes))
	for _, n := range snap.Nodes {
		if len(n.Actions) == 0 {
			n.Ref = ""
		}
		all = append(all, n.axLine)
	}
	snap.Nodes = nil
	c.last = snap
	return all, nil
}

// The caller holds the session lock, including the authorization and ownership checks.
func (st *session) coreAction(ctx context.Context, name string, a toolArgs) (string, error) {
	c := &st.core
	tab := st.tabs[st.active]
	args, ok := pageRequest(st.active, name, a)
	if !ok {
		return "", errors.New("unsupported BezBrowser arguments; use a current ref")
	}
	data, err := json.Marshal(args)
	if err != nil {
		return "", err
	}
	receipt := coreReceipt{request: sha256.Sum256(data), status: "unknown"}
	if saved, ok := c.receipts[a.OperationID]; ok {
		if saved.request != receipt.request {
			return "blocked", errors.New("operation_id already used for a different request")
		}
		status := saved.status
		if status == "verified" || status == "applied" {
			return status, nil
		}
		return status, errors.New("BezBrowser action: " + status)
	}
	if a.Ref == "" {
		if _, err := c.snapshot(ctx, tab, st.active); err != nil {
			return "", err
		}
	}
	if c.last.TabID != st.active {
		return "", errors.New("stale tab; read browser_snapshot")
	}
	op := a.OperationID
	if op == "" {
		op = token()
	} else {
		if len(c.receipts) >= 4096 {
			return "", errors.New("session receipt limit reached")
		}
		if c.receipts == nil {
			c.receipts = make(map[string]coreReceipt)
		}
		c.receipts[op] = receipt
	}
	payload := maps.Clone(a.pageArgs)
	if payload == nil {
		payload = map[string]any{}
	}
	payload["ref"], payload["name"], payload["role"] = a.Ref, a.Find, a.Role
	payload["text"], payload["clear"], payload["submit"] = args.Text, args.Clear, args.Submit
	payload["key"], payload["direction"], payload["pages"] = args.Key, args.Direction, args.Pages
	status, err := st.dispatchCore(ctx, name, op, c.last, payload)
	if a.OperationID != "" {
		receipt.status = status
		c.receipts[op] = receipt
	}
	return status, err
}

func (st *session) dispatchCore(ctx context.Context, name, op string, snap coreSnapshot, args any) (string, error) {
	tab := st.tabs[st.active]
	c := &st.core
	generation := tab.MirrorGeneration()
	raw, err := tab.ContextAction(ctx, map[string]any{"name": name, "operationId": op, "tabId": st.active, "documentId": snap.DocumentID, "revision": snap.Revision, "args": args})
	if err != nil {
		return "unknown", err
	}
	var reply struct {
		Status string
		Cursor *agentCursor
	}
	if json.Unmarshal(raw, &reply) != nil || reply.Status == "" {
		return "unknown", errors.New("unconfirmed BezBrowser action")
	}
	if reply.Status != "verified" && reply.Status != "applied" {
		return reply.Status, errors.New("BezBrowser action: " + reply.Status)
	}
	if p := reply.Cursor; p != nil && p.TabID == st.active && p.DocumentID == snap.DocumentID && "browser_"+p.Action == name {
		digest := sha256.Sum256([]byte(op))
		p.OperationID = hex.EncodeToString(digest[:16])
		c.cursor, c.generation, c.until = p, generation, time.Now().Add(time.Minute)
		st.view.wake()
	}
	return reply.Status, nil
}

func (st *session) webAction(input string) (map[string]any, error) {
	var command struct {
		Name       string
		DocumentID string
		Revision   int
		Refs       bool
		Args       struct {
			Ref      string  `json:"ref,omitempty"`
			Selector string  `json:"selector,omitempty"`
			Text     *string `json:"text,omitempty"`
			Key      string  `json:"key,omitempty"`
			Clear    *bool   `json:"clear,omitempty"`
			Submit   bool    `json:"submit,omitempty"`
			Button   string  `json:"button,omitempty"`
		}
	}
	if json.Unmarshal([]byte(input), &command) != nil {
		return nil, errors.New("invalid WebMCP request")
	}
	ctx := context.Background()
	switch command.Name {
	case "browser_snapshot":
		raw, err := st.tabs[st.active].ContextAction(ctx, map[string]any{"name": command.Name, "tabId": st.active, "web": !command.Refs})
		if err != nil {
			return nil, err
		}
		var snapshot map[string]any
		if json.Unmarshal(raw, &snapshot) != nil || snapshot["documentId"] == nil {
			return nil, errors.New("WebMCP snapshot unavailable")
		}
		return snapshot, nil
	case "browser_click", "browser_type", "browser_key", "browser_scroll":
		status, err := st.dispatchCore(ctx, command.Name, token(), coreSnapshot{DocumentID: command.DocumentID, Revision: command.Revision}, command.Args)
		if err != nil {
			return nil, err
		}
		return map[string]any{"ok": true, "status": status}, nil
	default:
		return nil, errors.New("unsupported WebMCP request")
	}
}
