// Package relay composes the device manager, Web bundle and Halo tunnel.
package relay

import (
	"encoding/json"
	"github.com/openkursar/hello-halo/relay/audit"
	"github.com/openkursar/hello-halo/relay/auth"
	"github.com/openkursar/hello-halo/relay/authz"
	"github.com/openkursar/hello-halo/relay/binding"
	"github.com/openkursar/hello-halo/relay/telemetry"
	"github.com/openkursar/hello-halo/relay/tunnel"
	"github.com/openkursar/hello-halo/relay/web"
	"net"
	"net/http"
	"strings"
	"sync"
)

type Config struct {
	Auth       auth.AuthProvider
	ACL        *authz.ACL
	Store      *binding.Store
	Audit      *audit.Logger
	Telemetry  *telemetry.Sink
	Sessions   *telemetry.Sessions
	Web        *web.Bundle
	TunnelPort int
	Watermark  bool
}
type HubView interface {
	Get(string) (*tunnel.Reverse, bool)
	Publish(string, *tunnel.Reverse)
	Remove(string, *tunnel.Reverse)
}
type Server struct {
	cfg       Config
	hub       HubView
	lifecycle sync.Mutex
	tickets   map[[32]byte]admission
	latest    map[string]admission
	sequence  uint64
	wsTickets socketTickets
}

func New(cfg Config, hub HubView) *Server {
	return &Server{cfg: cfg, hub: hub, tickets: make(map[[32]byte]admission), latest: make(map[string]admission)}
}
func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}
func relayBase(r *http.Request) string {
	p := strings.Trim(r.Header.Get("X-Forwarded-Prefix"), " \t/")
	if p == "" {
		return ""
	}
	return "/" + p
}
func (s *Server) authUser(w http.ResponseWriter, r *http.Request) string {
	if ok, _, _ := s.cfg.ACL.IsTrusted(r); !ok {
		http.Error(w, "untrusted source", 401)
		return ""
	}
	info, err := s.cfg.Auth.Authenticate(r)
	if err != nil || info.UserID == "" {
		http.Error(w, "invalid identity", 401)
		return ""
	}
	return info.UserID
}
func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
