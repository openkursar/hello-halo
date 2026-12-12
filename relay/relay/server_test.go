package relay

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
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
	"github.com/openkursar/hello-halo/relay/tunnel"
)

func TestAuthFrameFilter(t *testing.T) {
	for _, wire := range []string{`{"type":"auth"}`, `{"type" : "\u0061uth"}`, `{"type":"au\u0074h"}`} {
		if !mayAuthenticate([]byte(wire)) {
			t.Fatal(wire)
		}
	}
	if mayAuthenticate([]byte(`{"type":"subscribe"}`)) {
		t.Fatal("parsed ordinary subscription")
	}
}

func BenchmarkFrameFilter(b *testing.B) {
	data := []byte(`{"type":"terminal:input","payload":{"sessionId":"fixture","data":"hello"}}`)
	for _, fast := range []bool{false, true} {
		b.Run(fmt.Sprint(fast), func(b *testing.B) {
			for i := 0; i < b.N; i++ {
				var msg struct {
					Type    string
					Payload struct{ Token string }
				}
				if !fast || mayAuthenticate(data) {
					_ = json.Unmarshal(data, &msg)
				}
			}
		})
	}
}

// fakeDesktop is a WS client that behaves like the real relay-client:
// it dials the relay's desktop leg, reads frames, answers req with res and
// echoes tunneled-WS open/data/close. It never touches the hub — hub
// bookkeeping belongs to the relay's own HandleDesktopWS.
type fakeDesktop struct {
	wsURL string // the relay's desktop-leg URL to dial
}

func dialFakeDesktop(t *testing.T, srv *Server, desktopLegURL string) {
	t.Helper()
	ws, _, err := websocket.DefaultDialer.Dial(
		"ws"+strings.TrimPrefix(desktopLegURL, "http")+"/desktop/ws?version=1&hostname=PC&productName=Halo&deviceId=00000000-0000-4000-8000-000000000001", http.Header{"Authorization": []string{"Bearer " + currentToken}})
	if err != nil {
		t.Fatalf("fake desktop dial: %v", err)
	}
	t.Cleanup(func() { ws.Close() })

	var sendMu sync.Mutex
	write := func(f *protocol.Frame) {
		data, err := protocol.Encode(f)
		if err != nil {
			t.Errorf("fake encode: %v", err)
			return
		}
		sendMu.Lock()
		defer sendMu.Unlock()
		if err := ws.WriteMessage(websocket.TextMessage, data); err != nil {
			t.Errorf("fake write: %v", err)
		}
	}
	go func() {
		for {
			_, data, err := ws.ReadMessage()
			if err != nil {
				return // test teardown closed the socket
			}
			f, err := protocol.Decode(data)
			if err != nil {
				continue
			}
			switch f.T {
			case protocol.TypeReq:
				res := &protocol.Frame{T: protocol.TypeRes, ID: f.ID, S: 200,
					H: map[string]string{"Content-Type": "application/json"}}
				if f.P == "/api/remote/status" {
					res.SetBody([]byte(`{"success":true,"data":{"enabled":true}}`))
				} else {
					res.SetBody([]byte(fmt.Sprintf(`{"echo":%q,"method":%q}`, f.P, f.M)))
				}
				write(res)
			case protocol.TypeWsc:
				write(&protocol.Frame{T: protocol.TypeWsData, CID: f.CID,
					B64: base64.StdEncoding.EncodeToString([]byte(`{"welcome":true}`))})
				write(&protocol.Frame{T: protocol.TypeWsClose, CID: f.CID, Close: 1000})
			}
		}
	}()
}

// currentToken carries the paired token from newTestServer to the dialer
// (single-test scope; tests are sequential).
var currentToken string

// newTestServer starts the relay with both legs over httptest and pairs
// sample-user-a -> 00000000-0000-4000-8000-000000000001. The returned URL is the desktop leg (to be dialed by
// a fake desktop); browser requests go through srv.Handler().
func newTestServer(t *testing.T) (*Server, string, string) {
	t.Helper()
	store, err := binding.New(t.TempDir()+"/b.json", 16)
	if err != nil {
		t.Fatal(err)
	}
	srv := New(Config{
		Auth:        auth.Header{},
		ACL:         authz.New("", ""),
		Store:       store,
		OfflineHTML: `<!DOCTYPE html><html><head><title>offline</title></head><body>offline</body></html>`,
		PairingHTML: "<html>pairing</html>",
	}, tunnel.NewHub())

	desktopLeg := httptest.NewServer(http.HandlerFunc(srv.HandleDesktopWS))
	t.Cleanup(desktopLeg.Close)

	code, _, err := store.IssuePairing("00000000-0000-4000-8000-000000000001", binding.Metadata{Hostname: "PC", ProductName: "Halo"})
	if err != nil {
		t.Fatal(err)
	}
	_, token, err := store.Pair("sample-user-a", code)
	if err != nil {
		t.Fatal(err)
	}
	currentToken = token
	return srv, desktopLeg.URL, token
}

func TestUnavailableDocument(t *testing.T) {
	s, _, _ := newTestServer(t)
	s.cfg.OfflineHTML = `<html><head></head><body>__T_offline_h1__ __DEVICE_NAME__ __T_offline_p__</body></html>`
	r := httptest.NewRequest("GET", "/", nil)
	r.Header.Set("Accept", "text/html")
	r.Header.Set("Accept-Language", "zh-CN")
	w := httptest.NewRecorder()
	s.serveUnavailable(w, r, "UI mirror unavailable", "sample-user-a", "00000000-0000-4000-8000-000000000001")
	body := w.Body.String()
	if w.Code != 502 || !strings.Contains(body, "暂时无法加载设备界面") || !strings.Contains(body, "PC · Halo") || strings.Contains(body, "__DEVICE_NAME__") {
		t.Fatal("missing device or incorrect failure reason")
	}
}

func TestPairingErrors(t *testing.T) {
	s, _, _ := newTestServer(t)
	for _, tc := range []struct {
		reason string
		status int
		limit  int
	}{
		{"invalid_code", 403, 1}, {"capacity", 503, 1}, {"unavailable", 503, 2},
	} {
		store, err := binding.New(t.TempDir()+"/state", tc.limit)
		if err != nil {
			t.Fatal(err)
		}
		s.cfg.Store = store
		first, _, err := store.IssuePairing("00000000-0000-4000-8000-000000000001", binding.Metadata{Hostname: "PC", ProductName: "Halo"})
		if err != nil {
			t.Fatal(err)
		}
		if _, _, err = store.Pair("first", first); err != nil {
			t.Fatal(err)
		}
		code := "bad"
		if tc.reason == "unavailable" {
			store, err = binding.New(t.TempDir()+"/missing/state", tc.limit)
			if err != nil {
				t.Fatal(err)
			}
			s.cfg.Store = store
		}
		if tc.reason != "invalid_code" {
			code, _, err = store.IssuePairing("00000000-0000-4000-8000-000000000002", binding.Metadata{Hostname: "PC", ProductName: "Halo"})
			if err != nil {
				t.Fatal(err)
			}
		}
		r := httptest.NewRequest("POST", "/pairing", strings.NewReader("code="+code))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		r.Header.Set("X-Remote-User", "second")
		w := httptest.NewRecorder()
		s.HandlePairing(w, r)
		if w.Code != tc.status || strings.TrimSpace(w.Body.String()) != `{"error":"`+tc.reason+`"}` {
			t.Fatalf("%s: %d %s", tc.reason, w.Code, w.Body.String())
		}
	}
}

func browserGet(t *testing.T, srv *Server, path, userID string) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest("GET", path, nil)
	r.Header.Set("X-Remote-User", userID)
	w := httptest.NewRecorder()
	srv.Handler().ServeHTTP(w, r)
	return w
}

func TestBrowserHomeBeforeDeviceSelection(t *testing.T) {
	srv, _, _ := newTestServer(t)
	for _, user := range []string{"sample-user-a", "stranger"} {
		r := httptest.NewRequest("GET", "/", nil)
		r.Header.Set("X-Remote-User", user)
		r.Header.Set("Accept", "text/html")
		r.Header.Set("X-Forwarded-Prefix", "/halo")
		w := httptest.NewRecorder()
		srv.Handler().ServeHTTP(w, r)
		if w.Code != http.StatusFound || w.Header().Get("Location") != "/halo/relay/manage" {
			t.Fatalf("home: %d %s", w.Code, w.Header().Get("Location"))
		}
		page := browserGet(t, srv, "/relay/manage", user)
		if !strings.Contains(page.Body.String(), `id="addBtn"`) {
			t.Fatal("missing pairing entry on management page")
		}
		r.AddCookie(&http.Cookie{Name: relayDeviceIDCookie, Value: "00000000-0000-4000-8000-000000000001." + srv.cfg.Store.BindingID("sample-user-a", "00000000-0000-4000-8000-000000000001")})
		w = httptest.NewRecorder()
		srv.Handler().ServeHTTP(w, r)
		if user == "sample-user-a" && w.Code != http.StatusServiceUnavailable || user == "stranger" && w.Code != http.StatusFound {
			t.Fatalf("selected device: %s got %d", user, w.Code)
		}
	}
}

func TestUnboundDocumentNavigation(t *testing.T) {
	srv, _, _ := newTestServer(t)
	for _, tc := range []struct {
		path, dest, user string
		want             int
	}{
		{"/spaces/one", "document", "stranger", 302},
		{"/spaces/one", "", "stranger", 302},
		{"/spaces/one", "document", "sample-user-a", 503},
		{"/assets/app.js", "script", "stranger", http.StatusPreconditionFailed},
		{"/assets/app.js", "", "stranger", http.StatusPreconditionFailed},
		{"/favicon.ico", "document", "stranger", http.StatusPreconditionFailed},
		{"/api/remote/status", "document", "stranger", http.StatusPreconditionFailed},
		{"/ws", "document", "stranger", http.StatusUnauthorized},
		{"/api/spaces", "document", "stranger", 401},
	} {
		r := httptest.NewRequest("GET", tc.path, nil)
		r.Header.Set("X-Remote-User", tc.user)
		r.Header.Set("X-Forwarded-Prefix", "/halo")
		r.Header.Set("Accept", "text/html")
		r.Header.Set("Sec-Fetch-Dest", tc.dest)
		if tc.path == "/ws" {
			r.Header.Set("Connection", "Upgrade")
			r.Header.Set("Upgrade", "websocket")
		}
		w := httptest.NewRecorder()
		srv.Handler().ServeHTTP(w, r)
		if w.Code != tc.want || (tc.want == 302 && w.Header().Get("Location") != "/halo/relay/manage") {
			t.Errorf("%+v: got %d %s", tc, w.Code, w.Header().Get("Location"))
		}
	}
}

func TestBrowserOffline(t *testing.T) {
	srv, _, _ := newTestServer(t)
	w := browserGet(t, srv, "/", "sample-user-a")
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 offline, got %d: %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "offline") {
		t.Fatalf("expected offline page, got: %s", w.Body.String())
	}
}

func TestUnboundUser(t *testing.T) {
	srv, _, _ := newTestServer(t)
	w := browserGet(t, srv, "/", "stranger")
	if w.Code != http.StatusPreconditionFailed {
		t.Fatalf("expected %d pairing, got %d", http.StatusPreconditionFailed, w.Code)
	}
}

func TestMissingIdentity(t *testing.T) {
	srv, _, _ := newTestServer(t)
	r := httptest.NewRequest("GET", "/", nil)
	r.Header.Set("X-Remote-User", "")
	w := httptest.NewRecorder()
	srv.Handler().ServeHTTP(w, r)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", w.Code)
	}
}

// waitDeviceIDReady waits until the relay's hub holds 00000000-0000-4000-8000-000000000001 (the fake's dial
// has been processed by HandleDesktopWS).
func waitDeviceIDReady(t *testing.T, srv *Server) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, ok := srv.hub.Get("00000000-0000-4000-8000-000000000001"); ok {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("deviceId never registered")
}

func TestRequestRoundTrip(t *testing.T) {
	srv, desktopLegURL, _ := newTestServer(t)
	dialFakeDesktop(t, srv, desktopLegURL)
	waitDeviceIDReady(t, srv)

	w := browserGet(t, srv, "/api/remote/status", "sample-user-a")
	if w.Code != 200 {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `"enabled":true`) {
		t.Fatalf("unexpected body: %s", w.Body.String())
	}
}

func TestTunneledWS(t *testing.T) {
	srv, desktopLegURL, _ := newTestServer(t)
	dialFakeDesktop(t, srv, desktopLegURL)
	waitDeviceIDReady(t, srv)

	browserSrv := httptest.NewServer(srv.Handler())
	defer browserSrv.Close()
	id := srv.cfg.Store.BindingID("sample-user-a", "00000000-0000-4000-8000-000000000001")
	if err := srv.cfg.Store.Grant("sample-user-a", "00000000-0000-4000-8000-000000000001", id, "fixture"); err != nil {
		t.Fatal(err)
	}
	bws, _, err := websocket.DefaultDialer.Dial(
		"ws"+strings.TrimPrefix(browserSrv.URL, "http")+"/ws?document="+sessionMarker("fixture"),
		http.Header{"X-Remote-User": []string{"sample-user-a"}, "Cookie": []string{relayDeviceIDCookie + "=00000000-0000-4000-8000-000000000001." + id + "; halo_rb_" + id + "=fixture"}})
	if err != nil {
		t.Fatalf("browser dial: %v", err)
	}
	defer bws.Close()

	_ = bws.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, msg, err := bws.ReadMessage()
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if !strings.Contains(string(msg), "welcome") {
		t.Fatalf("unexpected ws payload: %s", msg)
	}
	// The fake closes right after echoing; the browser must see the close.
	_, _, err = bws.ReadMessage()
	if err == nil {
		t.Fatal("expected close after echo")
	}
}

func TestDesktopBadToken(t *testing.T) {
	srv, desktopLegURL, _ := newTestServer(t)
	leg := httptest.NewServer(http.HandlerFunc(srv.HandleDesktopWS))
	defer leg.Close()
	_ = srv
	_ = desktopLegURL
	ws, resp, err := websocket.DefaultDialer.Dial(
		"ws"+strings.TrimPrefix(leg.URL, "http")+"/desktop/ws?version=1&hostname=PC&productName=Halo&deviceId=00000000-0000-4000-8000-000000000001", nil)
	if err == nil {
		ws.Close()
		t.Fatal("bad token must be rejected")
	}
	if resp != nil && resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", resp.StatusCode)
	}
}

func TestDesktopVersionRequired(t *testing.T) {
	srv, _, _ := newTestServer(t)
	for _, prefix := range []string{"", "version=2&", "version=1&version=2&"} {
		fields := prefix + "hostname=PC&productName=Halo&deviceId=00000000-0000-4000-8000-000000000002&claimKey=" + strings.Repeat("a", 64)
		for path, handler := range map[string]http.HandlerFunc{"code": srv.HandleDesktopCode, "claim": srv.HandleDesktopClaim, "ws": srv.HandleDesktopWS} {
			r := httptest.NewRequest("POST", "/desktop/"+path, strings.NewReader(fields))
			r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
			if path == "ws" {
				r = httptest.NewRequest("GET", "/desktop/ws?"+fields, nil)
			}
			w := httptest.NewRecorder()
			handler(w, r)
			if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "version") {
				t.Fatalf("%s accepted invalid version %q: %d", path, prefix, w.Code)
			}
		}
	}
}

// TestDesktopPairingFlow walks the production pairing path end to end:
// an unpaired desktop mints a code via /desktop/code, the phone user pairs
// through HandlePairing, and the desktop redeems the token exactly once.
func TestDesktopPairingFlow(t *testing.T) {
	srv, _, _ := newTestServer(t)

	// 1. unpaired desktop asks for a code for a fresh deviceId
	w := httptest.NewRecorder()
	r := httptest.NewRequest("POST", "/desktop/code", strings.NewReader("version=1&hostname=PC&productName=Halo&deviceId=00000000-0000-4000-8000-000000000002"))
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	srv.HandleDesktopCode(w, r)
	if w.Code != 200 {
		t.Fatalf("code: status %d", w.Code)
	}
	var issued struct {
		Code, ClaimKey string
	}
	if err := json.Unmarshal(w.Body.Bytes(), &issued); err != nil {
		t.Fatal(err)
	}
	if len(issued.ClaimKey) != 64 {
		t.Fatal("missing private claim key")
	}

	// 2. phone user (signed) pairs with that code
	pw := httptest.NewRecorder()
	pr := httptest.NewRequest("POST", "/pairing", strings.NewReader("code="+issued.Code))
	pr.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	pr.Header.Set("X-Remote-User", "sample-user-b")
	srv.HandlePairing(pw, pr)
	if pw.Code != 200 {
		t.Fatalf("pairing: status %d body %s", pw.Code, pw.Body.String())
	}

	// 3. desktop claims its token with the same code
	cw := httptest.NewRecorder()
	cr := httptest.NewRequest("POST", "/desktop/claim", strings.NewReader("version=1&deviceId=00000000-0000-4000-8000-000000000002&claimKey="+issued.ClaimKey))
	cr.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	srv.HandleDesktopClaim(cw, cr)
	if cw.Code != 200 {
		t.Fatalf("claim: status %d body %s", cw.Code, cw.Body.String())
	}
	var claimed struct{ DeviceID, Token string }
	if err := json.Unmarshal(cw.Body.Bytes(), &claimed); err != nil {
		t.Fatal(err)
	}
	if claimed.Token == "" {
		t.Fatal("empty token")
	}
	if !srv.cfg.Store.CheckToken("00000000-0000-4000-8000-000000000002", claimed.Token) {
		t.Fatal("claimed token fails CheckToken")
	}

	// 4. one redemption only
	cw2 := httptest.NewRecorder()
	cr2 := httptest.NewRequest("POST", "/desktop/claim", strings.NewReader("version=1&deviceId=00000000-0000-4000-8000-000000000002&claimKey="+issued.ClaimKey))
	cr2.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	srv.HandleDesktopClaim(cw2, cr2)
	if cw2.Code != 403 {
		t.Fatalf("second claim should be 403, got %d", cw2.Code)
	}
}

// TestDesktopCodeDeviceIDRules guards the deviceId gate and the taken flag.
func TestDesktopCodeDeviceIDRules(t *testing.T) {
	srv, _, _ := newTestServer(t)

	post := func(body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		r := httptest.NewRequest("POST", "/desktop/code", strings.NewReader(body))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		srv.HandleDesktopCode(w, r)
		return w
	}
	if w := post("version=1&deviceId=Bad DeviceID"); w.Code != 400 {
		t.Fatalf("invalid deviceId accepted: %d", w.Code)
	}
	if post("version=1&hostname=PC&productName=Halo&deviceId=00000000-0000-4000-8000-000000000001").Code != 409 {
		t.Fatal("enrolled id not protected")
	}
}

// Device-directory v1 (hello-halo src/shared/remote-device-directory/
// PROTOCOL.md): GET devices must answer the contract shape, POST select
// accepts the v1 JSON body and answers 204, and the legacy form callers
// (the injected switcher, the manage page) keep working unchanged.
func TestDeviceDirectoryV1(t *testing.T) {
	srv, desktopLegURL, _ := newTestServer(t)
	dialFakeDesktop(t, srv, desktopLegURL)
	waitDeviceIDReady(t, srv)

	// The production main wires these onto the browser mux (cmd/relayd);
	// the rig calls the handlers directly, like the pairing tests do. The
	// routing cookie set by select is threaded back into the next devices
	// call the way a real browser session would.
	deviceIdCookie := ""
	getDevices := func() *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		r := httptest.NewRequest("GET", "/api/relay/devices", nil)
		r.Header.Set("X-Remote-User", "sample-user-a")
		if deviceIdCookie != "" {
			r.AddCookie(&http.Cookie{Name: relayDeviceIDCookie, Value: deviceIdCookie})
		}
		srv.HandleDevices(w, r)
		return w
	}
	postSelect := func(contentType, body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		r := httptest.NewRequest("POST", "/api/relay/select", strings.NewReader(body))
		r.Header.Set("Content-Type", contentType)
		r.Header.Set("X-Remote-User", "sample-user-a")
		srv.HandleSelect(w, r)
		if c := findCookie(w.Result().Cookies(), relayDeviceIDCookie); c != nil {
			deviceIdCookie = c.Value
		}
		return w
	}

	// --- GET devices: contract shape (plus legacy fields kept) ---
	w := getDevices()
	if w.Code != 200 {
		t.Fatalf("devices: status %d body %s", w.Code, w.Body.String())
	}
	var dir struct {
		CurrentDeviceID *string `json:"currentDeviceId"`
		Devices         []struct {
			ID        string `json:"id"`
			Name      string `json:"name"`
			BindingID string `json:"bindingId"`
			Online    bool   `json:"online"`
			Selected  bool   `json:"selected"`
		} `json:"devices"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &dir); err != nil {
		t.Fatal(err)
	}
	if dir.CurrentDeviceID == nil {
		t.Fatal("currentDeviceId missing (v1 contract)")
	}
	if len(dir.Devices) == 0 {
		t.Fatal("no devices listed")
	}
	for _, d := range dir.Devices {
		if d.ID == "" || d.Name == "" {
			t.Fatalf("device missing v1 id/name: %+v", d)
		}
		if d.BindingID == "" || d.Name != "PC · Halo" {
			t.Fatal("missing device metadata")
		}
	}
	if !dir.Devices[0].Online {
		t.Fatal("device should be online (fake desktop dialed)")
	}

	// --- POST select, v1 JSON body: 204 + no body ---
	pw := postSelect("application/json", `{"deviceId":"00000000-0000-4000-8000-000000000001"}`)
	if pw.Code != http.StatusNoContent {
		t.Fatalf("select JSON: expected 204, got %d body %s", pw.Code, pw.Body.String())
	}
	if pw.Body.Len() != 0 {
		t.Fatalf("select JSON: 204 must have no body, got %q", pw.Body.String())
	}
	// The routing cookie moved to the selected deviceId.
	if c := findCookie(pw.Result().Cookies(), relayDeviceIDCookie); c == nil || c.Value != "00000000-0000-4000-8000-000000000001."+srv.cfg.Store.BindingID("sample-user-a", "00000000-0000-4000-8000-000000000001") {
		t.Fatalf("select JSON: routing cookie not set to 00000000-0000-4000-8000-000000000001: %+v", pw.Result().Cookies())
	}
	// currentDeviceId follows the switch.
	w2 := getDevices()
	var dir2 struct {
		CurrentDeviceID string `json:"currentDeviceId"`
	}
	if err := json.Unmarshal(w2.Body.Bytes(), &dir2); err != nil {
		t.Fatal(err)
	}
	if dir2.CurrentDeviceID != "00000000-0000-4000-8000-000000000001" {
		t.Fatalf("currentDeviceId = %q, want 00000000-0000-4000-8000-000000000001", dir2.CurrentDeviceID)
	}

	// --- POST select, legacy form body: still works (switcher callers) ---
	fw := postSelect("application/x-www-form-urlencoded", "deviceId=00000000-0000-4000-8000-000000000001&bindingId="+srv.cfg.Store.BindingID("sample-user-a", "00000000-0000-4000-8000-000000000001"))
	if fw.Code != http.StatusNoContent {
		t.Fatalf("select form: expected 204, got %d body %s", fw.Code, fw.Body.String())
	}

	// --- POST select unknown device: not switched (non-2xx) ---
	uw := postSelect("application/json", `{"deviceId":"nope"}`)
	if uw.Code == 204 || uw.Code/100 == 2 {
		t.Fatalf("select unknown: expected non-2xx, got %d", uw.Code)
	}
	// Session stayed on the previous device.
	w3 := getDevices()
	var dir3 struct {
		CurrentDeviceID string `json:"currentDeviceId"`
	}
	if err := json.Unmarshal(w3.Body.Bytes(), &dir3); err != nil {
		t.Fatal(err)
	}
	if dir3.CurrentDeviceID != "00000000-0000-4000-8000-000000000001" {
		t.Fatalf("after failed select, currentDeviceId = %q, want 00000000-0000-4000-8000-000000000001", dir3.CurrentDeviceID)
	}
}

func TestRelaySession(t *testing.T) {
	srv, _, _ := newTestServer(t)
	r := httptest.NewRequest("GET", "/api/relay/session", nil)
	r.Header.Set("X-Remote-User", "sample-user-a")
	w := httptest.NewRecorder()
	srv.HandleSession(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("session: status %d", w.Code)
	}
	var j struct {
		Relay     bool   `json:"relay"`
		User      string `json:"user"`
		Watermark string `json:"watermark"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &j); err != nil {
		t.Fatalf("session: bad json: %v", err)
	}
	if !j.Relay || j.User != "sample-user-a" || !strings.Contains(j.Watermark, "sample-user-a") {
		t.Fatalf("session: unexpected payload %+v", j)
	}
}

func TestInjectDirectoryMetaScriptLiteralNoFalsePositive(t *testing.T) {
	// Regression: pages whose own scripts reference the tag via
	// querySelector('meta[name="halo-device-directory-v1"]') must still
	// receive the injected meta — the idempotency check matches the tag
	// form, not the bare attribute name (this exact false positive made
	// the relay skip the desktop access-code gate page).
	body := []byte(`<html><head><title>g</title></head><body>
<script>document.querySelector('meta[name="halo-device-directory-v1"]')</script>
</body></html>`)
	got := injectDirectoryMeta(body)
	if got == nil {
		t.Fatal("expected injection despite querySelector literal, got nil")
	}
	if !bytes.Contains(got, []byte(`<meta name="halo-device-directory-v1" content=`)) {
		t.Fatal("injected meta tag missing")
	}
}

func TestInjectDirectoryMetaOnly(t *testing.T) {
	doc := []byte("<!DOCTYPE html><html><head><title>app</title></head><body></body></html>")
	marked := injectDirectoryMeta(doc)
	if marked == nil {
		t.Fatal("injectDirectoryMeta returned nil for a plain HTML document")
	}
	ms := string(marked)
	if !strings.Contains(ms, `name="halo-device-directory-v1"`) {
		t.Fatal("tunneled document missing directory meta tag")
	}
	// The whole point of the meta-only tunnel: no scripts, no watermark
	// markup, no globals — nothing executable may come from the relay.
	for _, bad := range []string{"<script", "__HALO_RELAY__", "halo-relay-fab", "__HALO_RELAY_WM__"} {
		if strings.Contains(ms, bad) {
			t.Fatalf("tunneled document must not contain %q: %.200s", bad, ms)
		}
	}
	// Idempotent: a document that already declares the tag passes through.
	again := injectDirectoryMeta(marked)
	if again != nil {
		t.Fatal("injectDirectoryMeta must skip documents that already declare the tag")
	}
	// No <head>: passes through untouched.
	if frag := injectDirectoryMeta([]byte("<div>fragment</div>")); frag != nil {
		t.Fatal("injectDirectoryMeta must return nil for fragments")
	}
}

func TestInjectedMetaTag(t *testing.T) {
	srv, _, _ := newTestServer(t)

	// A tunneled HTML document (what the SPA shell is, in production):
	// injectRelayMarker must add the meta tag right after <head>.
	doc := []byte("<!DOCTYPE html><html><head><title>app</title></head><body></body></html>")
	marked := injectRelayMarker(doc, "/base", "", "en")
	if marked == nil {
		t.Fatal("injectRelayMarker returned nil for a plain HTML document")
	}
	if !strings.Contains(string(marked), `name="halo-device-directory-v1"`) {
		t.Fatal("tunneled document missing directory meta tag")
	}
	if !strings.Contains(string(marked), `content="./api/relay/"`) {
		t.Fatal("meta tag content is not the relative ./api/relay/")
	}
	// The meta tag must sit inside <head>, before the first script the
	// relay injects (the web client reads it via DOM query, and keeping it
	// in-head is what a real document requires).
	headAt := strings.Index(string(marked), "<head>")
	metaAt := strings.Index(string(marked), `name="halo-device-directory-v1"`)
	scriptAt := strings.Index(string(marked), "<script")
	if headAt < 0 || metaAt < headAt || (scriptAt >= 0 && metaAt > scriptAt) {
		t.Fatalf("meta tag not in <head> before scripts: head=%d meta=%d script=%d", headAt, metaAt, scriptAt)
	}

	// The gate page (offline desktop) is served through the same injector.
	gw := browserGet(t, srv, "/", "sample-user-a") // desktop offline in this rig
	if gw.Code != http.StatusServiceUnavailable {
		t.Fatalf("gate: status %d", gw.Code)
	}
	if !strings.Contains(gw.Body.String(), `name="halo-device-directory-v1"`) {
		t.Fatal("gate page missing directory meta tag")
	}

	// The relay's own manage page.
	mw := httptest.NewRecorder()
	mr := httptest.NewRequest("GET", "/relay/manage", nil)
	mr.Header.Set("X-Remote-User", "sample-user-a")
	srv.Handler().ServeHTTP(mw, mr)
	if mw.Code != 200 {
		t.Fatalf("manage: status %d", mw.Code)
	}
	if !strings.Contains(mw.Body.String(), `name="halo-device-directory-v1"`) {
		t.Fatal("manage page missing directory meta tag")
	}
}

func findCookie(cookies []*http.Cookie, name string) *http.Cookie {
	for _, c := range cookies {
		if c.Name == name {
			return c
		}
	}
	return nil
}
