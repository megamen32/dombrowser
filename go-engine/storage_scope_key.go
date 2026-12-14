// Native Chromium StorageKey decoding. Keep this grammar lossless: accepting an
// unknown attribute as first-party would merge isolated storage containers.
package engine

import (
	"errors"
	"net"
	"net/url"
	"strconv"
	"strings"

	"golang.org/x/net/publicsuffix"
)

// Chromium keeps a mapped address as an IPv6 origin. net.IP.String collapses
// it into an IPv4 spelling, which would change both origin and partition key.
func storageIPHost(host string, ip net.IP) string {
	if strings.Contains(host, ":") {
		if v4 := ip.To4(); v4 != nil {
			first := uint64(v4[0])<<8 | uint64(v4[1])
			second := uint64(v4[2])<<8 | uint64(v4[3])
			return "[::ffff:" + strconv.FormatUint(first, 16) + ":" + strconv.FormatUint(second, 16) + "]"
		}
		return "[" + ip.String() + "]"
	}
	return ip.String()
}

func storageOriginURL(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Opaque != "" || (u.Scheme != "http" && u.Scheme != "https") ||
		u.User != nil || u.Host == "" || u.RawQuery != "" || u.ForceQuery ||
		u.Fragment != "" || u.RawFragment != "" || (u.Path != "" && u.Path != "/") || u.RawPath != "" {
		return nil, errors.New("invalid storage origin")
	}
	host := u.Hostname()
	if host == "" || host != strings.ToLower(host) || strings.ContainsAny(host, "%\\^ \t\r\n") {
		return nil, errors.New("noncanonical storage host")
	}
	for _, ch := range host {
		if ch > 127 {
			return nil, errors.New("noncanonical storage host")
		}
	}
	canonicalHost := host
	if ip := net.ParseIP(host); ip != nil {
		canonicalHost = storageIPHost(host, ip)
	} else if strings.ContainsAny(host, ":[]") {
		return nil, errors.New("invalid storage host")
	}
	port := u.Port()
	if port != "" {
		n, e := strconv.Atoi(port)
		if e != nil || n < 0 || n > 65535 || strconv.Itoa(n) != port {
			return nil, errors.New("invalid storage port")
		}
		if (u.Scheme == "http" && n == 80) || (u.Scheme == "https" && n == 443) {
			return nil, errors.New("noncanonical storage port")
		}
		canonicalHost += ":" + port
	}
	if u.Host != canonicalHost || (raw != u.Scheme+"://"+canonicalHost && raw != u.Scheme+"://"+canonicalHost+"/") {
		return nil, errors.New("noncanonical storage origin")
	}
	return u, nil
}

// storageSchemefulSite uses both ICANN and private PSL rules, matching the
// native site key rather than guessing a registrable domain from two labels.
func storageSchemefulSite(origin string) (string, error) {
	u, err := storageOriginURL(origin)
	if err != nil {
		return "", err
	}
	host := u.Hostname()
	if ip := net.ParseIP(host); ip != nil {
		host = storageIPHost(host, ip)
		return u.Scheme + "://" + host, nil
	}
	trailingDot := strings.HasSuffix(host, ".")
	bare := strings.TrimSuffix(host, ".")
	if registrable, e := publicsuffix.EffectiveTLDPlusOne(bare); e == nil {
		host = registrable
		if trailingDot {
			host += "."
		}
	}
	return u.Scheme + "://" + host, nil
}

func storageScopeFromKey(raw string) (StorageOrigin, error) {
	fail := func() (StorageOrigin, error) {
		return StorageOrigin{}, errors.New("unsupported native storage key")
	}
	if len(raw) > 16384 || strings.Count(raw, "^") > 1 {
		return fail()
	}
	pieces := strings.Split(raw, "^")
	u, err := storageOriginURL(pieces[0])
	if err != nil || pieces[0] != u.Scheme+"://"+u.Host+"/" {
		return fail()
	}
	scope := StorageOrigin{Origin: u.Scheme + "://" + u.Host}
	if len(pieces) == 1 {
		return scope, nil
	}
	site, err := storageSchemefulSite(scope.Origin)
	if err != nil {
		return fail()
	}
	switch {
	case pieces[1] == "31":
		scope.Partition = &StoragePartition{TopLevelSite: site, HasCrossSiteAncestor: true}
	case strings.HasPrefix(pieces[1], "0"):
		top := strings.TrimPrefix(pieces[1], "0")
		topSite, e := storageSchemefulSite(top)
		if e != nil || top != topSite || top == site {
			return fail()
		}
		scope.Partition = &StoragePartition{TopLevelSite: top, HasCrossSiteAncestor: true}
	default:
		// Nonces, opaque sites, unknown attributes and the redundant ^30 form
		// cannot be represented by the public storage-transfer descriptor.
		return fail()
	}
	return scope, nil
}
