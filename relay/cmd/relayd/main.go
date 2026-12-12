// relayd is the Halo relay server binary.
//
// Two modes:
//
//	relayd        production: browser leg behind a front gateway + desktop leg
//	relayd dev    local loop: adds a dev identity endpoint so the full
//	              path (browser -> relay -> desktop client -> Halo) runs
//	              on one machine without a gateway
//
// Configuration is environment-only (see README.md for the full list).
package main

import (
	"encoding/json"
	"log"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/openkursar/hello-halo/relay/assets"
	"github.com/openkursar/hello-halo/relay/audit"
	"github.com/openkursar/hello-halo/relay/auth"
	"github.com/openkursar/hello-halo/relay/authz"
	"github.com/openkursar/hello-halo/relay/binding"
	"github.com/openkursar/hello-halo/relay/protocol"
	"github.com/openkursar/hello-halo/relay/relay"
	"github.com/openkursar/hello-halo/relay/telemetry"
	"github.com/openkursar/hello-halo/relay/tunnel"
)

func env(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

type app struct {
	relay *relay.Server

	acl *authz.ACL
}

func main() {
	log.SetFlags(log.LstdFlags | log.LUTC)
	mode := "prod"
	if len(os.Args) > 1 && os.Args[1] == "dev" {
		mode = "dev"
	}

	addr := env("RELAY_ADDR", ":8787")
	desktopAddr := env("RELAY_DESKTOP_ADDR", "127.0.0.1:8788")
	// Browser identity: RELAY_AUTH_HEADER names the gateway-injected header
	// carrying the user ID (default X-Remote-User). Deployments with a
	// proprietary scheme build their own binary with a custom
	// auth.AuthProvider — see relay/auth.
	var provider auth.AuthProvider = auth.Header{Name: env("RELAY_AUTH_HEADER", "")}
	if mode == "dev" {
		provider = devAuth{}
	}
	stateFile := env("RELAY_STATE_FILE", "data/bindings.json")
	if err := binding.EnsureDir(stateFile); err != nil {
		log.Fatalf("state dir: %v", err)
	}
	maxUsers, _ := strconv.Atoi(env("RELAY_MAX_USERS", "16"))
	store, err := binding.New(stateFile, maxUsers)
	if err != nil {
		log.Fatalf("binding store: %v", err)
	}

	// An empty trusted list is a dev convenience; production must set IPs.
	trusted := env("RELAY_TRUSTED_IPS", "")
	if trusted == "" && mode != "dev" {
		log.Fatal("RELAY_TRUSTED_IPS is required outside dev mode")
	}
	acl := authz.New(trusted, env("RELAY_NG_SIGN", ""))

	// Audit log: who connected which device, when, from where (JSONL, daily).
	auditDir := env("RELAY_AUDIT_DIR", "logs")
	auditLog := audit.New(auditDir)
	defer auditLog.Close()
	log.Printf("[Relay] audit log dir: %s", auditDir)

	// Telemetry: person/binding/availability events to the Halo telemetry
	// backend (empty endpoint or key = fully disabled, matching the desktop
	// client's semantics). Sessions sweep rides the heartbeat loop.
	telSink := telemetry.New(env("RELAY_TELEMETRY_ENDPOINT", ""), env("RELAY_TELEMETRY_API_KEY", ""))
	defer telSink.Close()
	sessions := telemetry.NewSessions(telSink)
	defer sessions.Close()
	if telSink.Running() {
		log.Printf("[Relay] telemetry enabled (%s %s)", telemetry.ClientVersion, telSink.Endpoint())
		live := telemetry.NewLiveness(telSink, telemetry.HeartbeatInterval)
		defer live.Close()
		go func() {
			for range live.Beats() {
				sessions.Sweep()
			}
		}()
	}

	// UI mirror: the relay serves the desktop's renderer build from a local
	// cache (empty dir name = disable and tunnel every page, the v1 behavior).
	uiCache := (*assets.Cache)(nil)
	if dir := env("RELAY_UI_CACHE", "data/ui-cache"); dir != "" {
		uiCache, err = assets.NewCache(dir)
		if err != nil {
			log.Fatalf("ui cache: %v", err)
		}
		log.Printf("[Relay] UI cache dir: %s", dir)
	}

	srv := relay.New(relay.Config{
		Auth:        provider,
		UI:          uiCache,
		ACL:         acl,
		Store:       store,
		Audit:       auditLog,
		Telemetry:   telSink,
		Sessions:    sessions,
		OfflineHTML: offlinePage,
		PairingHTML: pairingPage,
	}, tunnel.NewHub())

	a := &app{relay: srv, acl: acl}

	browserMux := http.NewServeMux()
	browserMux.HandleFunc("/pairing", func(w http.ResponseWriter, r *http.Request) {
		if mode == "dev" {
			a.handlePairingDev(w, r)
			return
		}
		a.relay.HandlePairing(w, r)
	})
	browserMux.Handle("/", srv.Handler())
	if mode == "dev" {
		dev := http.NewServeMux()
		wrapDev(dev)
		browserMux.Handle("/dev/", dev)

		browserMux.HandleFunc("/dev/status", a.handleDevStatus)
	}
	// Device list + session routing (served by the relay itself, not tunneled)
	browserMux.HandleFunc("/api/relay/devices", srv.HandleDevices)
	browserMux.HandleFunc("/api/relay/session", srv.HandleSession)
	browserMux.HandleFunc("/api/relay/select", srv.HandleSelect)
	browserMux.HandleFunc("/api/relay/unbind", srv.HandleUnbind)

	desktopMux := http.NewServeMux()
	desktopMux.HandleFunc("/desktop/ws", srv.HandleDesktopWS)
	desktopMux.HandleFunc("/desktop/code", srv.HandleDesktopCode)
	desktopMux.HandleFunc("/desktop/claim", srv.HandleDesktopClaim)

	go func() {
		log.Printf("[Relay] desktop leg on %s", desktopAddr)
		if err := http.ListenAndServe(desktopAddr, desktopMux); err != nil {
			log.Fatalf("desktop leg: %v", err)
		}
	}()

	var browserHandler http.Handler = browserMux
	if mode == "dev" {
		log.Printf("[Relay] DEV mode on %s — identity comes from the dev cookie, not a gateway", addr)
	} else {
		log.Printf("[Relay] browser leg on %s (protocol v%d)", addr, protocol.Version)
	}
	// Modest hardening: no ReadHeaderTimeout lets a slow peer hold sockets
	// open indefinitely. No WriteTimeout on purpose — tunneled responses can
	// legitimately take up to the 20s round-trip budget, and the desktop leg
	// carries long-lived WebSockets.
	browserSrv := &http.Server{
		Addr:              addr,
		Handler:           browserHandler,
		ReadHeaderTimeout: 30 * time.Second,
	}
	if err := browserSrv.ListenAndServe(); err != nil {
		log.Fatalf("browser leg: %v", err)
	}
}

// handlePairingDev pairs using the dev identity (shortcut for the real
// /pairing path, which requires a gateway-authenticated request). The user
// comes from the form field (curl/testing) or the dev cookie — SPA pairing
// requests then bind to the signed-in browser user.
func (a *app) handlePairingDev(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if user := r.FormValue("user"); user != "" {
		http.SetCookie(w, &http.Cookie{Name: "dev_user", Value: user, Path: "/"})
	}
	a.relay.HandlePairing(w, r)
}

// handleDevStatus reports relay mode for the dev loop.
func (a *app) handleDevStatus(w http.ResponseWriter, r *http.Request) {
	writeJSONMap(w, http.StatusOK, map[string]string{"mode": "dev"})
}

func writeJSONMap(w http.ResponseWriter, status int, v map[string]string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

const offlinePage = `<!DOCTYPE html>
<html lang="__T_lang__"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>__T_offline_title__</title></head>
<body style="font-family:system-ui,sans-serif;background:#0a0a0a;color:#fff;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0">
<div style="text-align:center">
<h1>__T_offline_h1__</h1>
<p id="devDeviceID" style="color:#bbb;font-family:ui-monospace,SFMono-Regular,monospace;margin:.4rem 0 0">__DEVICE_NAME__</p>
<p style="color:#888">__T_offline_p__</p>
</div></body></html>`

const pairingPage = `<!DOCTYPE html>
<html lang="__T_lang__"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>__T_pair_title__</title></head>
<body style="font-family:system-ui,sans-serif;background:#0a0a0a;color:#fff;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0">
<div style="text-align:center">
<h1>__T_pair_h1__</h1>
<p style="color:#888">__T_pair_p__</p>
<form method="post" action="pairing" style="margin-top:1rem" id="pairForm">
<input name="code" id="pairCode" inputmode="numeric" maxlength="6" placeholder="__T_pair_code_ph__" autocomplete="one-time-code"
 style="padding:1rem;font-size:1.5rem;text-align:center;letter-spacing:0.3em;width:8em;background:rgba(255,255,255,0.05);color:#fff;border:1px solid #333;border-radius:12px">
<p id="pairErr" style="color:#f87171;font-size:0.9rem;min-height:1.4em;margin:0.6rem 0 0" aria-live="polite"></p>
<button type="submit" id="pairGo" style="margin-top:1rem;padding:1rem 2rem;border:none;border-radius:12px;background:linear-gradient(135deg,#667eea,#764ba2);color:#fff;font-size:1rem;width:100%;max-width:300px">__T_pair_go__</button>
</form>
<script>
// Pair without leaving the page: a native POST would swap the whole gate
// for a bare text error (or raw JSON on success). No-JS browsers keep the
// native submit as a functional fallback.
var T=__T_JSON__;
document.getElementById('pairForm').addEventListener('submit',function(e){
e.preventDefault();
var f=e.target,c=document.getElementById('pairCode'),b=document.getElementById('pairGo'),err=document.getElementById('pairErr');
var v=c.value.replace(/\D/g,'').slice(0,6);if(v.length<6)return;
b.disabled=true;err.textContent='';
var base=window.__HALO_RELAY_BASE__||'';
fetch(base+'/pairing',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:'code='+v,credentials:'same-origin'})
.then(function(r){return r.text().then(function(t){return r.ok||t.indexOf('{')>=0?{ok:r.ok,j:(function(){try{return JSON.parse(t)}catch(x){return null}})()}:{ok:false,j:null}})})
.then(function(res){
if(res.ok){location.href=base+'/';return}
b.disabled=false;
err.textContent=T.invalid_code;
})
.catch(function(){b.disabled=false;err.textContent=T.pair_fail});
});
</script>
</div></body></html>`
