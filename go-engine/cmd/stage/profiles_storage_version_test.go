package main

import (
	"encoding/json"
	engine "github.com/megamen32/dombrowser/go-engine"
	"reflect"
	"testing"
)

func TestProfileStorageVersionCompatibility(t *testing.T) {
	ancestor := false
	for _, tc := range []struct {
		name    string
		state   engine.StorageState
		version int
	}{
		{"legacy", engine.StorageState{}, 1},
		{"blank-v2", engine.StorageState{StorageVersion: 2}, 1},
		{"ordinary-v2", engine.StorageState{StorageVersion: 2, Cookies: []engine.StorageCookie{{Name: "domain", Value: "unchanged", Domain: ".example.com", Path: "/", Secure: true, HTTPOnly: true, SameSite: "Lax", Expires: -1}, {Name: "host", Value: "unchanged", Domain: "example.com", Path: "/", Expires: -1}}, Origins: []engine.StorageOrigin{{Origin: "https://example.com", LocalStorage: []engine.StorageEntry{{Name: "saved", Value: "preserved"}}, IndexedDB: json.RawMessage("[]")}}}, 1},
		{"schema-v2", engine.StorageState{StorageVersion: 2, Origins: []engine.StorageOrigin{{Origin: "https://example.com", IndexedDB: json.RawMessage(`[{"name":"","version":1,"stores":[]}]`)}}}, 2},
		{"partition-v2", engine.StorageState{StorageVersion: 2, Origins: []engine.StorageOrigin{{Origin: "https://example.com", Partition: &engine.StoragePartition{TopLevelSite: "https://example.net", HasCrossSiteAncestor: true}}}}, 2},
		{"partitioned-cookie-v2", engine.StorageState{StorageVersion: 2, Cookies: []engine.StorageCookie{{Name: "partition", Domain: "example.com", Path: "/", Secure: true, Expires: -1, PartitionKey: json.RawMessage(`"https://example.com"`), CrossSiteAncestor: &ancestor}}}, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			version, state := profileStorageFormat(tc.state)
			if version != tc.version {
				t.Fatalf("profile version %d, want %d", version, tc.version)
			}
			expected := tc.state
			if version == 1 {
				expected.StorageVersion = 0
			}
			if !reflect.DeepEqual(state, expected) {
				t.Fatal("profile compatibility choice changed browser storage")
			}
			if tc.state.StorageVersion == 2 && state.StorageVersion != map[int]int{1: 0, 2: 2}[version] {
				t.Fatal("profile marker and value codec differ")
			}
		})
	}
}
