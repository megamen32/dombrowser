package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/netip"
	"os"
	"strings"
	"time"
)

type networkPolicy struct {
	allow, deny []netip.Prefix
	servers     []string
	timeout     time.Duration
}

func parseNetworkPolicy(data []byte, legacy string) (networkPolicy, error) {
	var p networkPolicy
	var raw struct {
		Allow   []string `json:"allow"`
		Deny    []string `json:"deny"`
		DNS     []string `json:"dnsServers"`
		Timeout int      `json:"connectTimeoutMs"`
	}
	raw.Allow = strings.Fields(strings.ReplaceAll(legacy, ",", " "))
	raw.Timeout = 10000
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&raw); err != nil {
		return p, err
	}
	if !bytes.HasPrefix(bytes.TrimSpace(data), []byte("{")) || dec.Decode(new(any)) != io.EOF || raw.Timeout < 1 || raw.Timeout > 120000 {
		return p, errors.New("invalid network configuration")
	}
	p.timeout = time.Duration(raw.Timeout) * time.Millisecond
	for _, server := range raw.DNS {
		ip, err := netip.ParseAddr(server)
		if err != nil {
			return p, err
		}
		p.servers = append(p.servers, net.JoinHostPort(ip.String(), "53"))
	}
	for dst, values := range map[*[]netip.Prefix][]string{&p.allow: raw.Allow, &p.deny: raw.Deny} {
		for _, value := range values {
			prefix, err := netip.ParsePrefix(value)
			if err != nil {
				ip, e := netip.ParseAddr(value)
				if e != nil {
					return p, err
				}
				prefix = netip.PrefixFrom(ip, ip.BitLen())
			}
			*dst = append(*dst, prefix.Masked())
		}
	}
	return p, nil
}

func networkConfig() (networkPolicy, error) {
	data := []byte(`{}`)
	if path := os.Getenv("DOM_MIRROR_NETWORK_CONFIG"); path != "" {
		var err error
		data, err = os.ReadFile(path)
		if err != nil {
			return networkPolicy{}, err
		}
	}
	return parseNetworkPolicy(data, os.Getenv("DOM_MIRROR_ALLOW_ADDRESSES"))
}

func (p networkPolicy) permits(ip netip.Addr, dns bool) bool {
	ip = ip.Unmap()
	for _, prefix := range p.deny {
		if prefix.Contains(ip) {
			return false
		}
	}
	if publicIP(ip) {
		return true
	}
	// An operator-named address is trusted as a resolver answer, home or not,
	// never as a direct URL destination.
	if dns && ip.IsGlobalUnicast() && ip.Zone() == "" {
		for _, prefix := range p.allow {
			if prefix.Contains(ip) {
				return true
			}
		}
	}
	return false
}

func (p networkPolicy) lookup(ctx context.Context, name string) ([]netip.Addr, error) {
	// The Go resolver reads /etc/hosts before asking these servers; the answer
	// still passes through permits.
	var err error
	for _, server := range p.servers {
		resolver := net.Resolver{PreferGo: true, Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return new(net.Dialer).DialContext(ctx, network, server)
		}}
		var ips []netip.Addr
		ips, err = resolver.LookupNetIP(ctx, "ip", name)
		if err == nil {
			return ips, nil
		}
	}
	return nil, err
}
