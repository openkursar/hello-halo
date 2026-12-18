package main

import (
	"net/http"
	"strings"

	"github.com/openkursar/hello-halo/relay/auth"
)

// devAuth is the dev-mode AuthProvider: identity comes from a dev cookie
// set by /dev/enter (default "devuser"). Production deployments must use a
// real provider — identity assertions always come from the front gateway.
type devAuth struct{}

func (devAuth) Authenticate(r *http.Request) (*auth.Identity, error) {
	user := ""
	if c, err := r.Cookie("dev_user"); err == nil {
		user = strings.TrimSpace(c.Value)
	}
	if user == "" {
		user = "devuser"
	}
	return &auth.Identity{UserID: user}, nil
}

func wrapDev(mux *http.ServeMux) {
	// These endpoints simulate gateway sign-in and sign-out.
	mux.HandleFunc("/dev/enter", func(w http.ResponseWriter, r *http.Request) {
		user := strings.TrimSpace(r.URL.Query().Get("user"))
		if user == "" {
			http.Error(w, "missing user", http.StatusBadRequest)
			return
		}
		http.SetCookie(w, &http.Cookie{Name: "dev_user", Value: user, Path: "/"})
		target := r.URL.Query().Get("next")
		if target == "" {
			target = "/"
		}
		http.Redirect(w, r, target, http.StatusFound)
	})

	mux.HandleFunc("/dev/exit", func(w http.ResponseWriter, r *http.Request) {
		http.SetCookie(w, &http.Cookie{Name: "dev_user", Value: "", Path: "/", MaxAge: -1})
		target := r.URL.Query().Get("next")
		if target == "" {
			target = "/dev/enter"
		}
		http.Redirect(w, r, target, http.StatusFound)
	})
}
