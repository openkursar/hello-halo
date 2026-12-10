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
		"ws"+strings.TrimPrefix(desktopLegURL, "http")+"/desktop/ws?slug=slug-x&token="+currentToken, nil)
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
// zhangsan -> slug-x. The returned URL is the desktop leg (to be dialed by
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

	code, err := store.IssuePairing("slug-x")
	if err != nil {
		t.Fatal(err)
	}
	_, token, err := store.Pair("zhangsan", code)
	if err != nil {
		t.Fatal(err)
	}
	currentToken = token
	return srv, desktopLeg.URL, token
}

func browserGet(t *testing.T, srv *Server, path, userID string) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest("GET", path, nil)
	r.Header.Set("X-Remote-User", userID)
	w := httptest.NewRecorder()
	srv.Handler().ServeHTTP(w, r)
	return w
}

func TestBrowserOffline(t *testing.T) {
	srv, _, _ := newTestServer(t)
	w := browserGet(t, srv, "/", "zhangsan")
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
		t.Fatalf("expected 428 pairing, got %d", w.Code)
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

// waitSlugReady waits until the relay's hub holds slug-x (the fake's dial
// has been processed by HandleDesktopWS).
func waitSlugReady(t *testing.T, srv *Server) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, ok := srv.hub.Get("slug-x"); ok {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("slug never registered")
}

func TestRequestRoundTrip(t *testing.T) {
	srv, desktopLegURL, _ := newTestServer(t)
	dialFakeDesktop(t, srv, desktopLegURL)
	waitSlugReady(t, srv)

	w := browserGet(t, srv, "/api/remote/status", "zhangsan")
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
	waitSlugReady(t, srv)

	browserSrv := httptest.NewServer(srv.Handler())
	defer browserSrv.Close()
	bws, _, err := websocket.DefaultDialer.Dial(
		"ws"+strings.TrimPrefix(browserSrv.URL, "http")+"/ws",
		http.Header{"X-Remote-User": []string{"zhangsan"}})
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
		"ws"+strings.TrimPrefix(leg.URL, "http")+"/desktop/ws?slug=slug-x&token=wrong", nil)
	if err == nil {
		ws.Close()
		t.Fatal("bad token must be rejected")
	}
	if resp != nil && resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", resp.StatusCode)
	}
}

// TestDesktopPairingFlow walks the production pairing path end to end:
// an unpaired desktop mints a code via /desktop/code, the phone user pairs
// through HandlePairing, and the desktop redeems the token exactly once.
func TestDesktopPairingFlow(t *testing.T) {
	srv, _, _ := newTestServer(t)

	// 1. unpaired desktop asks for a code for a fresh slug
	w := httptest.NewRecorder()
	r := httptest.NewRequest("POST", "/desktop/code", strings.NewReader("slug=host-a"))
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	srv.HandleDesktopCode(w, r)
	if w.Code != 200 {
		t.Fatalf("code: status %d", w.Code)
	}
	var issued struct {
		Code, Slug string
		Taken      bool
	}
	if err := json.Unmarshal(w.Body.Bytes(), &issued); err != nil {
		t.Fatal(err)
	}
	if issued.Taken {
		t.Fatal("fresh slug reported taken")
	}

	// 2. phone user (signed) pairs with that code
	pw := httptest.NewRecorder()
	pr := httptest.NewRequest("POST", "/pairing", strings.NewReader("code="+issued.Code))
	pr.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	pr.Header.Set("X-Remote-User", "lisi")
	srv.HandlePairing(pw, pr)
	if pw.Code != 200 {
		t.Fatalf("pairing: status %d body %s", pw.Code, pw.Body.String())
	}

	// 3. desktop claims its token with the same code
	cw := httptest.NewRecorder()
	cr := httptest.NewRequest("POST", "/desktop/claim", strings.NewReader("slug=host-a&code="+issued.Code))
	cr.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	srv.HandleDesktopClaim(cw, cr)
	if cw.Code != 200 {
		t.Fatalf("claim: status %d body %s", cw.Code, cw.Body.String())
	}
	var claimed struct{ Slug, Token string }
	if err := json.Unmarshal(cw.Body.Bytes(), &claimed); err != nil {
		t.Fatal(err)
	}
	if claimed.Token == "" {
		t.Fatal("empty token")
	}
	if !srv.cfg.Store.CheckToken("host-a", claimed.Token) {
		t.Fatal("claimed token fails CheckToken")
	}

	// 4. one redemption only
	cw2 := httptest.NewRecorder()
	cr2 := httptest.NewRequest("POST", "/desktop/claim", strings.NewReader("slug=host-a&code="+issued.Code))
	cr2.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	srv.HandleDesktopClaim(cw2, cr2)
	if cw2.Code != 403 {
		t.Fatalf("second claim should be 403, got %d", cw2.Code)
	}
}

// TestDesktopCodeSlugRules guards the slug gate and the taken flag.
func TestDesktopCodeSlugRules(t *testing.T) {
	srv, _, _ := newTestServer(t)

	post := func(body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		r := httptest.NewRequest("POST", "/desktop/code", strings.NewReader(body))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		srv.HandleDesktopCode(w, r)
		return w
	}
	if w := post("slug=Bad Slug"); w.Code != 400 {
		t.Fatalf("invalid slug accepted: %d", w.Code)
	}
	// slug-x is enrolled for zhangsan by newTestServer
	var got struct{ Taken bool }
	if err := json.Unmarshal(post("slug=slug-x").Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if !got.Taken {
		t.Fatal("enrolled slug not reported taken")
	}
}

// Device-directory v1 (hello-halo src/shared/remote-device-directory/
// PROTOCOL.md): GET devices must answer the contract shape, POST select
// accepts the v1 JSON body and answers 204, and the legacy form callers
// (the injected switcher, the manage page) keep working unchanged.
func TestDeviceDirectoryV1(t *testing.T) {
	srv, desktopLegURL, _ := newTestServer(t)
	dialFakeDesktop(t, srv, desktopLegURL)
	waitSlugReady(t, srv)

	// The production main wires these onto the browser mux (cmd/relayd);
	// the rig calls the handlers directly, like the pairing tests do. The
	// routing cookie set by select is threaded back into the next devices
	// call the way a real browser session would.
	slugCookie := ""
	getDevices := func() *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		r := httptest.NewRequest("GET", "/api/relay/devices", nil)
		r.Header.Set("X-Remote-User", "zhangsan")
		if slugCookie != "" {
			r.AddCookie(&http.Cookie{Name: relaySlugCookie, Value: slugCookie})
		}
		srv.HandleDevices(w, r)
		return w
	}
	postSelect := func(contentType, body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		r := httptest.NewRequest("POST", "/api/relay/select", strings.NewReader(body))
		r.Header.Set("Content-Type", contentType)
		r.Header.Set("X-Remote-User", "zhangsan")
		srv.HandleSelect(w, r)
		if c := findCookie(w.Result().Cookies(), relaySlugCookie); c != nil {
			slugCookie = c.Value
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
			ID       string `json:"id"`
			Name     string `json:"name"`
			Slug     string `json:"slug"`
			Online   bool   `json:"online"`
			Selected bool   `json:"selected"`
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
		if d.Slug == "" {
			// legacy slug must still be present for the injected switcher.
			t.Fatalf("device missing legacy slug: %+v", d)
		}
	}
	if !dir.Devices[0].Online {
		t.Fatal("device should be online (fake desktop dialed)")
	}

	// --- POST select, v1 JSON body: 204 + no body ---
	pw := postSelect("application/json", `{"deviceId":"slug-x"}`)
	if pw.Code != http.StatusNoContent {
		t.Fatalf("select JSON: expected 204, got %d body %s", pw.Code, pw.Body.String())
	}
	if pw.Body.Len() != 0 {
		t.Fatalf("select JSON: 204 must have no body, got %q", pw.Body.String())
	}
	// The routing cookie moved to the selected slug.
	if c := findCookie(pw.Result().Cookies(), relaySlugCookie); c == nil || c.Value != "slug-x" {
		t.Fatalf("select JSON: routing cookie not set to slug-x: %+v", pw.Result().Cookies())
	}
	// currentDeviceId follows the switch.
	w2 := getDevices()
	var dir2 struct {
		CurrentDeviceID string `json:"currentDeviceId"`
	}
	if err := json.Unmarshal(w2.Body.Bytes(), &dir2); err != nil {
		t.Fatal(err)
	}
	if dir2.CurrentDeviceID != "slug-x" {
		t.Fatalf("currentDeviceId = %q, want slug-x", dir2.CurrentDeviceID)
	}

	// --- POST select, legacy form body: still works (switcher callers) ---
	fw := postSelect("application/x-www-form-urlencoded", "slug=slug-x")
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
	if dir3.CurrentDeviceID != "slug-x" {
		t.Fatalf("after failed select, currentDeviceId = %q, want slug-x", dir3.CurrentDeviceID)
	}
}

// TestInjectedMetaTag: every HTML page the relay serves to browsers (tunnel
// HTML documents, gate page, manage page) declares the device-directory
// meta tag so the Halo web client discovers the directory from the spec
// alone. The tunnel path is exercised through injectRelayMarker directly
// (the test rig's fake desktop answers JSON, not an HTML document).
func TestRelaySession(t *testing.T) {
	srv, _, _ := newTestServer(t)
	r := httptest.NewRequest("GET", "/api/relay/session", nil)
	r.Header.Set("X-Remote-User", "zhangsan")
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
	if !j.Relay || j.User != "zhangsan" || !strings.Contains(j.Watermark, "zhangsan") {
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
	marked := injectRelayMarker(doc, "/base", "")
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
	gw := browserGet(t, srv, "/", "zhangsan") // desktop offline in this rig
	if gw.Code != http.StatusServiceUnavailable {
		t.Fatalf("gate: status %d", gw.Code)
	}
	if !strings.Contains(gw.Body.String(), `name="halo-device-directory-v1"`) {
		t.Fatal("gate page missing directory meta tag")
	}

	// The relay's own manage page.
	mw := httptest.NewRecorder()
	mr := httptest.NewRequest("GET", "/relay/manage", nil)
	mr.Header.Set("X-Remote-User", "zhangsan")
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
