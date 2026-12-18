package authz

import (
	"net"
	"net/http/httptest"
	"testing"
)

func TestTrustedDirectPeer(t *testing.T) {
	acl := New("2001:0DB8:0000:0000:0000:0000:0000:0001, fe80::1%eth0, 192.0.2.1", "check")
	for _, tc := range []struct {
		peer, sign string
		want       bool
	}{
		{"2001:db8::1", "check", true},
		{"2001:db8::2", "check", false},
		{"2001:db8::1", "wrong", false},
		{"fe80::1%eth0", "check", true},
		{"fe80::1%eth1", "check", false},
		{"192.0.2.1", "check", true},
		{"::ffff:192.0.2.1", "check", false},
	} {
		r := httptest.NewRequest("GET", "/", nil)
		r.RemoteAddr = net.JoinHostPort(tc.peer, "1234")
		r.Header.Set("ng-sign", tc.sign)
		r.Header.Set("X-Forwarded-For", "192.0.2.1")
		if ok, peer, _ := acl.IsTrusted(r); ok != tc.want || peer != tc.peer {
			t.Errorf("%+v: trusted=%v peer=%s", tc, ok, peer)
		}
	}
}
