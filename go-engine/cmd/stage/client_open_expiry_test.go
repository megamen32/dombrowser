package main

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

func timedOpenIdentity(issued time.Time) clientRequest {
	return clientRequest{OpenOperationID: fmt.Sprintf("op-%013d-11111111-2222-4333-8444-555555555555", issued.UnixMilli()), SourceInstance: "source", StorageScope: "scope", OwnerCapabilityDigest: strings.Repeat("a", 64)}
}
func TestClientTimedOpenRejectsExpiredFutureAndMalformedIDs(t *testing.T) {
	now := time.Now()
	for _, tc := range []struct {
		name string
		args clientRequest
		code int
	}{
		{"expired", timedOpenIdentity(now.Add(-12*time.Hour - time.Second)), 410},
		{"future", timedOpenIdentity(now.Add(time.Hour)), 400},
		{"malformed", clientRequest{OpenOperationID: "op-invalid-timestamp-operation", SourceInstance: "source", StorageScope: "scope", OwnerCapabilityDigest: strings.Repeat("a", 64)}, 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := &stage{}
			result, code, err := s.abortOpenOperation(tc.args)
			if code != tc.code || err == nil || len(s.clientOpens) != 0 {
				t.Fatalf("invalid timed ID changed native ledger: status=%d want=%d entries=%d result=%v error=%v", code, tc.code, len(s.clientOpens), result, err)
			}
		})
	}
}
func TestClientTimedOpenExpiryComesFromOriginalID(t *testing.T) {
	issued := time.Now().Add(-time.Minute).Truncate(time.Millisecond)
	args := timedOpenIdentity(issued)
	s := &stage{}
	result, code, err := s.abortOpenOperation(args)
	if code != 200 || err != nil {
		t.Fatalf("valid bounded abort: %d %v", code, err)
	}
	want := issued.Add(12 * time.Hour).UnixMilli()
	if result["open_expires_at"] != want {
		t.Fatalf("native expiry renewed operation: got=%v want=%d", result["open_expires_at"], want)
	}
	again, code, err := s.abortOpenOperation(args)
	if code != 200 || err != nil || again["open_expires_at"] != want {
		t.Fatalf("retry changed expiry: %d %v %v", code, err, again)
	}
}
