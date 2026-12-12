//go:build e2e

// E2E check of relay telemetry against a fake backend.
//
//	go test -tags e2e ./internal/telemetry/ -run E2ERelay -v
//
// It boots the full relay stack in-process (relay server + hub + desktop
// leg + a fake desktop client), with the telemetry sink pointed at a local
// fake backend, drives one pairing + tunneled request, then settles and
// asserts the exact relay.* events that reached the backend.
package telemetry_test

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/openkursar/hello-halo/relay/auth"
	"github.com/openkursar/hello-halo/relay/authz"
	"github.com/openkursar/hello-halo/relay/binding"
	"github.com/openkursar/hello-halo/relay/protocol"
	"github.com/openkursar/hello-halo/relay/relay"
	"github.com/openkursar/hello-halo/relay/telemetry"
	"github.com/openkursar/hello-halo/relay/tunnel"
)

func TestE2ERelayTelemetry(t *testing.T) {
	var mu sync.Mutex
	var batches []map[string]any
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/events" || r.Header.Get("Authorization") != "Bearer e2e-key" {
			w.WriteHeader(401)
			return
		}
		body, _ := io.ReadAll(r.Body)
		var b map[string]any
		if err := json.Unmarshal(body, &b); err != nil {
			t.Errorf("bad batch: %v", err)
		}
		mu.Lock()
		batches = append(batches, b)
		mu.Unlock()
		w.WriteHeader(200)
		_, _ = w.Write([]byte(`{"accepted":1}`))
	}))
	defer backend.Close()

	sink := telemetry.New(backend.URL, "e2e-key")
	sessions := telemetry.NewSessions(sink)

	store, err := binding.New(t.TempDir()+"/b.json", 16)
	if err != nil {
		t.Fatal(err)
	}
	srv := relay.New(relay.Config{
		Auth:        auth.Header{},
		ACL:         authz.New("", ""),
		Store:       store,
		Telemetry:   sink,
		Sessions:    sessions,
		OfflineHTML: "<html>offline</html>",
		PairingHTML: "<html>pairing</html>",
	}, tunnel.NewHub())

	desktopLeg := httptest.NewServer(http.HandlerFunc(srv.HandleDesktopWS))
	defer desktopLeg.Close()
	// Pair sample-user-a -> 00000000-0000-4000-8000-000000000001 through the real HTTP pairing endpoint so
	// the telemetry event fires exactly as in production. /pairing is
	// mounted by relayd's main (path-independent), so mirror that here.
	browserMux := http.NewServeMux()
	browserMux.HandleFunc("/pairing", srv.HandlePairing)
	browserMux.Handle("/", srv.Handler())
	browserLeg := httptest.NewServer(browserMux)
	defer browserLeg.Close()

	// Pair sample-user-a -> 00000000-0000-4000-8000-000000000001 through the real HTTP pairing endpoint so
	// the telemetry event fires exactly as in production.
	code, key, err := store.IssuePairing("00000000-0000-4000-8000-000000000001", binding.Metadata{Hostname: "PC", ProductName: "Halo"})
	if err != nil {
		t.Fatal(err)
	}
	pairReq, _ := http.NewRequest("POST", browserLeg.URL+"/pairing", strings.NewReader("code="+code))
	pairReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	pairReq.Header.Set("X-Remote-User", "sample-user-a")
	pairResp, err := http.DefaultClient.Do(pairReq)
	if err != nil {
		t.Fatal(err)
	}
	defer pairResp.Body.Close()
	if pairResp.StatusCode != 200 {
		body, _ := io.ReadAll(pairResp.Body)
		t.Fatalf("pairing: %d %s", pairResp.StatusCode, body)
	}
	token, _ := store.Claim("00000000-0000-4000-8000-000000000001", key)
	if token == "" {
		t.Fatal("no token after pairing")
	}

	// Fake desktop: dial, answer every req with 200, echo WS frames.
	ws, _, err := websocket.DefaultDialer.Dial(
		"ws"+strings.TrimPrefix(desktopLeg.URL, "http")+"/desktop/ws?version=1&hostname=PC&productName=Halo&deviceId=00000000-0000-4000-8000-000000000001", http.Header{"Authorization": []string{"Bearer " + token}})
	if err != nil {
		t.Fatalf("desktop dial: %v", err)
	}
	defer ws.Close()
	desktopDone := make(chan struct{})
	defer close(desktopDone)
	go func() {
		for {
			_, data, err := ws.ReadMessage()
			if err != nil {
				return
			}
			f, err := protocol.Decode(data)
			if err != nil {
				continue
			}
			switch f.T {
			case protocol.TypeReq:
				res := &protocol.Frame{T: protocol.TypeRes, ID: f.ID, S: 200,
					H: map[string]string{"Content-Type": "application/json"}}
				res.SetBody([]byte(`{"ok":true}`))
				sendFrame(ws, res)
			case protocol.TypeWsc:
				sendFrame(ws, &protocol.Frame{T: protocol.TypeWsClose, CID: f.CID, Close: 1000})
			}
		}
	}()

	// Wait until the tunnel is registered, then make one tunneled request.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, ok := tunnel.NewHub().Get("00000000-0000-4000-8000-000000000001"); ok {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	req, _ := http.NewRequest("GET", browserLeg.URL+"/api/remote/status", nil)
	req.Header.Set("X-Remote-User", "sample-user-a")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("tunneled request: %d", resp.StatusCode)
	}

	// Settle sessions + flush the sink: everything tracked must POST.
	sessions.Close()
	sink.Close()

	type evInfo struct {
		user  string
		props map[string]any
	}
	got := map[string]evInfo{}
	mu.Lock()
	defer mu.Unlock()
	for _, b := range batches {
		ctx, _ := b["context"].(map[string]any)
		user := ""
		if ctx != nil {
			if u, ok := ctx["user_id"].(string); ok {
				user = u
			}
		}
		evs, _ := b["events"].([]any)
		for _, raw := range evs {
			m, _ := raw.(map[string]any)
			if m == nil {
				continue
			}
			name, _ := m["event"].(string)
			props, _ := m["props"].(map[string]any)
			if props == nil {
				props = map[string]any{}
			}
			got[name] = evInfo{user: user, props: props}
		}
	}

	for _, name := range []string{"relay.pair", "relay.session", "relay.desktop_up"} {
		if _, ok := got[name]; !ok {
			names := make([]string, 0, len(got))
			for k := range got {
				names = append(names, k)
			}
			t.Errorf("missing event %s (got %v)", name, names)
		}
	}
	se := got["relay.session"]
	if se.user != "sample-user-a" {
		t.Errorf("relay.session user = %q", se.user)
	}
	if se.props["deviceId"] != "00000000-0000-4000-8000-000000000001" {
		t.Errorf("relay.session props = %v", se.props)
	}
	if rc, ok := se.props["reqCount"].(float64); !ok || rc < 1 {
		t.Errorf("reqCount = %v", se.props["reqCount"])
	}
	pu := got["relay.pair"]
	if pu.user != "sample-user-a" || pu.props["deviceId"] != "00000000-0000-4000-8000-000000000001" {
		t.Errorf("relay.pair = %+v", pu)
	}
}

func sendFrame(ws *websocket.Conn, f *protocol.Frame) {
	data, err := protocol.Encode(f)
	if err != nil {
		return
	}
	_ = ws.WriteMessage(websocket.TextMessage, data)
}
