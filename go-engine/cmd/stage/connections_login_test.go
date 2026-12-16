package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
)

func TestConnectionLoginConfig(t *testing.T) {
	for _, tc := range []struct {
		check   string
		allowed bool
	}{
		{"http://127.0.0.1:18991/check", true}, {"http://[::1]:18991/check", true},
		{"http://other.example/check", false}, {"http://127.0.0.1@other.example/check", false},
	} {
		_, err := parseConnectionLogin([]byte(`{"check":"`+tc.check+`","login":"https://auth.example/login","cookie":"sso","subjects":{}}`), "https://browser.example")
		if (err == nil) != tc.allowed {
			t.Errorf("%s: %v", tc.check, err)
		}
	}
}

func TestConnectionLoginDecision(t *testing.T) {
	cfg := connectionLogin{Subjects: map[string]string{"alice": "airlock:work"}}
	for _, tc := range []struct {
		status  int
		users   []string
		want    int
		subject string
	}{
		{204, []string{"alice"}, 200, "airlock:work"},
		{204, []string{"bob"}, 403, ""},
		{204, []string{"alice", "bob"}, 403, ""},
		{204, nil, 403, ""},
		{401, []string{"alice"}, 303, ""},
		{302, []string{"alice"}, 503, ""},
		{500, nil, 503, ""},
	} {
		got, status := cfg.decision(tc.status, tc.users)
		if status != tc.want || got != tc.subject {
			t.Fatalf("%+v: got %d %q", tc, status, got)
		}
	}
}

func TestConnectionsLogin(t *testing.T) {
	const origin = "https://browser.example"
	const query = "client_id=https%3A%2F%2Fhost.example%2Fmetadata&state=x%26y%3Dz%2B%25&subject=bob"
	const callback = "https://host.example/callback?code=test&state=x%26y%3Dz%2B%25"
	cfg := connectionLogin{Check: "http://127.0.0.1:18991/check", Login: "https://auth.example/login", Cookie: "sso", Subjects: map[string]string{"alice": "airlock:work"}}
	check := func(r *http.Request) (*http.Response, error) {
		if r.URL.String() != cfg.Check || r.Header.Get("Cookie") != "sso=test" || r.Header.Get("Authorization") != "" || r.Header.Get("X-GPTAdmin-User") != "" {
			t.Fatal("unexpected SSO request")
		}
		return &http.Response{StatusCode: 204, Header: http.Header{"X-Gptadmin-User": {"alice"}}, Body: http.NoBody}, nil
	}
	approve := func(r *http.Request) (*http.Response, error) {
		b, _ := io.ReadAll(r.Body)
		if string(b) != `"airlock:work"` || r.Method != "POST" || r.URL.RequestURI() != "/host/approve?"+query || r.Header.Get("Cookie") != "" {
			t.Fatal("wrong approval")
		}
		return &http.Response{StatusCode: 303, Header: http.Header{"Location": {callback}}, Body: http.NoBody}, nil
	}
	for _, cookie := range []string{"", "other=1; sso=test"} {
		r := httptest.NewRequest("GET", origin+"/connections/authorize?"+query, nil)
		r.Header.Set("X-GPTAdmin-User", "bob")
		r.Header.Set("Authorization", "Bearer ignored")
		r.Header.Set("Cookie", cookie)
		w := httptest.NewRecorder()
		cfg.authorize(w, r, origin, check, approve)
		location, err := url.Parse(w.Header().Get("Location"))
		if err != nil || w.Code != 303 {
			t.Fatalf("status: %d", w.Code)
		}
		if cookie == "" {
			if location.Scheme+"://"+location.Host+location.Path != cfg.Login || location.Query().Get("rd") != r.URL.String() {
				t.Fatal("OAuth query lost during login")
			}
		} else if location.String() != callback {
			t.Fatal("callback changed")
		}
	}
}
