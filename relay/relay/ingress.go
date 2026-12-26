package relay

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"errors"
	"github.com/openkursar/hello-halo/relay/binding"
	"github.com/openkursar/hello-halo/relay/telemetry"
	"github.com/openkursar/hello-halo/relay/tunnel"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

type admission struct {
	user, device, id string
	expires          time.Time
	sequence         uint64
}

func (s *Server) HandleTicket(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != "POST" {
		http.Error(w, "method not allowed", 405)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
	if err := r.ParseForm(); err != nil {
		http.Error(w, "invalid form", 400)
		return
	}
	if !validDesktopVersion(w, r.PostForm["version"]) {
		return
	}
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	device := r.PostFormValue("deviceId")
	if !ok || len(r.Header.Values("Authorization")) != 1 || len(token) != 64 {
		http.Error(w, "unauthorized", 401)
		return
	}
	user, id := s.cfg.Store.Enrollment(device, token)
	if id == "" {
		http.Error(w, "unauthorized", 401)
		return
	}
	if s.cfg.TunnelPort < 1 || s.cfg.TunnelPort > 65535 {
		http.Error(w, "tunnel unavailable", 503)
		return
	}
	meta := binding.Metadata{Hostname: r.PostFormValue("hostname"), ProductName: r.PostFormValue("productName")}
	if !binding.ValidIdentity(device, meta) || s.cfg.Store.Refresh(device, token, meta) != nil {
		http.Error(w, "invalid device", 400)
		return
	}
	var raw [32]byte
	rand.Read(raw[:])
	value := hex.EncodeToString(raw[:])
	digest := sha256.Sum256([]byte(value))
	s.lifecycle.Lock()
	now := time.Now()
	for key, a := range s.latest {
		if !now.Before(a.expires) {
			delete(s.latest, key)
		}
	}
	for k, t := range s.tickets {
		if !now.Before(t.expires) || t.device == device {
			delete(s.tickets, k)
		}
	}
	if len(s.tickets) >= 8192 {
		s.lifecycle.Unlock()
		http.Error(w, "busy", 503)
		return
	}
	s.sequence++
	s.tickets[digest] = admission{user, device, id, now.Add(30 * time.Second), s.sequence}
	s.latest[device] = s.tickets[digest]
	s.lifecycle.Unlock()
	writeJSON(w, 200, map[string]any{"version": 1, "ticket": value, "port": s.cfg.TunnelPort})
}
func (s *Server) authorize(p tunnel.Proof) (func(*tunnel.Reverse) error, error) {
	key := sha256.Sum256([]byte(p.Ticket))
	s.lifecycle.Lock()
	a, ok := s.tickets[key]
	delete(s.tickets, key)
	s.lifecycle.Unlock()
	if _, err := hex.DecodeString(p.GrantEpoch); err != nil || !ok || a.device != p.DeviceID || len(p.GrantEpoch) != 64 || !time.Now().Before(a.expires) {
		return nil, binding.ErrNotFound
	}
	return func(c *tunnel.Reverse) error {
		s.lifecycle.Lock()
		defer s.lifecycle.Unlock()
		if s.latest[a.device].sequence != a.sequence || !time.Now().Before(a.expires) {
			return binding.ErrNotFound
		}
		if err := s.cfg.Store.Activate(a.user, a.device, a.id, p.GrantEpoch); err != nil {
			return err
		}
		s.hub.Publish(a.device, c)
		delete(s.latest, a.device)
		return nil
	}, nil
}

func (s *Server) AcceptTunnel(ctx context.Context, conn *tls.Conn) error {
	return s.acceptTunnel(ctx, conn, func() {})
}

func (s *Server) acceptTunnel(ctx context.Context, conn *tls.Conn, admitted func()) error {
	var device string
	c, err := tunnel.Accept(ctx, conn, func(p tunnel.Proof) (func(*tunnel.Reverse) error, error) { device = p.DeviceID; return s.authorize(p) })
	if err != nil {
		return err
	}
	admitted()
	start := time.Now()
	s.cfg.Audit.Event("desktop_up", map[string]any{"deviceId": device})
	s.cfg.Telemetry.Track(telemetry.Event{Name: "relay.desktop_up", Props: map[string]any{"deviceId": device}})
	c.Watch(ctx)
	s.hub.Remove(device, c)
	s.cfg.Audit.Event("desktop_down", map[string]any{"deviceId": device})
	s.cfg.Telemetry.Track(telemetry.Event{Name: "relay.desktop_down", Props: map[string]any{"deviceId": device, "durationMs": time.Since(start).Milliseconds()}})
	return nil
}

// Observe transport loss without racing the HTTP/2 reader for bytes.
type watchedConn struct {
	net.Conn
	end context.CancelFunc
}

func (c *watchedConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	if err != nil {
		c.end()
	}
	return n, err
}

// ServeTunnel owns the dedicated TLS listener and active generations until cancellation.
func (s *Server) ServeTunnel(ctx context.Context, addr, certFile, keyFile string) error {
	cert, err := tls.LoadX509KeyPair(certFile, keyFile)
	if err != nil {
		return err
	}
	l, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	defer l.Close()
	cfg := &tls.Config{Certificates: []tls.Certificate{cert}, NextProtos: []string{"h2"}, MinVersion: tls.VersionTLS13}
	ctx, cancel := context.WithCancel(ctx)
	var wg sync.WaitGroup
	defer wg.Wait()
	defer cancel()
	stop := context.AfterFunc(ctx, func() { l.Close() })
	defer stop()
	slots := make(chan struct{}, 8192)
	candidates := make(chan struct{}, 128)
	for {
		raw, err := l.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) && ctx.Err() != nil {
				return nil
			}
			return err
		}
		select {
		case slots <- struct{}{}:
		default:
			raw.Close()
			continue
		}
		select {
		case candidates <- struct{}{}:
		default:
			<-slots
			raw.Close()
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			release := sync.OnceFunc(func() { <-candidates })
			defer release()
			defer func() { <-slots }()
			defer raw.Close()
			stop := context.AfterFunc(ctx, func() { raw.Close() })
			defer stop()
			generation, end := context.WithCancel(ctx)
			defer end()
			_ = s.acceptTunnel(generation, tls.Server(&watchedConn{raw, end}, cfg), release)
		}()
	}
}
