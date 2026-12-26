//go:build e2e

package telemetry_test

import (
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/openkursar/hello-halo/relay/auth"
	"github.com/openkursar/hello-halo/relay/authz"
	"github.com/openkursar/hello-halo/relay/binding"
	"github.com/openkursar/hello-halo/relay/relay"
	"github.com/openkursar/hello-halo/relay/telemetry"
	"github.com/openkursar/hello-halo/relay/tunnel"
)

// ELECTRON must name the executable with Node support, not a shell wrapper.
func TestE2ERelayTelemetry(t *testing.T) {
	const user = "sample-user-a"
	const device = "00000000-0000-4000-8000-000000000001"
	type event struct {
		Event string
		Props map[string]any
	}
	var mu sync.Mutex
	events := map[string]event{}
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/events" || r.Header.Get("Authorization") != "Bearer e2e-key" {
			w.WriteHeader(401)
			return
		}
		var b struct {
			Context struct {
				User string `json:"user_id"`
			}
			Events []event
		}
		if err := json.NewDecoder(r.Body).Decode(&b); err != nil {
			t.Error(err)
			w.WriteHeader(400)
			return
		}
		mu.Lock()
		defer mu.Unlock()
		for _, e := range b.Events {
			events[e.Event] = e
			if (e.Event == "relay.pair" || e.Event == "relay.session") && (b.Context.User != user || e.Props["deviceId"] != device) {
				t.Error("wrong telemetry attribution")
			}
		}
		w.Write([]byte(`{"accepted":1}`))
	}))
	defer backend.Close()
	sink := telemetry.New(backend.URL, "e2e-key")
	sessions := telemetry.NewSessions(sink)
	store, err := binding.New(t.TempDir()+"/state", 16)
	if err != nil {
		t.Fatal(err)
	}
	listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	port := listener.Addr().(*net.TCPAddr).Port
	hub := tunnel.NewHub()
	s := relay.New(relay.Config{Auth: auth.Header{}, ACL: authz.New("", ""), Store: store, Telemetry: sink, Sessions: sessions, TunnelPort: port}, hub)
	request := func(h http.Handler, method, path, body, bearer string, cookies []*http.Cookie, want int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		if path == "/api/relay/select" {
			r.Header.Set("Content-Type", "application/json")
		}
		if bearer != "" {
			r.Header.Set("Authorization", "Bearer "+bearer)
		} else {
			r.Header.Set("X-Remote-User", user)
		}
		for _, c := range cookies {
			r.AddCookie(c)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s: %d", path, w.Code)
		}
		return w
	}
	code, key, _, err := store.IssuePairing(device, binding.Metadata{Hostname: "PC", ProductName: "Halo"})
	if err != nil {
		t.Fatal(err)
	}
	request(s.Handler(), "POST", "/pairing", "code="+code, "", nil, 200)
	token, err := store.Claim(device, key)
	if err != nil || token == "" {
		t.Fatal("claim failed")
	}
	w := request(s.DesktopHandler(), "POST", "/desktop/ticket", "version=1&hostname=PC&productName=Halo&deviceId="+device, token, nil, 200)
	var proof struct{ Ticket string }
	if json.Unmarshal(w.Body.Bytes(), &proof) != nil || proof.Ticket == "" {
		t.Fatal("ticket missing")
	}
	fixture := httptest.NewTLSServer(http.NotFoundHandler())
	cert := fixture.TLS.Certificates[0]
	fixture.Close()
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Certificate[0]})
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Getenv("ELECTRON"), "../tunnel/testdata/desktop.cjs", strconv.Itoa(port), base64.StdEncoding.EncodeToString(ca))
	cmd.Env = append(os.Environ(), "ELECTRON_RUN_AS_NODE=1", "TEST_DEVICE="+device, "TEST_TICKET="+proof.Ticket, "TEST_EPOCH="+strings.Repeat("a", 64))
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { cancel(); cmd.Wait() }()
	listener.SetDeadline(time.Now().Add(10 * time.Second))
	raw, err := listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	done := make(chan error, 1)
	go func() {
		done <- s.AcceptTunnel(ctx, tls.Server(raw, &tls.Config{Certificates: []tls.Certificate{cert}, NextProtos: []string{"h2"}, MinVersion: tls.VersionTLS13}))
	}()
	for {
		if _, ok := hub.Get(device); ok {
			break
		}
		select {
		case err := <-done:
			t.Fatalf("tunnel exited: %v", err)
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(10 * time.Millisecond):
		}
	}
	selection := request(s.Handler(), "POST", "/api/relay/select", `{"deviceId":"`+device+`"}`, "", nil, 204)
	request(s.Handler(), "GET", "/api/remote/status", "", "", selection.Result().Cookies(), 200)
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	sessions.Close()
	sink.Close()
	mu.Lock()
	defer mu.Unlock()
	for _, name := range []string{"relay.pair", "relay.session", "relay.desktop_up", "relay.desktop_down"} {
		if _, ok := events[name]; !ok {
			t.Errorf("missing %s", name)
		}
	}
	if count, _ := events["relay.session"].Props["reqCount"].(float64); count < 1 {
		t.Error("missing request count")
	}
}
