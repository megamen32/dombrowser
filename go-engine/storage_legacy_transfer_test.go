package engine

import "testing"

func TestLegacyClientRejectsPartitionedStorageScope(t *testing.T) {
	for _, top := range []string{"https://example.com", "https://example.net"} {
		t.Run(top, func(t *testing.T) {
			state := StorageState{
				StorageVersion: StorageTransferVersion,
				Cookies:        []StorageCookie{},
				Origins: []StorageOrigin{{
					Origin:       "https://example.com",
					Partition:    &StoragePartition{TopLevelSite: top, HasCrossSiteAncestor: true},
					LocalStorage: []StorageEntry{{Name: "retained", Value: "partition-specific"}},
				}},
			}
			if err := ValidateStorageState(state, true); err != nil {
				t.Fatalf("valid versioned native scope rejected: %v", err)
			}
			if err := ClientStorageTransferable(state); err == nil {
				t.Fatal("an unnegotiated client accepted partitioned localStorage without a scope contract")
			}
		})
	}
}
