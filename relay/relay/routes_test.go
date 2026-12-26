package relay

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestSeparateIngress(t *testing.T) {
	s, _, _ := newTestServer(t)
	browser, desktop := s.Handler(), s.DesktopHandler()
	check := func(h http.Handler, path string, want int) {
		t.Helper()
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
		if w.Code != want {
			t.Errorf("GET %s: got %d, want %d", path, w.Code, want)
		}
	}
	for _, path := range []string{"/desktop/code", "/desktop/claim", "/desktop/ws"} {
		check(browser, path, http.StatusNotFound)
	}
	for _, path := range []string{"/", "/ws", "/relay/manage", "/pairing", "/api/relay/devices", "/api/relay/select", "/api/relay/session", "/api/relay/unbind"} {
		check(desktop, path, http.StatusNotFound)
	}
	check(desktop, "/desktop/code", http.StatusMethodNotAllowed)
	check(browser, "/api/relay/devices", http.StatusUnauthorized)
	check(browser, "/api/relay/select", http.StatusMethodNotAllowed)
}
