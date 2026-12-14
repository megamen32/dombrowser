package engine

import (
	"errors"
	"fmt"
	"mime"
	"net/url"
	"strconv"
	"strings"
)

// FixtureResource is an immutable response in the non-networked test context.
// It never changes public DNS, proxy or named-site admission.
type FixtureResource struct {
	Body                  []byte `json:"body"`
	ContentType           string `json:"contentType"`
	ContentSecurityPolicy string `json:"contentSecurityPolicy,omitempty"`
}

type fixtureReply struct {
	status  int
	body    []byte
	headers map[string]string
}

// WithFixtureResources adds exact responses under reserved HTTPS .invalid
// names. The ordinary fixture context has no network route for any missing URL.
func WithFixtureResources(resources map[string]FixtureResource) Option {
	return func(e *Engine) error {
		if len(resources) == 0 || len(resources) > 128 {
			return errors.New("fixture resource count must be between 1 and 128")
		}
		frozen := make(map[string]FixtureResource, len(resources))
		total := 0
		for raw, resource := range resources {
			u, err := url.Parse(raw)
			if err != nil || u.Scheme != "https" || u.User != nil || u.Port() != "" || !strings.HasSuffix(u.Hostname(), ".invalid") || u.Host != strings.ToLower(u.Host) || !hostnamePattern.MatchString(u.Hostname()) || u.RawQuery != "" || u.Fragment != "" || u.Path == "" {
				return errors.New("fixture resource needs an exact reserved HTTPS .invalid address")
			}
			if len(resource.Body) == 0 || len(resource.Body) > 2*1024*1024 {
				return errors.New("invalid fixture resource size")
			}
			total += len(resource.Body)
			if total > 8*1024*1024 {
				return errors.New("fixture resources exceed byte limit")
			}
			if strings.ContainsAny(resource.ContentType+resource.ContentSecurityPolicy, "\r\n") {
				return errors.New("invalid fixture response header")
			}
			if _, _, err = mime.ParseMediaType(resource.ContentType); err != nil {
				return errors.New("invalid fixture content type")
			}
			resource.Body = append([]byte(nil), resource.Body...)
			frozen[raw] = resource
		}
		if e.fixtures == nil {
			e.fixtures = make(map[string][]byte)
		}
		if e.fixtureResources == nil {
			e.fixtureResources = make(map[string]FixtureResource)
		}
		for raw, resource := range frozen {
			e.fixtures[raw] = resource.Body
			e.fixtureResources[raw] = resource
		}
		return nil
	}
}

func (e *Engine) fixtureResponse(raw, method, byteRange string) (fixtureReply, bool) {
	resource, ok := e.fixtureResources[raw]
	if !ok || (method != "GET" && method != "HEAD") {
		return fixtureReply{}, false
	}
	body := resource.Body
	headers := map[string]string{"Content-Type": resource.ContentType, "Content-Length": strconv.Itoa(len(body)), "Accept-Ranges": "bytes", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}
	if resource.ContentSecurityPolicy != "" {
		headers["Content-Security-Policy"] = resource.ContentSecurityPolicy
	}
	r := fixtureReply{status: 200, body: body, headers: headers}
	if byteRange != "" {
		start, end, valid := fixtureByteRange(byteRange, len(body))
		if !valid {
			r.status = 416
			r.body = nil
			headers["Content-Range"] = fmt.Sprintf("bytes */%d", len(body))
			headers["Content-Length"] = "0"
		} else {
			r.status = 206
			r.body = body[start : end+1]
			headers["Content-Range"] = fmt.Sprintf("bytes %d-%d/%d", start, end, len(body))
			headers["Content-Length"] = strconv.Itoa(len(r.body))
		}
	}
	if method == "HEAD" {
		r.body = nil
	}
	return r, true
}

func fixtureByteRange(value string, length int) (int, int, bool) {
	if length == 0 || !strings.HasPrefix(value, "bytes=") || strings.Contains(value, ",") {
		return 0, 0, false
	}
	parts := strings.Split(strings.TrimPrefix(value, "bytes="), "-")
	if len(parts) != 2 {
		return 0, 0, false
	}
	parse := func(s string) (int, bool) {
		if s == "" {
			return 0, false
		}
		for _, c := range s {
			if c < '0' || c > '9' {
				return 0, false
			}
		}
		n, e := strconv.Atoi(s)
		return n, e == nil
	}
	if parts[0] == "" {
		n, ok := parse(parts[1])
		if !ok || n == 0 {
			return 0, 0, false
		}
		if n > length {
			n = length
		}
		return length - n, length - 1, true
	}
	start, ok := parse(parts[0])
	if !ok || start >= length {
		return 0, 0, false
	}
	end := length - 1
	if parts[1] != "" {
		end, ok = parse(parts[1])
		if !ok || end < start {
			return 0, 0, false
		}
		if end >= length {
			end = length - 1
		}
	}
	return start, end, true
}
