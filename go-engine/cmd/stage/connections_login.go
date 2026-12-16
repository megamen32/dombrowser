package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
)

// Optional host adapter: only the configured verifier can name a principal.
type connectionLogin struct {
	Check    string            `json:"check"`
	Login    string            `json:"login"`
	Cookie   string            `json:"cookie"`
	Subjects map[string]string `json:"subjects"`
}

func parseConnectionLogin(data []byte, origin string) (*connectionLogin, error) {
	var cfg connectionLogin
	if err := json.Unmarshal(data, &cfg); err != nil {
		return nil, err
	}
	check, e1 := url.Parse(cfg.Check)
	login, e2 := url.Parse(cfg.Login)
	if e1 != nil || e2 != nil || !strings.HasPrefix(origin, "https://") || validatePublicBase(origin) != nil ||
		check.User != nil || check.Scheme != "http" || login.Scheme != "https" || login.Host == "" || login.User != nil || login.RawQuery != "" || login.Fragment != "" ||
		cfg.Subjects == nil || (&http.Cookie{Name: cfg.Cookie}).Valid() != nil {
		return nil, errors.New("invalid Connections login configuration")
	}
	if ip, err := netip.ParseAddr(check.Hostname()); err != nil || !ip.IsLoopback() {
		return nil, errors.New("SSO check requires a loopback address")
	}
	return &cfg, nil
}

func (cfg connectionLogin) decision(status int, users []string) (string, int) {
	switch status {
	case http.StatusUnauthorized:
		return "", http.StatusSeeOther
	case http.StatusNoContent:
		if len(users) == 1 && users[0] != "" {
			if subject := cfg.Subjects[users[0]]; subject != "" {
				return subject, http.StatusOK
			}
		}
		return "", http.StatusForbidden
	default:
		return "", http.StatusServiceUnavailable
	}
}

type loginRequest func(*http.Request) (*http.Response, error)

func (cfg connectionLogin) authorize(w http.ResponseWriter, r *http.Request, origin string, check, approve loginRequest) {
	status := http.StatusUnauthorized
	var users []string
	if cookie, err := r.Cookie(cfg.Cookie); err == nil {
		req, err := http.NewRequestWithContext(r.Context(), "GET", cfg.Check, nil)
		if err != nil {
			w.WriteHeader(503)
			return
		}
		req.AddCookie(cookie)
		res, err := check(req)
		if err != nil {
			w.WriteHeader(503)
			return
		}
		res.Body.Close()
		status, users = res.StatusCode, res.Header.Values("X-GPTAdmin-User")
	}
	subject, code := cfg.decision(status, users)
	if code == http.StatusSeeOther {
		target := origin + "/connections/authorize?" + r.URL.RawQuery
		w.Header().Set("Location", cfg.Login+"?rd="+url.QueryEscape(target))
	}
	if code != http.StatusOK {
		w.WriteHeader(code)
		return
	}
	body, _ := json.Marshal(subject)
	req, err := http.NewRequestWithContext(r.Context(), "POST", "http://localhost/host/approve?"+r.URL.RawQuery, bytes.NewReader(body))
	if err != nil {
		w.WriteHeader(400)
		return
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := approve(req)
	if err != nil {
		w.WriteHeader(503)
		return
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusSeeOther {
		w.Header().Set("Location", res.Header.Get("Location"))
	}
	w.WriteHeader(res.StatusCode)
}
