package relay

import (
	"net/http"
	"net/url"
	"strings"
)

// Handler serves browser requests. Deployments wrap this entire handler with
// their identity middleware, including the offline management page.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/pairing", s.HandlePairing)
	mux.HandleFunc("/api/relay/devices", s.HandleDevices)
	mux.HandleFunc("/api/relay/session", s.HandleSession)
	mux.HandleFunc("/api/relay/ws-ticket", s.issueSocketTicket)
	mux.HandleFunc("/api/relay/select", s.HandleSelect)
	mux.HandleFunc("/api/relay/unbind", s.HandleUnbind)
	// Never forward desktop control requests through the browser fallback.
	mux.Handle("/desktop/", http.NotFoundHandler())
	mux.HandleFunc("/", s.handleBrowser)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" && r.Method != "HEAD" || r.URL.Path == "/ws" {
			origin := r.Header.Get("Origin")
			scheme := "http"
			if r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https" {
				scheme = "https"
			}
			u, err := url.Parse(origin)
			if r.Header.Get("Sec-Fetch-Site") == "cross-site" || origin != "" && (err != nil || !strings.EqualFold(u.Host, r.Host) || u.User != nil || u.Scheme != scheme || u.Path != "" || u.RawQuery != "" || u.Fragment != "") {
				http.Error(w, "invalid origin", 403)
				return
			}
			if strings.HasPrefix(r.URL.Path, "/api/relay/") || r.URL.Path == "/pairing" {
				r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
			}
		}
		mux.ServeHTTP(w, r)
	})
}

// DesktopHandler exposes only the device-facing routes, without a browser fallback.
func (s *Server) DesktopHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/desktop/code", s.HandleDesktopCode)
	mux.HandleFunc("/desktop/claim", s.HandleDesktopClaim)
	mux.HandleFunc("/desktop/ticket", s.HandleTicket)
	return mux
}
