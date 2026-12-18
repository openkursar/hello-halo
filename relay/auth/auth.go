// Package auth defines how the relay authenticates browser requests.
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

// AuthProvider runs after the relay's ACL check. Return an error for
// unauthenticated requests; the relay responds with 401.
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

// Static supplies a fixed identity for testing only.
type Static struct {
	User string
}

func (s Static) Authenticate(r *http.Request) (*Identity, error) {
	if s.User == "" {
		return nil, errNoIdentity
	}
	return &Identity{UserID: s.User}, nil
}

type authError string

func (e authError) Error() string { return string(e) }

const errNoIdentity = authError("no identity on request")
