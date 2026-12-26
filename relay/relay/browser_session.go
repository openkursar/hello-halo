package relay

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/openkursar/hello-halo/relay/binding"
)

const browserLifetime = int(binding.BrowserLifetime / time.Second)

var browserToken = regexp.MustCompile(`^rb1\.[0-9a-f]{64}\.[0-9a-f]{64}$`)
var fileTicket = regexp.MustCompile(`^/api/artifacts/file/[A-Za-z0-9_-]{43}$`)

func browserCookie(r *http.Request, name, value string) *http.Cookie {
	return &http.Cookie{Name: name, Value: value, Path: "/", HttpOnly: true, Secure: r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https", SameSite: http.SameSiteLaxMode, MaxAge: browserLifetime}
}
func (s *Server) selection(r *http.Request, user string) (string, string) {
	c, err := r.Cookie(relayDeviceIDCookie)
	if err != nil {
		return "", ""
	}
	deviceId, rest, _ := strings.Cut(c.Value, ".")
	id, selection, _ := strings.Cut(rest, ".")
	if _, err := hex.DecodeString(selection); err != nil || len(selection) != 32 || id == "" || id != s.cfg.Store.BindingID(user, deviceId) {
		return "", ""
	}
	return deviceId, id
}
func (s *Server) browserSession(r *http.Request, user, deviceId, id string) string {
	c, err := r.Cookie("halo_rb_" + id)
	if err == nil && s.cfg.Store.Authorized(user, deviceId, id, c.Value) {
		return c.Value
	}
	return ""
}

// JS receives route and session digests, never the grant cookie. A stale tab
// must not silently follow a new device selection.
func pageBinding(r *http.Request, id string) string {
	if id == "" {
		return ""
	}
	cookie, err := r.Cookie(relayDeviceIDCookie)
	if err != nil {
		return ""
	}
	sum := sha256.Sum256([]byte("page:" + cookie.Value))
	return hex.EncodeToString(sum[:])
}
func sessionMarker(session, id string) string {
	if session == "" {
		return ""
	}
	h := sha256.Sum256([]byte("document:" + id + ":" + session))
	return hex.EncodeToString(h[:])
}
func sessionHTML(session, id string, watermark bool) func([]byte) []byte {
	// The watermark meta is only injected when the deployment opted in, so
	// clients on disabled deployments never request session data for it.
	extra := ``
	if watermark {
		extra += `<meta name="halo-relay-watermark" content="1">`
	}
	return func(body []byte) []byte {
		if b := injectDirectoryMeta(body); b != nil {
			body = b
		}
		tag := directoryMetaTag()
		return bytes.Replace(body, []byte(tag), []byte(tag+`<meta name="halo-binding" content="`+id+`">`+extra+`<meta name="halo-session" content="`+sessionMarker(session, id)+`">`), 1)
	}
}
func (s *Server) finishLogin(w http.ResponseWriter, r *http.Request, user, deviceId, id string, body []byte) {
	w.Header().Set("Cache-Control", "no-store")
	var result struct {
		Success bool   `json:"success"`
		Session string `json:"session"`
	}
	if json.Unmarshal(body, &result) != nil || !result.Success || !browserToken.MatchString(result.Session) || s.cfg.Store.Grant(user, deviceId, id, result.Session) != nil {
		writeJSON(w, 409, map[string]any{"success": false, "error": "Device session unavailable"})
		return
	}
	http.SetCookie(w, browserCookie(r, "halo_rb_"+id, result.Session))
	writeJSON(w, 200, map[string]bool{"success": true})
}
func (s *Server) disconnect(deviceId string) {
	if c, ok := s.hub.Get(deviceId); ok {
		s.hub.Remove(deviceId, c)
		c.Close()
	}
}
