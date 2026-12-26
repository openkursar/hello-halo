package relay

import (
	"errors"
	"github.com/gorilla/websocket"
	"github.com/openkursar/hello-halo/relay/tunnel"
	"github.com/openkursar/hello-halo/relay/web"
	"io"
	"net/http"
	"strconv"
	"strings"
)

func (s *Server) handleBrowser(w http.ResponseWriter, r *http.Request) {
	user := s.authUser(w, r)
	if user == "" {
		return
	}
	path := r.URL.Path
	if strings.HasPrefix(path, "/_halo/") || strings.HasPrefix(path, "/api/relay/") {
		http.NotFound(w, r)
		return
	}
	device, id := s.selection(r, user)
	session := s.browserSession(r, user, device, id)
	upgrade := websocket.IsWebSocketUpgrade(r)
	read := r.Method == "GET" || r.Method == "HEAD"
	if !strings.HasPrefix(path, "/api/") && path != "/ws" {
		if !read || upgrade {
			http.Error(w, "method not allowed", 405)
			return
		}
		base := relayBase(r)
		if !web.ValidPrefix(base) {
			http.Error(w, "invalid prefix", 400)
			return
		}
		if path == "/relay/manage" {
			session = ""
		} else if !strings.HasPrefix(path, "/assets/") && path != "/" && path != "/index.html" && id == "" && (r.Header.Get("Sec-Fetch-Dest") == "document" || strings.Contains(r.Header.Get("Accept"), "text/html")) {
			http.Redirect(w, r, base+"/relay/manage", 302)
			return
		}
		s.cfg.Web.Serve(w, r, base, sessionHTML(session, pageBinding(r, id), s.cfg.Watermark))
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if upgrade != (path == "/ws") || upgrade && r.Method != "GET" || !read && r.Method != "POST" && r.Method != "PATCH" && r.Method != "DELETE" && r.Method != "PUT" && r.Method != "OPTIONS" {
		http.Error(w, "invalid method", 405)
		return
	}
	login := path == "/api/remote/login" && r.Method == "POST"
	if !login && strings.EqualFold(strings.TrimRight(path, "/"), "/api/remote/login") {
		http.NotFound(w, r)
		return
	}
	public := read && (path == "/api/remote/status" || path == "/api/security/policy")
	if id == "" || login && r.Header.Get("X-Halo-Binding") != pageBinding(r, id) {
		writeJSON(w, 409, map[string]any{"success": false, "error": "Device selection changed"})
		return
	}
	// Only audit bound API calls after the method allowlist. Never wrap WS upgrades.
	if !upgrade && s.cfg.Audit != nil {
		response := &auditResponse{ResponseWriter: w}
		w = response
		defer func() {
			if response.status != 0 {
				s.cfg.Audit.Event("http", map[string]any{
					"user": user, "deviceId": device, "method": r.Method, "status": response.status,
				})
			}
		}()
	}
	marker := sessionMarker(session, pageBinding(r, id))
	q := r.URL.Query()
	ticketDownload := read && fileTicket.MatchString(path)
	valid := session != "" && (r.Header.Get("Authorization") == "Bearer "+marker || q.Get("token") == marker || ticketDownload && q.Get("document") == marker)
	if upgrade {
		valid = s.wsTickets.consume(marker, q.Get("ticket"))
	}
	if !login && !public && !valid {
		http.Error(w, "unauthorized", 401)
		return
	}
	c, ok := s.hub.Get(device)
	if !ok || s.cfg.Store.BindingID(user, device) != id {
		http.Error(w, "device offline", 503)
		return
	}
	s.cfg.Sessions.Touch(user, device)
	if upgrade {
		s.bridge(w, r, c, user, device, id, session)
		return
	}
	out := r.Clone(r.Context())
	out.Header = make(http.Header)
	out.Trailer = nil
	for _, k := range []string{"Accept", "Accept-Language", "Content-Type", "Range", "If-Range", "If-None-Match", "If-Modified-Since"} {
		if v := r.Header.Get(k); v != "" {
			out.Header.Set(k, v)
		}
	}
	q.Del("token")
	q.Del("document")
	out.URL.RawQuery = q.Encode()
	if !login && !public {
		out.Header.Set("Authorization", "Bearer "+session)
	}
	res, err := c.RoundTrip(out)
	if err != nil {
		tunnelError(w, err)
		return
	}
	defer res.Body.Close()
	if login {
		if res.StatusCode != http.StatusOK {
			status := res.StatusCode
			if status == http.StatusTooManyRequests {
				// Preserve lockout feedback without forwarding desktop credentials or response bodies.
				if values := res.Header.Values("Retry-After"); len(values) == 1 {
					if seconds, err := strconv.ParseUint(values[0], 10, 32); err == nil {
						w.Header().Set("Retry-After", strconv.FormatUint(seconds, 10))
					}
				}
				writeJSON(w, status, map[string]any{"success": false, "code": "LOCKED", "error": "Too many failed attempts. Try again later."})
				return
			}
			if status < 400 {
				status = http.StatusBadGateway
			}
			writeJSON(w, status, map[string]any{"success": false, "error": "Login failed"})
			return
		}
		data, err := io.ReadAll(io.LimitReader(res.Body, 16385))
		if err != nil || len(data) > 16384 {
			http.Error(w, "invalid login response", 502)
			return
		}
		s.lifecycle.Lock()
		defer s.lifecycle.Unlock()
		if current, _ := s.hub.Get(device); current != c {
			http.Error(w, "connection changed", 409)
			return
		}
		s.finishLogin(w, r, user, device, id, data)
		return
	}
	// Desktop checks the download ticket independently of the browser grant.
	if res.StatusCode == 401 && !public && !login && !ticketDownload {
		_ = s.cfg.Store.RevokeSession(user, device, id, session)
	}
	for _, k := range []string{"Content-Type", "Content-Length", "Content-Range", "Content-Disposition", "Content-Encoding", "Accept-Ranges", "Last-Modified", "ETag", "Retry-After"} {
		if v := res.Header.Get(k); v != "" {
			w.Header().Set(k, v)
		}
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(res.StatusCode)
	var dst io.Writer = w
	if res.ContentLength < 0 || strings.HasPrefix(res.Header.Get("Content-Type"), "text/event-stream") {
		dst = flushWriter{w}
	}
	if _, err := io.Copy(dst, res.Body); err != nil {
		panic(http.ErrAbortHandler)
	}
}

// Capture the browser-facing status, including locally rewritten login errors.
// Unwrap keeps ResponseController.Flush working for streaming responses.
type auditResponse struct {
	http.ResponseWriter
	status int
}

func (w *auditResponse) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w *auditResponse) WriteHeader(status int) {
	if w.status == 0 && status >= 200 {
		w.status = status
	}
	w.ResponseWriter.WriteHeader(status)
}

func (w *auditResponse) Write(p []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(p)
}

type flushWriter struct{ http.ResponseWriter }

func (w flushWriter) Write(b []byte) (int, error) {
	n, err := w.ResponseWriter.Write(b)
	if err == nil {
		err = http.NewResponseController(w.ResponseWriter).Flush()
	}
	return n, err
}
func tunnelError(w http.ResponseWriter, err error) {
	if errors.Is(err, tunnel.ErrBusy) {
		http.Error(w, "busy", 503)
		return
	}
	http.Error(w, "tunnel unavailable", 502)
}
