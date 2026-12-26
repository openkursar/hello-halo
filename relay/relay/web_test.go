package relay

import (
	"github.com/openkursar/hello-halo/relay/web"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func TestOfflineWeb(t *testing.T) {
	s, _, _ := newTestServer(t)
	s.hub = nil // no lookup or stream permitted, even for an enrolled user
	if w := browserGet(t, s, "/relay/manage", ""); w.Code != 401 {
		t.Fatal(w.Code)
	}
	if w := browserGet(t, s, "/", "stranger"); w.Code != 503 {
		t.Fatal(w.Code)
	}
	dir := os.Getenv("HALO_TEST_WEB")
	if dir == "" {
		t.Skip("set HALO_TEST_WEB to a built dist-web directory")
	}
	b, err := web.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	s.cfg.Web = b
	for _, path := range []string{"/", "/relay/manage", "/index.html"} {
		r := httptest.NewRequest("GET", path, nil)
		r.Header.Set("X-Remote-User", "sample-user-a")
		r.Header.Set("X-Forwarded-Prefix", "/app")
		w := httptest.NewRecorder()
		s.Handler().ServeHTTP(w, r)
		if w.Code != 200 || !strings.Contains(w.Body.String(), `<base href="/app/">`) || !strings.Contains(w.Body.String(), `name="halo-device-directory-v1"`) {
			t.Fatal(path, w.Code)
		}
		_, rest, ok := strings.Cut(w.Body.String(), `src="./assets/`)
		if !ok {
			t.Fatal("no entry script")
		}
		file, _, _ := strings.Cut(rest, `"`)
		if w := browserGet(t, s, "/assets/"+file, "stranger"); w.Code != 200 {
			t.Fatal(w.Code)
		}
	}
	if w := browserGet(t, s, "/assets/missing.js", "stranger"); w.Code != 404 {
		t.Fatal(w.Code)
	}
}

func TestSessionHTMLWatermarkOptIn(t *testing.T) {
	dir := os.Getenv("HALO_TEST_WEB")
	if dir == "" {
		t.Skip("set HALO_TEST_WEB to a built dist-web directory")
	}
	b, err := web.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, wm := range []bool{false, true} {
		s, _, _ := newTestServer(t)
		s.cfg.Web = b
		s.cfg.Watermark = wm
		r := httptest.NewRequest("GET", "/", nil)
		r.Header.Set("X-Remote-User", "sample-user-a")
		r.Header.Set("X-Forwarded-Prefix", "/app")
		w := httptest.NewRecorder()
		s.Handler().ServeHTTP(w, r)
		if w.Code != 200 {
			t.Fatal(w.Code)
		}
		if strings.Contains(w.Body.String(), `name="halo-relay-watermark"`) != wm {
			t.Fatalf("watermark opt-in meta for enabled=%v", wm)
		}
	}
}
