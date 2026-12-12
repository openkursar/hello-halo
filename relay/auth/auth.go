// Package auth defines how the relay authenticates browser-leg requests.
//
// The relay sits behind a front gateway (SSO portal, reverse proxy, VPN
// gateway — anything that fronts the relay's browser leg). Identity is
// asserted to the relay by an AuthProvider; the provider decides where the
// assertion comes from. Two implementations ship:
//
//   - Header: the gateway injects a trusted header (e.g. X-Remote-User)
//     after authenticating the user itself
//   - dev identity used by `relayd dev` (never in production)
//
// Deployments with a proprietary identity scheme implement this interface in
// their own build and pass it to relay.New — the relay core never needs to
// know the scheme.
package auth

import (
	"net/http"
	"strings"
)

// Identity is the authenticated browser user.
type Identity struct {
	// UserID identifies the user across requests. It keys device bindings,
	// audit entries and the watermark.
	UserID string
}

// AuthProvider extracts the user identity from a browser-leg request.
//
// Authenticate is called after the ACL has already verified the request's
// direct peer is a trusted gateway (see the authz package), so a provider
// may trust gateway-injected headers. It must return an error for any
// request it cannot authenticate; the relay turns that into a 401.
type AuthProvider interface {
	Authenticate(r *http.Request) (*Identity, error)
}

// Header authenticates via a gateway-injected header carrying the user ID.
// Only use it behind a gateway that strips client-supplied copies of the
// header and injects its own after authentication — the relay's ACL must
// list that gateway's IP as trusted.
type Header struct {
	// Name is the header to read. Default "X-Remote-User".
	Name string
}

// Authenticate returns the identity from the configured header.
func (h Header) Authenticate(r *http.Request) (*Identity, error) {
	name := h.Name
	if name == "" {
		name = "X-Remote-User"
	}
	user := strings.TrimSpace(r.Header.Get(name))
	if user == "" {
		return nil, errNoIdentity
	}
	return &Identity{UserID: user}, nil
}

// Static always returns the same identity. Dev mode only: `relayd dev` uses
// it to run the whole path on one machine without a gateway.
type Static struct {
	User string
}

// Authenticate returns the fixed identity.
func (s Static) Authenticate(r *http.Request) (*Identity, error) {
	if s.User == "" {
		return nil, errNoIdentity
	}
	return &Identity{UserID: s.User}, nil
}

type authError string

func (e authError) Error() string { return string(e) }

const errNoIdentity = authError("no identity on request")
