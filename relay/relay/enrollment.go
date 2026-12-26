package relay

import (
	"github.com/openkursar/hello-halo/relay/binding"
	"github.com/openkursar/hello-halo/relay/protocol"
	"github.com/openkursar/hello-halo/relay/telemetry"
	"net/http"
	"strconv"
	"strings"
	"time"
)

func validDesktopVersion(w http.ResponseWriter, versions []string) bool {
	if len(versions) != 1 || versions[0] != strconv.Itoa(protocol.Version) {
		http.Error(w, "unsupported desktop protocol version", 400)
		return false
	}
	return true
}
func desktopForm(w http.ResponseWriter, r *http.Request) bool {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != "POST" {
		http.Error(w, "method not allowed", 405)
		return false
	}
	r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
	if err := r.ParseForm(); err != nil {
		http.Error(w, "invalid form", 400)
		return false
	}
	return validDesktopVersion(w, r.PostForm["version"])
}
func (s *Server) HandleDesktopCode(w http.ResponseWriter, r *http.Request) {
	if !desktopForm(w, r) {
		return
	}
	device := r.PostFormValue("deviceId")
	if len(r.PostForm["claimKey"]) > 1 {
		http.Error(w, "duplicate claim key", 400)
		return
	}
	meta := binding.Metadata{Hostname: r.PostFormValue("hostname"), ProductName: r.PostFormValue("productName")}
	code, key, expires, err := s.cfg.Store.IssueOrResumePairing(device, meta, r.PostFormValue("claimKey"))
	switch err {
	case nil:
	case binding.ErrInvalid:
		http.Error(w, "invalid identity", 400)
		return
	case binding.ErrBound, binding.ErrPending:
		writeJSON(w, 409, map[string]string{"error": err.Error()})
		return
	default:
		http.Error(w, "pairing unavailable", 503)
		return
	}
	s.cfg.Audit.Event("pair_code", map[string]any{"deviceId": device, "ip": clientIP(r)})
	remaining := time.Until(expires)
	if remaining < 0 {
		remaining = 0
	}
	writeJSON(w, 200, map[string]any{"code": code, "claimKey": key, "expiresAt": expires.UnixMilli(), "ttlSeconds": int(remaining.Seconds())})
}
func (s *Server) HandleDesktopClaim(w http.ResponseWriter, r *http.Request) {
	if !desktopForm(w, r) {
		return
	}
	device, key := r.PostFormValue("deviceId"), r.PostFormValue("claimKey")
	if len(key) != 64 {
		http.Error(w, "invalid claim key", 400)
		return
	}
	token, err := s.cfg.Store.Claim(device, key)
	if err != nil {
		http.Error(w, "no claimable token", 403)
		return
	}
	s.cfg.Audit.Event("pair_claim", map[string]any{"deviceId": device, "ip": clientIP(r)})
	writeJSON(w, 200, map[string]string{"deviceId": device, "token": token})
}
func (s *Server) HandlePairing(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		http.Error(w, "method not allowed", 405)
		return
	}
	user := s.authUser(w, r)
	if user == "" {
		return
	}
	code := strings.TrimSpace(r.PostFormValue("code"))
	s.lifecycle.Lock()
	device, _, err := s.cfg.Store.Pair(user, code)
	if err == nil {
		s.disconnect(device)
	}
	s.lifecycle.Unlock()
	if err != nil {
		switch err {
		case binding.ErrNotFound, binding.ErrPairingFailed, binding.ErrBound:
			writeJSON(w, 403, map[string]string{"error": "invalid_code"})
		case binding.ErrCapacity:
			writeJSON(w, 503, map[string]string{"error": "capacity"})
		default:
			writeJSON(w, 503, map[string]string{"error": "unavailable"})
		}
		return
	}
	s.recordEnrollment("pair", user, device, r)
	writeJSON(w, 200, map[string]string{"status": "paired", "deviceId": device})
}
func (s *Server) recordEnrollment(event, user, device string, r *http.Request) {
	s.cfg.Audit.Event(event, map[string]any{"user": user, "deviceId": device, "ip": clientIP(r)})
	s.cfg.Telemetry.Track(telemetry.Event{Name: "relay." + event, User: user, Props: map[string]any{"deviceId": device}})
}
func (s *Server) HandleUnbind(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		http.Error(w, "method not allowed", 405)
		return
	}
	user := s.authUser(w, r)
	if user == "" {
		return
	}
	device := strings.TrimSpace(r.PostFormValue("deviceId"))
	s.lifecycle.Lock()
	defer s.lifecycle.Unlock()
	id := s.cfg.Store.BindingID(user, device)
	if id == "" {
		http.Error(w, "unknown device", 404)
		return
	}
	if r.PostFormValue("bindingId") != id {
		http.Error(w, "stale selection", 409)
		return
	}
	selected, _ := s.selection(r, user)
	if err := s.cfg.Store.Unbind(user, device); err != nil {
		http.Error(w, "unbind failed", 500)
		return
	}
	s.disconnect(device)
	delete(s.latest, device)
	expire := func(name string) { cookie := browserCookie(r, name, ""); cookie.MaxAge = -1; http.SetCookie(w, cookie) }
	expire("halo_rb_" + id)
	if selected == device {
		expire(relayDeviceIDCookie)
	}
	s.recordEnrollment("unbind", user, device, r)
	writeJSON(w, 200, map[string]string{"status": "unbound", "deviceId": device})
}
