package relay

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"github.com/openkursar/hello-halo/relay/auth"
	"github.com/openkursar/hello-halo/relay/authz"
	"github.com/openkursar/hello-halo/relay/binding"
	"github.com/openkursar/hello-halo/relay/tunnel"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

const deviceA = "00000000-0000-4000-8000-000000000001"
const deviceB = "00000000-0000-4000-8000-000000000002"
const alice = "sample-user-a"

func newTestServer(t *testing.T) (*Server, string, string) {
	t.Helper()
	store, err := binding.New(t.TempDir()+"/state", 16)
	if err != nil {
		t.Fatal(err)
	}
	s := New(Config{Store: store, Auth: auth.Header{}, ACL: authz.New("", ""), TunnelPort: 1234}, tunnel.NewHub())
	code, _, _, err := store.IssuePairing(deviceA, binding.Metadata{Hostname: "PC", ProductName: "Halo"})
	if err != nil {
		t.Fatal(err)
	}
	_, token, err := store.Pair(alice, code)
	if err != nil {
		t.Fatal(err)
	}
	return s, store.BindingID(alice, deviceA), token
}
func browserGet(t *testing.T, s *Server, path, user string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("GET", path, nil)
	r.Header.Set("X-Remote-User", user)
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	return w
}
func post(h http.Handler, path, fields, token string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("POST", path, strings.NewReader(fields))
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	r.Header.Set("X-Remote-User", alice)
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}
func TestDesktopPairingFlow(t *testing.T) {
	s, _, _ := newTestServer(t)
	d := s.DesktopHandler()
	fields := "hostname=PC&productName=Halo&deviceId="
	for _, v := range []string{"", "version=2&", "version=1&version=2&"} {
		for _, path := range []string{"code", "claim", "ticket"} {
			if w := post(d, "/desktop/"+path, v+fields+deviceB, ""); w.Code != 400 || !strings.Contains(w.Body.String(), "version") {
				t.Fatal(path, v, w.Code)
			}
		}
	}
	if post(d, "/desktop/ws", "", "").Code != 404 || post(d, "/desktop/code", "version=1&"+fields+deviceA, "").Code != 409 || post(d, "/desktop/code", "version=1&"+fields+"bad", "").Code != 400 {
		t.Fatal("identity or route gate")
	}
	w := post(d, "/desktop/code", "version=1&"+fields+deviceB, "")
	var code struct{ Code, ClaimKey string }
	if json.Unmarshal(w.Body.Bytes(), &code) != nil || len(code.ClaimKey) != 64 {
		t.Fatal(w.Code)
	}
	for _, extra := range []string{"", "&claimKey=" + strings.Repeat("x", 64)} {
		w := post(d, "/desktop/code", "version=1&"+fields+deviceB+extra, "")
		if w.Code != 409 || strings.TrimSpace(w.Body.String()) != `{"error":"pending"}` {
			t.Fatal("reservation exposed without proof")
		}
	}
	w = post(d, "/desktop/code", "version=1&"+fields+deviceB+"&claimKey="+code.ClaimKey, "")
	var resumed struct{ Code, ClaimKey string }
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &resumed) != nil || resumed != code {
		t.Fatal("could not resume reservation")
	}
	if post(s.Handler(), "/pairing", "code=bad", "").Code != 403 || post(s.Handler(), "/pairing", "code="+code.Code, "").Code != 200 {
		t.Fatal("pair")
	}
	claim := func() *httptest.ResponseRecorder {
		return post(d, "/desktop/claim", "version=1&deviceId="+deviceB+"&claimKey="+code.ClaimKey, "")
	}
	var got struct{ Token string }
	if json.Unmarshal(claim().Body.Bytes(), &got) != nil || !s.cfg.Store.CheckToken(deviceB, got.Token) || claim().Code != 403 {
		t.Fatal("claim must be single use")
	}
}
func TestPairingErrors(t *testing.T) {
	for _, reason := range []string{"capacity", "unavailable"} {
		s, _, _ := newTestServer(t)
		file := t.TempDir() + "/state"
		if reason == "unavailable" {
			file = t.TempDir() + "/missing/state"
		}
		store, err := binding.New(file, 1)
		if err != nil {
			t.Fatal(err)
		}
		s.cfg.Store = store
		issue := func(d string) string {
			c, _, _, e := store.IssuePairing(d, binding.Metadata{Hostname: "PC", ProductName: "Halo"})
			if e != nil {
				t.Fatal(e)
			}
			return c
		}
		if reason == "capacity" {
			if _, _, err := store.Pair("other", issue(deviceA)); err != nil {
				t.Fatal(err)
			}
		}
		if w := post(s.Handler(), "/pairing", "code="+issue(deviceB), ""); w.Code != 503 || !strings.Contains(w.Body.String(), reason) {
			t.Fatal(w.Code, w.Body.String())
		}
	}
}
func ticket(t *testing.T, s *Server, token string) string {
	w := post(s.DesktopHandler(), "/desktop/ticket", "version=1&deviceId="+deviceA+"&hostname=PC&productName=Halo", token)
	var v struct {
		Ticket        string
		Version, Port int
	}
	if json.Unmarshal(w.Body.Bytes(), &v) != nil || len(v.Ticket) != 64 || v.Version != 1 || v.Port != s.cfg.TunnelPort {
		t.Fatal("ticket", w.Code)
	}
	return v.Ticket
}
func TestAdmission(t *testing.T) {
	s, id, token := newTestServer(t)
	if post(s.DesktopHandler(), "/desktop/ticket", "version=1&deviceId="+deviceA, "invalid").Code != 401 {
		t.Fatal("bad token")
	}
	p := tunnel.Proof{DeviceID: deviceA, Ticket: ticket(t, s, token), GrantEpoch: strings.Repeat("a", 64)}
	publish, err := s.authorize(p)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.authorize(p); err == nil {
		t.Fatal("replay")
	}
	p.Ticket = ticket(t, s, token)
	if publish(nil) == nil {
		t.Fatal("late activation")
	}
	k := sha256.Sum256([]byte(p.Ticket))
	a := s.tickets[k]
	a.expires = time.Now()
	s.tickets[k] = a
	if _, err = s.authorize(p); err == nil {
		t.Fatal("expired")
	}
	p.Ticket = ticket(t, s, token)
	publish, err = s.authorize(p)
	if err != nil {
		t.Fatal(err)
	}
	if post(s.Handler(), "/api/relay/unbind", "deviceId="+deviceA+"&bindingId="+id, "").Code != 200 || publish(nil) == nil {
		t.Fatal("unbound")
	}
}
func TestDirectoryAndGate(t *testing.T) {
	s, id, _ := newTestServer(t)
	h := s.Handler()
	if w := browserGet(t, s, "/api/relay/devices", alice); !strings.Contains(w.Body.String(), id) || !strings.Contains(w.Body.String(), `"online":false`) {
		t.Fatal(w.Body.String())
	}
	if strings.Contains(browserGet(t, s, "/api/relay/devices", "other").Body.String(), id) {
		t.Fatal("ownership")
	}
	if post(h, "/api/relay/select", "deviceId="+deviceA+"&bindingId="+id, "").Code != 409 {
		t.Fatal("offline")
	}
	for _, path := range []string{"/api/spaces", "/api/remote/login"} {
		if post(h, path, "", "").Code != 409 {
			t.Fatal(path)
		}
	}
	for _, wm := range []bool{false, true} {
		s.cfg.Watermark = wm
		var v struct{ Watermark string }
		if json.Unmarshal(browserGet(t, s, "/api/relay/session", alice).Body.Bytes(), &v) != nil || (v.Watermark == alice) != wm {
			t.Fatal("watermark policy")
		}
	}
	r := httptest.NewRequest("GET", "/spaces/a", nil)
	r.Header.Set("X-Remote-User", "other")
	r.Header.Set("Sec-Fetch-Dest", "document")
	r.Header.Set("X-Forwarded-Prefix", "/app")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 302 || w.Header().Get("Location") != "/app/relay/manage" {
		t.Fatal(w.Code)
	}
	for _, wire := range []string{`{"type":"auth"}`, `{"type":"au\u0074h"}`} {
		if !mayAuthenticate([]byte(wire)) {
			t.Fatal(wire)
		}
	}
	if mayAuthenticate([]byte(`{"type":"subscribe"}`)) {
		t.Fatal("unnecessary parse")
	}
	body := injectDirectoryMeta([]byte(`<head></head><script>document.querySelector('meta[name="halo-device-directory-v1"]')</script>`))
	if !bytes.Contains(body, []byte(directoryMetaTag())) || injectDirectoryMeta(body) != nil || injectDirectoryMeta([]byte("<div>")) != nil || bytes.Count(body, []byte("<script")) != 1 {
		t.Fatal("meta injection")
	}
}
