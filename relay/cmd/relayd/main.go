// Command relayd serves the reference deployment. Dev identity is opt-in.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/openkursar/hello-halo/relay/audit"
	"github.com/openkursar/hello-halo/relay/auth"
	"github.com/openkursar/hello-halo/relay/authz"
	"github.com/openkursar/hello-halo/relay/binding"
	"github.com/openkursar/hello-halo/relay/relay"
	"github.com/openkursar/hello-halo/relay/telemetry"
	"github.com/openkursar/hello-halo/relay/tunnel"
	"github.com/openkursar/hello-halo/relay/web"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"
)

func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}
func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx); err != nil {
		log.Fatal(err)
	}
}
func run(ctx context.Context) error {
	dev := len(os.Args) == 2 && os.Args[1] == "dev"
	trusted := os.Getenv("RELAY_TRUSTED_IPS")
	var provider auth.AuthProvider = auth.Header{Name: os.Getenv("RELAY_AUTH_HEADER")}
	if dev {
		provider = devAuth{}
	} else if trusted == "" {
		return errors.New("RELAY_TRUSTED_IPS required")
	}
	listener, err := relay.TunnelListener(os.Getenv)
	if err != nil {
		return err
	}
	state := env("RELAY_STATE_FILE", "data/bindings-h2.json")
	if err := binding.EnsureDir(state); err != nil {
		return err
	}
	limit, err := strconv.Atoi(env("RELAY_MAX_USERS", "16"))
	if err != nil || limit < 1 {
		return errors.New("invalid RELAY_MAX_USERS")
	}
	store, err := binding.New(state, limit)
	if err != nil {
		return err
	}
	logger := audit.New(env("RELAY_AUDIT_DIR", "logs"))
	defer logger.Close()
	sink := telemetry.New(os.Getenv("RELAY_TELEMETRY_ENDPOINT"), os.Getenv("RELAY_TELEMETRY_API_KEY"))
	defer sink.Close()
	sessions := telemetry.NewSessions(sink)
	defer sessions.Close()
	if sink.Running() {
		live := telemetry.NewLiveness(sink, telemetry.HeartbeatInterval)
		defer live.Close()
		go func() {
			for range live.Beats() {
				sessions.Sweep()
			}
		}()
	}
	bundle, err := web.Open(env("RELAY_WEB_DIR", "web"))
	if err != nil {
		log.Printf("Web recovery mode: %v", err)
	}
	s := relay.New(relay.Config{Auth: provider, ACL: authz.New(trusted, os.Getenv("RELAY_NG_SIGN")), Store: store, Web: bundle, TunnelPort: listener.Port, Audit: logger, Telemetry: sink, Sessions: sessions, Watermark: env("RELAY_WATERMARK", "0") == "1"}, tunnel.NewHub())
	mux := http.NewServeMux()
	mux.Handle("/", s.Handler())
	if dev {
		d := http.NewServeMux()
		wrapDev(d)
		mux.Handle("/dev/", d)
		mux.HandleFunc("/dev/status", func(w http.ResponseWriter, r *http.Request) { writeJSONMap(w, 200, map[string]string{"mode": "dev"}) })
		mux.HandleFunc("/pairing", func(w http.ResponseWriter, r *http.Request) {
			if r.Method == "POST" {
				if u := r.FormValue("user"); u != "" {
					http.SetCookie(w, &http.Cookie{Name: "dev_user", Value: u, Path: "/"})
					r.AddCookie(&http.Cookie{Name: "dev_user", Value: u})
				}
			}
			s.Handler().ServeHTTP(w, r)
		})
	}
	return s.Run(ctx, listener, func(ctx context.Context) error {
		front := &http.Server{Addr: env("RELAY_ADDR", "127.0.0.1:8787"), Handler: mux, ReadHeaderTimeout: 30 * time.Second}
		back := &http.Server{Addr: env("RELAY_DESKTOP_ADDR", "127.0.0.1:8788"), Handler: s.DesktopHandler(), ReadHeaderTimeout: 30 * time.Second}
		done := make(chan error, 2)
		control, err := listener.ListenDesktop(back.Addr)
		if err != nil {
			return err
		}
		go func() { done <- front.ListenAndServe() }()
		go func() { done <- back.Serve(control) }()
		var failure error
		select {
		case failure = <-done:
		case <-ctx.Done():
		}
		stop, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		return errors.Join(failure, front.Shutdown(stop), back.Shutdown(stop))
	})
}
func writeJSONMap(w http.ResponseWriter, status int, v map[string]string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
