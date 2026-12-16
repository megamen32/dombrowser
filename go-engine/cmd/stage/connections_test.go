package main

import "testing"

func TestConnectionMethod(t *testing.T) {
	for path, want := range map[string]string{
		connectionsMCP: "GET", "/connections/token": "POST", "/connections/revoke": "POST",
		"/host/approve": "", "/host/view": "", "/host/grants": "", "/connections/authorize": "", "/connections/../host/grants": "",
	} {
		if got := connectionMethod(path); got != want {
			t.Errorf("%s: got %q, want %q", path, got, want)
		}
	}
}

func TestConnectionSelection(t *testing.T) {
	work := connection{ID: "work", Profile: "abc", Home: "https://example.org/"}
	other := connection{ID: "personal", Profile: "xyz", Home: work.Home}
	for _, tc := range []struct {
		available connections
		id, want  string
	}{
		{nil, "", ""}, {connections{work}, "", "abc"}, {connections{work}, "personal", ""},
		{connections{work, other}, "", ""}, {connections{work, other}, "personal", "xyz"},
	} {
		a, err := tc.available.open(tc.id)
		if (err != nil) != (tc.want == "") || a.Profile != tc.want || (err == nil && (a.Resume == nil || !*a.Resume || a.URL != work.Home)) {
			t.Fatalf("selection %q: %+v, %v", tc.id, a, err)
		}
	}
}

func TestConnectionProfileBoundary(t *testing.T) {
	grants := connections{{ID: "work", Profile: "abc"}}
	for _, tc := range []struct {
		profile, scope string
		want           bool
	}{{"abc", "public", true}, {"other", "public", false}, {"abc", "demo", false}, {"", "public", false}} {
		if grants.allows(tc.profile, tc.scope) != tc.want {
			t.Fatal(tc)
		}
	}
}
