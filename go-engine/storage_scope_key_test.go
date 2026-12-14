package engine

import (
	"reflect"
	"testing"
)

func TestStorageScopeFromNativeKey(t *testing.T) {
	cases := []struct {
		raw, origin, top string
	}{
		{"https://example.test/", "https://example.test", ""},
		{"http://127.0.0.1:8123/", "http://127.0.0.1:8123", ""},
		{"https://[::1]:9443/", "https://[::1]:9443", ""},
		{"https://embed.other.test/^0https://site.test", "https://embed.other.test", "https://site.test"},
		{"https://sub.foo.co.uk/^31", "https://sub.foo.co.uk", "https://foo.co.uk"},
		{"https://a.foo.github.io/^31", "https://a.foo.github.io", "https://foo.github.io"},
		{"https://a.city.kawasaki.jp/^31", "https://a.city.kawasaki.jp", "https://city.kawasaki.jp"},
		{"https://a.www.ck/^31", "https://a.www.ck", "https://www.ck"},
		{"http://a.example.test/^0https://example.test", "http://a.example.test", "https://example.test"},
		{"https://[::1]/^31", "https://[::1]", "https://[::1]"},
	}
	for _, tc := range cases {
		t.Run(tc.raw, func(t *testing.T) {
			want := StorageOrigin{Origin: tc.origin}
			if tc.top != "" {
				want.Partition = &StoragePartition{TopLevelSite: tc.top, HasCrossSiteAncestor: true}
			}
			got, err := storageScopeFromKey(tc.raw)
			if err != nil || !reflect.DeepEqual(got, want) {
				t.Fatalf("scope=%+v err=%v want=%+v", got, err, want)
			}
		})
	}
}

func TestStorageScopeRejectsNoncanonicalOrOpaqueNativeKey(t *testing.T) {
	for _, raw := range []string{
		"", "null", "about:blank", "data:text/html,test", "file:///",
		"https://example.test", "https://example.test/path", "https://example.test/?x=1",
		"https://user@example.test/", "https://EXAMPLE.test/", "https://example.test:443/",
		"https://example.test:0443/", "https://example.test:65536/", "https://example.test./x",
		"https://example.test/^30", "https://example.test/^310", "https://example.test/^3",
		"https://example.test/^0https://example.test", "https://a.example.test/^0https://example.test",
		"https://example.test/^0https://sub.other.test", "https://example.test/^0https://other.test/",
		"https://example.test/^0https://other.test:9443", "https://example.test/^0null",
		"https://example.test/^1123^2456", "https://example.test/^4123^5456^6https://other.test",
		"https://example.test/^31^0https://other.test", "https://example.test/^7future",
	} {
		t.Run(raw, func(t *testing.T) {
			got, err := storageScopeFromKey(raw)
			if err == nil || got.Origin != "" || got.Partition != nil {
				t.Fatalf("unsupported key admitted: %+v err=%v", got, err)
			}
		})
	}
}

// The real Chromium cookie fixture obtains this exact key via
// Storage.getStorageKeyForFrame after navigating to [::ffff:8.8.8.8].
func TestStorageScopeMappedIPv6CanonicalNativeKey(t *testing.T) {
	for _, raw := range []string{"http://[::ffff:808:808]/", "http://[::ffff:808:808]:8123/^31"} {
		got, err := storageScopeFromKey(raw)
		want := StorageOrigin{Origin: "http://[::ffff:808:808]"}
		if raw != "http://[::ffff:808:808]/" {
			want.Origin += ":8123"
			want.Partition = &StoragePartition{TopLevelSite: "http://[::ffff:808:808]", HasCrossSiteAncestor: true}
		}
		if err != nil || !reflect.DeepEqual(got, want) {
			t.Errorf("native key %q: got=%+v err=%v want=%+v", raw, got, err, want)
		}
	}
	got, err := storageSchemefulSite("http://[::ffff:808:808]:8123")
	if err != nil || got != "http://[::ffff:808:808]" {
		t.Errorf("mapped site=%q err=%v", got, err)
	}
	for _, raw := range []string{"http://[::ffff:8.8.8.8]/", "http://[0:0:0:0:0:ffff:808:808]/", "http://[::FFFF:808:808]/"} {
		if _, err := storageScopeFromKey(raw); err == nil {
			t.Errorf("noncanonical mapped spelling admitted: %q", raw)
		}
	}
}
