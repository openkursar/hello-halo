package relay

import (
	"bufio"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/openkursar/hello-halo/relay/audit"
	"github.com/openkursar/hello-halo/relay/tunnel"
)

// Exercise the actual reverse transport, including both WebSocket handshakes.
func auditDesktop(t *testing.T, s *Server) {
	t.Helper()
	desktop := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/_halo/session":
			var challenge struct{ Nonce string }
			json.NewDecoder(r.Body).Decode(&challenge)
			json.NewEncoder(w).Encode(tunnel.Proof{Version: 1, Nonce: challenge.Nonce, DeviceID: deviceA,
				Ticket: "secret-proof", GrantEpoch: "secret-epoch", Capabilities: []string{"http-stream", "ws-connect"}})
		case r.URL.Path == "/_halo/activate":
			w.WriteHeader(204)
		case r.Method == "CONNECT":
			flush := w.(http.Flusher).Flush
			flush()
			upgrade, err := http.ReadRequest(bufio.NewReader(r.Body))
			if err != nil {
				return
			}
			key := sha1.Sum([]byte(upgrade.Header.Get("Sec-WebSocket-Key") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
			fmt.Fprintf(w, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", base64.StdEncoding.EncodeToString(key[:]))
			flush()
			io.Copy(io.Discard, r.Body)
		case r.URL.Path == "/api/remote/login":
			w.WriteHeader(302) // Relay rewrites this to 502.
		default:
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(206)
			io.WriteString(w, "secret-response")
		}
	}))
	desktop.EnableHTTP2 = true
	desktop.StartTLS()
	t.Cleanup(desktop.Close)
	cfg := desktop.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
	cfg.NextProtos = []string{"h2"}
	conn, err := tls.Dial("tcp", desktop.Listener.Addr().String(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	c, err := tunnel.Accept(t.Context(), conn, func(p tunnel.Proof) (func(*tunnel.Reverse) error, error) {
		return func(c *tunnel.Reverse) error { s.hub.Publish(p.DeviceID, c); return nil }, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
}

func TestBrowserAudit(t *testing.T) {
	s, id, _ := newTestServer(t)
	dir := t.TempDir()
	s.cfg.Audit = audit.New(dir)
	defer s.cfg.Audit.Close()
	auditDesktop(t, s)
	const session = "secret-grant"
	if err := s.cfg.Store.Grant(alice, deviceA, id, session); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("GET", "/api/secret-path?ticket=secret-query", nil)
	r.AddCookie(&http.Cookie{Name: relayDeviceIDCookie, Value: deviceA + "." + id + "." + strings.Repeat("a", 32)})
	r.AddCookie(&http.Cookie{Name: "halo_rb_" + id, Value: session})
	binding := pageBinding(r, id)
	marker := sessionMarker(session, binding)
	r.Header.Set("X-Remote-User", alice)
	r.Header.Set("User-Agent", "secret-agent")
	r.Header.Set("Authorization", "Bearer "+marker)
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	if w.Code != 206 || !w.Flushed || w.Body.String() != "secret-response" {
		t.Fatalf("stream status=%d flushed=%v", w.Code, w.Flushed)
	}
	login := httptest.NewRequest("POST", "/api/remote/login", strings.NewReader("secret-password"))
	login.Header = r.Header.Clone()
	login.Header.Set("X-Halo-Binding", binding)
	w = httptest.NewRecorder()
	s.Handler().ServeHTTP(w, login)
	if w.Code != 502 {
		t.Fatalf("login status=%d", w.Code)
	}
	done := make(chan struct{}, 2)
	browser := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		s.Handler().ServeHTTP(w, req)
		done <- struct{}{}
	}))
	defer browser.Close()
	secrets := []string{"secret", id, marker, binding, "192.0.2.1", "127.0.0.1"}
	for range 2 {
		ticket := s.wsTickets.issue(marker)
		secrets = append(secrets, ticket)
		ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(browser.URL, "http")+"/ws?ticket="+ticket, r.Header)
		if err != nil {
			t.Fatal(err)
		}
		ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1000, "secret-close"), time.Now().Add(time.Second))
		ws.Close()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatal("bridge did not close")
		}
	}
	s.cfg.Audit.Close()
	files, err := filepath.Glob(filepath.Join(dir, "audit-*.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	var rows []map[string]any
	for _, file := range files {
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		for _, secret := range secrets {
			if strings.Contains(string(data), secret) {
				t.Fatal("sensitive field in audit log")
			}
		}
		for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
			var row map[string]any
			if err := json.Unmarshal([]byte(line), &row); err != nil {
				t.Fatal(err)
			}
			rows = append(rows, row)
		}
	}
	if len(rows) != 6 {
		t.Fatalf("got %d events", len(rows))
	}
	for i, event := range []string{"http", "http", "ws_open", "ws_close", "ws_open", "ws_close"} {
		row := rows[i]
		if row["event"] != event || row["user"] != alice || row["deviceId"] != deviceA || row["ts"] == nil {
			t.Fatalf("bad identity or event at %d", i)
		}
		if i < 2 {
			if len(row) != 6 || row["method"] != []string{"GET", "POST"}[i] || row["status"] != []float64{206, 502}[i] {
				t.Fatalf("bad HTTP event at %d", i)
			}
		} else if cid, _ := row["cid"].(string); len(row) != 5 || cid == "" {
			t.Fatalf("bad WebSocket event at %d", i)
		}
	}
	if rows[2]["cid"] != rows[3]["cid"] || rows[4]["cid"] != rows[5]["cid"] || rows[2]["cid"] == rows[4]["cid"] {
		t.Fatal("expected one independent cid per WebSocket pair")
	}
}
