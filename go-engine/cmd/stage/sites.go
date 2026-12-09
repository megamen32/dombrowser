package main

import (
	"encoding/json"
	"errors"
	"fmt"
	engine "github.com/megamen32/dombrowser/go-engine"
	"net"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strings"
)

var siteNamePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)

type siteDefinition struct {
	Start   string   `json:"start"`
	Origins []string `json:"origins"`
}
type siteRegistry struct{ path string }
type sitePlan struct {
	Name, Start, URL   string
	Origins            []string
	Public, Restricted bool
}

func newSiteRegistry(path string) *siteRegistry { return &siteRegistry{path: path} }
func siteOrigin(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil || u.Opaque != "" || (u.Scheme != "http" && u.Scheme != "https") {
		return "", errors.New("expected HTTP(S) URL")
	}
	hostname := strings.ToLower(u.Hostname())
	if hostname == "" || strings.ContainsAny(hostname, "\\\x00\r\n\t ") {
		return "", errors.New("invalid URL host")
	}
	port := u.Port()
	if (u.Scheme == "http" && port == "80") || (u.Scheme == "https" && port == "443") {
		port = ""
	}
	host := hostname
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	if port != "" {
		host = net.JoinHostPort(hostname, port)
	}
	return u.Scheme + "://" + host, nil
}
func (s sitePlan) allows(raw string) bool {
	if raw == "about:blank" {
		return true
	}
	if s.Public && !s.Restricted {
		return engine.ValidatePublicURL(raw) == nil
	}
	origin, err := siteOrigin(raw)
	if err != nil {
		return false
	}
	for _, allowed := range s.Origins {
		if origin == allowed {
			return true
		}
	}
	return false
}
func (r *siteRegistry) load() (map[string]siteDefinition, error) {
	registry := map[string]siteDefinition{
		"demo":    {Start: engine.FixtureURL, Origins: []string{"https://demo.invalid"}},
		"example": {Start: "https://example.com/", Origins: []string{"https://example.com", "https://www.iana.org"}},
	}
	if r != nil && r.path != "" {
		body, err := os.ReadFile(r.path)
		if err != nil {
			return nil, errors.New("registered site configuration is unavailable")
		}
		if len(body) > 1024*1024 {
			return nil, errors.New("invalid registered site configuration")
		}
		registry = map[string]siteDefinition{}
		if json.Unmarshal(body, &registry) != nil {
			return nil, errors.New("invalid registered site configuration")
		}
	}
	if len(registry) == 0 || len(registry) > 256 {
		return nil, errors.New("invalid registered site count")
	}
	for name, site := range registry {
		if !siteNamePattern.MatchString(name) || site.Start == "" || len(site.Origins) == 0 || len(site.Origins) > 64 {
			return nil, errors.New("invalid registered site definition")
		}
		origins := make([]string, 0, len(site.Origins))
		for _, raw := range site.Origins {
			u, err := url.Parse(raw)
			origin, e := siteOrigin(raw)
			if err != nil || e != nil || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
				return nil, errors.New("registered origins must be exact HTTP(S) origins")
			}
			if origin != "https://demo.invalid" && engine.ValidatePublicURL(origin) != nil {
				return nil, errors.New("registered private or nonstandard-port origins are not supported by this worker")
			}
			origins = append(origins, origin)
		}
		site.Origins = origins
		startOrigin, err := siteOrigin(site.Start)
		found := false
		if err == nil {
			for _, origin := range origins {
				if startOrigin == origin {
					found = true
				}
			}
		}
		if !found {
			return nil, errors.New("registered start URL is outside its exact origins")
		}
		registry[name] = site
	}
	return registry, nil
}
func (r *siteRegistry) resolve(name, raw string) (sitePlan, error) {
	if (name == "public" && raw == "") || ((name == "" || name == "public") && raw == "about:blank") {
		return sitePlan{Name: "public", Start: "about:blank", URL: "about:blank", Public: true}, nil
	}
	if raw != "" && (name == "" || name == "public") {
		if err := engine.ValidatePublicURL(raw); err != nil {
			return sitePlan{}, err
		}
		return sitePlan{Name: "public", Start: raw, URL: raw, Public: true}, nil
	}
	registry, err := r.load()
	if err != nil {
		return sitePlan{}, err
	}
	if name == "" {
		name = "demo"
	}
	definition, ok := registry[name]
	if !ok {
		return sitePlan{}, fmt.Errorf("unknown registered site %q", name)
	}
	if raw == "" {
		raw = definition.Start
	}
	public := false
	for _, origin := range definition.Origins {
		if origin != "https://demo.invalid" {
			public = true
		}
	}
	plan := sitePlan{Name: name, Start: definition.Start, URL: raw, Origins: append([]string(nil), definition.Origins...), Public: public, Restricted: public}
	if !plan.allows(raw) {
		return sitePlan{}, errors.New("address is outside the registered site origins")
	}
	return plan, nil
}
func (r *siteRegistry) services(bound string) ([]map[string]string, error) {
	registry, err := r.load()
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(registry))
	for name := range registry {
		names = append(names, name)
	}
	sort.Strings(names)
	result := make([]map[string]string, 0, len(names))
	for _, name := range names {
		if bound == "" || bound == name {
			result = append(result, map[string]string{"id": name, "start": registry[name].Start})
		}
	}
	return result, nil
}

func (r *siteRegistry) list() ([]map[string]string, error) {
	services, err := r.services("")
	if err != nil {
		return nil, err
	}
	out := make([]map[string]string, 0, len(services))
	for _, service := range services {
		alias := service["id"]
		out = append(out, map[string]string{"alias": alias, "server": "browser-" + alias, "mcp": "/sites/" + alias + "/mcp"})
	}
	return out, nil
}
