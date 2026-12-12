// Package authz enforces the gateway trust boundary: only requests whose
// DIRECT peer is a trusted gateway IP are accepted, and the
// X-Forwarded-For header is never trusted for access decisions.
package authz

import (
	"net"
	"net/http"
	"net/netip"
	"strings"
)

// ACL holds the trusted direct-peer list and the optional ng-sign fingerprint.
type ACL struct {
	trusted map[string]bool
	ngSign  string
}

// New builds an ACL from a comma-separated IP list. Empty list = allow all
// (dev convenience); production config must set explicit gateway IPs.
func New(trustedCSV, ngSign string) *ACL {
	a := &ACL{trusted: map[string]bool{}, ngSign: ngSign}
	for _, ip := range strings.Split(trustedCSV, ",") {
		ip = strings.TrimSpace(ip)
		if ip != "" {
			a.trusted[peerKey(ip)] = true
		}
	}
	return a
}

// IsTrusted reports whether the request's direct peer is a trusted gateway.
// ClientIP is returned for audit logs only, never for decisions.
func (a *ACL) IsTrusted(r *http.Request) (ok bool, directPeer, clientIP string) {
	directPeer, _, _ = net.SplitHostPort(r.RemoteAddr)
	if directPeer == "" {
		directPeer = r.RemoteAddr
	}
	clientIP = xffFirst(r)
	if len(a.trusted) == 0 {
		return true, directPeer, clientIP
	}
	if a.ngSign != "" && r.Header.Get("ng-sign") != a.ngSign {
		return false, directPeer, clientIP
	}
	return a.trusted[peerKey(directPeer)], directPeer, clientIP
}

// Canonicalize IPv6 spelling without stripping zones or merging address families.
func peerKey(ip string) string {
	if strings.Contains(ip, ":") {
		if addr, err := netip.ParseAddr(ip); err == nil {
			return addr.String()
		}
	}
	return ip
}

// xffFirst is for logs only — the first entry is client-controlled.
func xffFirst(r *http.Request) string {
	xff := r.Header.Get("X-Forwarded-For")
	if xff == "" {
		return r.Header.Get("X-Real-IP")
	}
	parts := strings.SplitN(xff, ",", 2)
	return strings.TrimSpace(parts[0])
}
