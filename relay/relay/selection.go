package relay

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
)

const relayDeviceIDCookie = "halo_route_v1"

func (s *Server) HandleSelect(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		http.Error(w, "method not allowed", 405)
		return
	}
	user := s.authUser(w, r)
	if user == "" {
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
	var body struct {
		DeviceID string `json:"deviceId"`
	}
	jsonRequest := strings.HasPrefix(r.Header.Get("Content-Type"), "application/json")
	if jsonRequest {
		if json.NewDecoder(r.Body).Decode(&body) != nil {
			http.Error(w, "invalid selection", 400)
			return
		}
	} else {
		body.DeviceID = r.PostFormValue("deviceId")
	}
	device := strings.TrimSpace(body.DeviceID)
	s.lifecycle.Lock()
	defer s.lifecycle.Unlock()
	id := s.cfg.Store.BindingID(user, device)
	if id == "" {
		http.Error(w, "unknown device", 404)
		return
	}
	if !jsonRequest && r.PostFormValue("bindingId") != id {
		http.Error(w, "stale selection", 409)
		return
	}
	if _, ok := s.hub.Get(device); !ok {
		http.Error(w, "device offline", 409)
		return
	}
	if current, currentID := s.selection(r, user); current == device && currentID == id {
		w.WriteHeader(204)
		return
	}
	var nonce [16]byte
	rand.Read(nonce[:])
	http.SetCookie(w, browserCookie(r, relayDeviceIDCookie, device+"."+id+"."+hex.EncodeToString(nonce[:])))
	w.WriteHeader(204)
}
func (s *Server) HandleSession(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" {
		http.Error(w, "method not allowed", 405)
		return
	}
	user := s.authUser(w, r)
	if user == "" {
		return
	}
	device, id := s.selection(r, user)
	w.Header().Set("Cache-Control", "no-store")
	wm := ""
	if s.cfg.Watermark {
		wm = user
	}
	writeJSON(w, 200, map[string]any{"relay": true, "user": user, "watermark": wm, "document": sessionMarker(s.browserSession(r, user, device, id), pageBinding(r, id))})
}
func directoryMetaTag() string {
	return `<meta name="halo-device-directory-v1" content="./api/relay/">`
}
func injectDirectoryMeta(body []byte) []byte {
	low := bytes.ToLower(body)
	i := bytes.Index(low, []byte("<head"))
	if i < 0 {
		return nil
	}
	end := bytes.IndexByte(low[i:], '>')
	if end < 0 {
		return nil
	}
	at := i + end + 1
	if bytes.Contains(low[at:], []byte(`<meta name="halo-device-directory-v1"`)) {
		return nil
	}
	out := append([]byte(nil), body[:at]...)
	out = append(out, directoryMetaTag()...)
	return append(out, body[at:]...)
}
