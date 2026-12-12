// Package relay wires the browser-facing HTTP entry and the desktop-facing
// WebSocket endpoint into one server.
//
// Browser leg (behind a front gateway): every request must authenticate
// from a trusted gateway; the decrypted userid maps to a deviceId via the
// binding store; the request is framed and sent down that deviceId's tunnel.
//
// Desktop leg (intranet, direct): the desktop dials /desktop/ws with its
// deviceId and device token; a valid token registers the socket in the hub.
package relay

import (
	"bytes"
	"compress/flate"
	"compress/gzip"
	"encoding/json"
	"html"
	"io"
	"log"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/openkursar/hello-halo/relay/assets"
	"github.com/openkursar/hello-halo/relay/audit"
	"github.com/openkursar/hello-halo/relay/auth"
	"github.com/openkursar/hello-halo/relay/authz"
	"github.com/openkursar/hello-halo/relay/binding"
	"github.com/openkursar/hello-halo/relay/protocol"
	"github.com/openkursar/hello-halo/relay/telemetry"
	"github.com/openkursar/hello-halo/relay/tunnel"
)

// Config carries everything the server needs.
type Config struct {
	// Auth extracts the browser user identity (see the auth package).
	Auth  auth.AuthProvider
	ACL   *authz.ACL
	Store *binding.Store
	// Audit receives connection/usage events (nil = no auditing).
	Audit *audit.Logger
	// Telemetry receives person/binding/availability events for the Halo
	// telemetry backend (nil = no reporting). The relay reports only what
	// it alone knows — who used which device and for how long — never
	// per-request traffic the desktop client already reports.
	Telemetry *telemetry.Sink
	// Sessions folds tunneled requests into per-(user, deviceId) usage
	// sessions feeding Telemetry (nil = no sessions).
	Sessions *telemetry.Sessions

	// OfflineHTML answers the browser when the desktop tunnel is down.
	OfflineHTML string
	// PairingHTML answers an unbound userid (shows the pairing form).
	PairingHTML string

	// UI, when set, lets the relay serve the renderer build from a local
	// mirror instead of tunneling every page (see the assets package).
	// Non-/api requests are served from it once a mirror is synced; /api/*
	// and WebSockets always go through the tunnel.
	UI *assets.Cache
}

// Server is the assembled relay.
type Server struct {
	cfg       Config
	hub       HubView
	wsUpgr    websocket.Upgrader
	lifecycle sync.Mutex // serialize enrollment changes with desktop registration
}

// clientIP extracts the originating IP for audit/identity headers: the
// first X-Forwarded-For hop when a proxy supplies one, else RemoteAddr's host.
func clientIP(r *http.Request) string {
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		if i := strings.IndexByte(xff, ','); i >= 0 {
			return strings.TrimSpace(xff[:i])
		}
		return strings.TrimSpace(xff)
	}
	host := r.RemoteAddr
	if i := strings.LastIndexByte(host, ':'); i >= 0 {
		host = host[:i]
	}
	return strings.TrimSpace(host)
}

// writeTimeout bounds every WebSocket write on the desktop leg. It must
// comfortably exceed the heartbeat interval but stay well under it times
// the dead-connection detection window (90s).
const writeTimeout = 10 * time.Second

// gunzip decodes one gzip member (bodies here are single-shot buffers, not
// streams). Callers treat failure as "leave the body untouched".
func gunzip(b []byte) ([]byte, error) {
	zr, err := gzip.NewReader(bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	return io.ReadAll(zr)
}

// inflate decodes a raw deflate body (see gunzip for the contract).
func inflate(b []byte) ([]byte, error) {
	return io.ReadAll(flate.NewReader(bytes.NewReader(b)))
}

// HubView is the slice of the hub the server needs (test seam).
type HubView interface {
	Get(deviceId string) (*tunnel.Conn, bool)
	Register(deviceId string, send func(*protocol.Frame) error) *tunnel.Conn
	Unregister(c *tunnel.Conn)
}

func New(cfg Config, hub HubView) *Server {
	return &Server{
		cfg: cfg,
		hub: hub,
		wsUpgr: websocket.Upgrader{
			ReadBufferSize:  32 << 10,
			WriteBufferSize: 32 << 10,
			// The desktop leg is intranet-only and token-authenticated;
			// origin checking applies to browsers, not to it.
			CheckOrigin: func(*http.Request) bool { return true },
		},
	}
}

// hopHeaders are stripped in both directions (RFC 2616 hop-by-hop).
var hopHeaders = map[string]bool{
	"Connection": true, "Keep-Alive": true, "Proxy-Authenticate": true,
	"Proxy-Authorization": true, "Te": true, "Trailer": true,
	"Transfer-Encoding": true, "Upgrade": true,
}

// Handler returns the browser-facing mux.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	// Relay-served device management page: works even when every desktop is
	// offline, because the bindings live on the relay. The fab's manage
	// button and the gate pages link here.
	mux.HandleFunc("/relay/manage", s.HandleManagePage)
	mux.HandleFunc("/", s.handleBrowser)
	return mux
}

// HandleManagePage serves the relay's own "my devices" page — list, switch,
// unbind and pair, all against the relay's /api/relay/* endpoints. Styled
// after Halo's dark theme; self-contained (no host CSS to lean on).
func (s *Server) HandleManagePage(w http.ResponseWriter, r *http.Request) {
	// Same trust check as the API endpoints so the page is not served to
	// untrusted peers (the data itself is fetched with credentials).
	if ok, _, _ := s.cfg.ACL.IsTrusted(r); !ok {
		http.Error(w, "untrusted source", http.StatusUnauthorized)
		return
	}
	// Watermark identity: the data endpoints re-authenticate themselves;
	// here a failure just means the watermark reads "unknown".
	wm := watermarkContent("")
	if info, err := s.cfg.Auth.Authenticate(r); err == nil {
		wm = watermarkContent(info.UserID)
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	// managePageHTML has its own <head>; the directory meta tag is inside it
	// (see the constant), so only the base script is prepended here. The
	// template's __T_*__ tokens carry the chosen language, and __T_JSON__
	// hands the same table to the page's runtime strings (status labels,
	// error toasts).
	lang := pageLang(r)
	page := replaceTokens([]byte(managePageHTML), lang)
	page = bytes.ReplaceAll(page, []byte("__T_JSON__"), []byte(relayUIJSON(lang)))
	_, _ = w.Write([]byte(baseScript(relayBase(r)) + watermarkScript(wm) + string(page)))
}

const managePageHTML = `<!DOCTYPE html>
<html lang="__T_lang__"><head><meta charset="utf-8">
<meta name="halo-device-directory-v1" content="./api/relay/">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<title>__T_my_devices__ - Halo</title>
<style>
/* Mirrors hello-halo's ServerListPage RelayDeviceList (globals.css tokens). */
:root{--background:0 0% 100%;--card:220 14% 98%;--foreground:224 71% 4%;--primary:217 91% 55%;--primary-foreground:0 0% 100%;--muted-foreground:220 9% 46%;--border:220 12% 89%;--destructive:0 72% 51%;--destructive-foreground:0 0% 100%;--halo-success:142 71% 40%}
@media(prefers-color-scheme:dark){:root{--background:220 14% 11%;--card:220 12% 15%;--foreground:210 20% 98%;--primary:217 91% 60%;--primary-foreground:0 0% 100%;--muted-foreground:218 11% 65%;--border:220 10% 26%;--destructive:0 62% 50%;--destructive-foreground:0 0% 100%;--halo-success:142 71% 45%}}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{height:100%}
body{margin:0;font-family:system-ui,sans-serif;background:hsl(var(--background));color:hsl(var(--foreground));display:flex;flex-direction:column}
.app{flex:1;display:flex;flex-direction:column;min-height:100vh;max-width:520px;margin:0 auto;width:100%;position:relative}
header{flex-shrink:0;padding:max(16px,env(safe-area-inset-top)) 24px 12px}
h1{font-size:24px;font-weight:600;margin:0}
.sub{font-size:14px;color:hsl(var(--muted-foreground));margin:4px 0 0}
main{flex:1;overflow-y:auto;padding:0 16px 16px}
.err{font-size:14px;color:hsl(var(--destructive));padding:8px;margin:0}
.loading,.empty{display:flex;flex-direction:column;align-items:center;justify-content:center;padding:64px 24px;text-align:center;color:hsl(var(--muted-foreground))}
.empty .t{font-size:16px;color:hsl(var(--foreground));font-weight:500;margin:12px 0 0}
.empty .d{font-size:14px;margin-top:4px;max-width:260px}
.spin{animation:rot 1s linear infinite}
@keyframes rot{to{transform:rotate(360deg)}}
.card{position:relative;width:100%;display:flex;align-items:center;gap:16px;padding:16px;background:hsl(var(--card));border:1px solid hsl(var(--border));border-radius:12px;text-align:left;cursor:pointer;transition:opacity .2s;user-select:none;margin-bottom:12px}
.card.dis{opacity:.6;cursor:default}
.ico{flex-shrink:0;width:48px;height:48px;border-radius:50%;background:hsl(var(--primary)/.1);display:flex;align-items:center;justify-content:center;color:hsl(var(--primary))}
.info{flex:1;min-width:0}
.name{display:flex;align-items:center;font-size:16px;font-weight:500;white-space:nowrap}
.hostname{min-width:0;overflow:hidden;text-overflow:ellipsis}
.name .cur{flex:none;margin-left:8px;font-size:12px;font-weight:400;color:hsl(var(--primary))}
.desc{display:flex;font-size:14px;color:hsl(var(--muted-foreground));margin-top:2px;white-space:nowrap}
.product{min-width:0;overflow:hidden;text-overflow:ellipsis}
.suffix{flex:none;white-space:pre}
.st{flex-shrink:0;display:flex;align-items:center;gap:6px;font-size:12px}
.st.on{color:hsl(var(--halo-success))}
.st.off{color:hsl(var(--muted-foreground))}
.del{flex-shrink:0;padding:8px;margin:-4px;border:none;background:transparent;border-radius:8px;color:hsl(var(--muted-foreground));cursor:pointer;transition:color .15s,background .15s}
.del:hover{color:hsl(var(--destructive))}
.del:active{background:hsl(var(--destructive)/.1)}
.st.busy{position:relative;visibility:hidden}
.st.busy .spin{position:absolute;inset:0;margin:auto;visibility:visible}
@media(max-width:420px){
.card{gap:8px;padding:14px 12px}
.ico{width:40px;height:40px}
.ico svg{width:20px;height:20px}
.name{font-size:15px}
.name .cur{margin-left:6px}
.desc{font-size:13px}
.st{gap:4px}
.del{display:grid;place-items:center;width:44px;height:44px;margin:-8px}
}
@media(max-width:340px){
.card{gap:6px;padding-inline:10px}
.ico{width:32px;height:32px}
.st{gap:2px}
.del{margin-inline-start:-6px}
}
footer{flex-shrink:0;padding:0 16px max(16px,env(safe-area-inset-bottom))}
.add{width:100%;padding:14px;border:none;border-radius:12px;background:hsl(var(--primary));color:hsl(var(--primary-foreground));font-size:15px;font-weight:500;font-family:inherit;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:8px;transition:transform .1s}
.add:active{transform:scale(.98)}
.ov{position:absolute;inset:0;background:hsl(var(--background)/.8);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;z-index:50;padding:24px}
.dlg{width:100%;max-width:384px;background:hsl(var(--card));border:1px solid hsl(var(--border));border-radius:16px;padding:24px;box-shadow:0 20px 25px -5px rgba(0,0,0,.1),0 8px 10px -6px rgba(0,0,0,.1)}
.dlg h3{font-size:16px;font-weight:600;margin:0}
.dlg p{font-size:14px;color:hsl(var(--muted-foreground));margin:4px 0 0}
.mono{font-family:ui-monospace,Consolas,monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dhead{display:flex;align-items:flex-start;gap:12px}
.dico{flex-shrink:0;width:40px;height:40px;border-radius:50%;background:hsl(var(--destructive)/.1);display:flex;align-items:center;justify-content:center;color:hsl(var(--destructive))}
.dlg input{width:100%;margin-top:16px;padding:12px 16px;border:1px solid hsl(var(--border));border-radius:12px;background:hsl(var(--background));color:hsl(var(--foreground));text-align:center;font-size:24px;letter-spacing:.5em;outline:none;font-family:inherit}
.dlg input:focus{border-color:hsl(var(--primary))}
.derr{font-size:14px;color:hsl(var(--destructive));margin:8px 0 0}
.btns{display:flex;gap:12px;margin-top:24px}
.btn{flex:1;padding:10px;border-radius:12px;font-size:14px;font-weight:500;font-family:inherit;cursor:pointer;transition:transform .1s;display:flex;align-items:center;justify-content:center;gap:8px}
.btn:active{transform:scale(.98)}
.btn:disabled{opacity:.5;cursor:default}
.ghost{background:transparent;border:1px solid hsl(var(--border));color:hsl(var(--foreground))}
.pri{background:hsl(var(--primary));color:hsl(var(--primary-foreground));border:none}
.red{background:hsl(var(--destructive));color:hsl(var(--destructive-foreground));border:none}
[hidden]{display:none!important}
</style></head><body><div class="app">
<header><h1>__T_my_devices__</h1><p class="sub">__T_pick_hint__</p></header>
<main>
<p class="err" id="err" hidden></p>
<div class="loading" id="loading"><svg class="spin" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg></div>
<div class="empty" id="empty" hidden>
<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/></svg>
<p class="t">__T_no_devices__</p><p class="d">__T_no_devices_d__</p></div>
<div id="list"></div>
</main>
<footer><button class="add" id="addBtn"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="M12 5v14"/></svg>__T_add_device__</button></footer>
<div class="ov" id="pairOv" hidden><div class="dlg">
<h3>__T_add_a_device__</h3><p>__T_add_hint__</p>
<input id="code" inputmode="numeric" autocomplete="one-time-code" placeholder="••••••" aria-label="__T_pair_code_ph__">
<p class="derr" id="perr" hidden></p>
<div class="btns"><button class="btn ghost" id="pairCancel">__T_cancel__</button><button class="btn pri" id="pairGo" disabled>__T_pair_go__</button></div>
</div></div>
<div class="ov" id="delOv" hidden><div class="dlg">
<div class="dhead"><div class="dico"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg></div>
<div style="min-width:0"><h3>__T_remove_title__</h3><p class="mono" id="delDeviceID"></p></div></div>
<p>__T_remove_p__</p>
<p class="derr" id="delErr" role="alert" hidden></p>
<div class="btns"><button class="btn ghost" id="delCancel">__T_cancel__</button><button class="btn red" id="delGo">__T_remove__</button></div>
</div></div>
</div>
<script>
var $=function(id){return document.getElementById(id)};
var MON='<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/></svg>';
var WIFION='<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 13a10 10 0 0 1 14 0"/><path d="M8.5 16.5a5 5 0 0 1 7 0"/><path d="M2 8.82a15 15 0 0 1 20 0"/><line x1="12" x2="12" y1="20" y2="20"/></svg>';
var WIFIOFF='<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="2" x2="22" y1="2" y2="22"/><path d="M8.5 16.5a5 5 0 0 1 7 0"/><path d="M2 8.82a15 15 0 0 1 4.17-2.65"/><path d="M10.66 5c4.01-.36 8.14.9 11.34 3.76"/><path d="M16.85 11.25a10 10 0 0 1 2.22 1.68"/><path d="M5 13a10 10 0 0 1 5.24-2.76"/><line x1="12" x2="12" y1="20" y2="20"/></svg>';
var TRASH='<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg>';
var SPIN='<svg class="spin" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>';
var switching=null;
var RB=window.__HALO_RELAY_BASE__||'';
try{localStorage.removeItem('halo_remote_token')}catch(_){}
var T=__T_JSON__;
function showErr(id,m){var e=$(id);e.textContent=m;e.hidden=false;setTimeout(function(){e.hidden=true},4000)}
function api(path,body){return fetch(path,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:body||'',credentials:'same-origin'}).then(function(r){return r.text().then(function(t){var j=null;try{j=JSON.parse(t)}catch(e){}return{ok:r.ok,status:r.status,j:j}})})}
function load(){
return fetch(RB+'/api/relay/devices',{credentials:'same-origin'}).then(function(r){return r.json()}).then(function(j){
$('loading').hidden=true;
var l=$('list');l.innerHTML='';
var ds=j.devices||[];
$('empty').hidden=ds.length>0;
ds.forEach(function(d){
var c=document.createElement('div');c.className='card'+(d.online?'':' dis');
c.innerHTML='<div class="ico">'+MON+'</div><div class="info"><div class="name"></div><div class="desc"><span class="product"></span><span class="suffix"></span></div></div>'+
'<div class="st '+(d.online?'on':'off')+'">'+(d.online?WIFION+T.online:WIFIOFF+T.offline)+'</div>'+
'<button class="del" aria-label="__T_remove_aria__">'+TRASH+'</button>';
var name=c.querySelector('.name');
var host=document.createElement('span');host.className='hostname';host.textContent=d.hostname;name.appendChild(host);
c.querySelector('.product').textContent=d.productName;
c.querySelector('.suffix').textContent=d.suffix||'';
var target='deviceId='+encodeURIComponent(d.id)+'&bindingId='+encodeURIComponent(d.bindingId);
if(d.selected){var s=document.createElement('span');s.className='cur';s.textContent=T.current;name.appendChild(s);}
c.addEventListener('click',function(){
if(switching!==null||!d.online)return;
switching=d.id;c.classList.add('dis');
var status=c.querySelector('.st');status.classList.add('busy');status.insertAdjacentHTML('beforeend',SPIN);
api(RB+'/api/relay/select',target).then(function(res){
if(!res.ok)throw new Error('select');
try{localStorage.removeItem('halo_remote_token')}catch(_){}
location.href=RB+'/#connect';
}).catch(function(){switching=null;showErr('err',T.switch_fail);load()});
});
c.querySelector('.del').addEventListener('click',function(e){e.stopPropagation();$('delDeviceID').textContent=d.name;$('delDeviceID').dataset.target=target;$('delErr').hidden=true;$('delOv').hidden=false});
l.appendChild(c);
});
return ds;
}).catch(function(){$('loading').hidden=true;showErr('err',T.load_fail)});
}
$('addBtn').addEventListener('click',function(){$('pairOv').hidden=false;$('code').focus()});
$('pairCancel').addEventListener('click',function(){$('pairOv').hidden=true;$('perr').hidden=true;$('code').value='';$('pairGo').disabled=true});
$('code').addEventListener('input',function(){$('code').value=$('code').value.replace(/\D/g,'').slice(0,6);$('pairGo').disabled=$('code').value.length<6});
$('code').addEventListener('keydown',function(e){if(e.key==='Enter'&&!$('pairGo').disabled)$('pairGo').click()});
$('pairGo').addEventListener('click',function(){
var b=$('pairGo');if(b.disabled)return;
b.disabled=true;b.innerHTML=SPIN+T.pair_go;
api(RB+'/pairing','code='+$('code').value).then(function(res){
if(res.ok){var deviceId=(res.j&&res.j.deviceId)||'';$('pairOv').hidden=true;$('code').value='';load();if(deviceId)watchNewDevice(deviceId)}
else{var reason=res.j&&res.j.error;showErr('perr',reason==='invalid_code'?T.invalid_code:reason==='capacity'?T.capacity:T.pair_fail);b.disabled=false;b.textContent=T.pair_go}
}).catch(function(){showErr('perr',T.pair_fail);b.disabled=false;b.textContent=T.pair_go});
});
$('delCancel').addEventListener('click',function(){$('delOv').hidden=true});
$('delGo').addEventListener('click',function(){
var b=$('delGo');if(b.dataset.busy)return;b.dataset.busy='1';b.disabled=true;b.innerHTML=SPIN+T.remove;
var target=$('delDeviceID').dataset.target;$('delErr').hidden=true;
api(RB+'/api/relay/unbind',target).then(function(res){
if(!res.ok&&res.status!==409&&res.status!==404)throw new Error('remove');
if($('delDeviceID').dataset.target===target){$('delOv').hidden=true;delete $('delDeviceID').dataset.target}
load();if(!res.ok)showErr('err',T.device_changed);
}).catch(function(){
if(!$('delOv').hidden&&$('delDeviceID').dataset.target===target){$('delErr').textContent=T.remove_fail;$('delErr').hidden=false}
else showErr('err',T.remove_fail);
}).finally(function(){b.disabled=false;b.textContent=T.remove;delete b.dataset.busy});
});
load();
// Keep the list live: a just-paired device shows offline until its desktop
// claims the token and reconnects (a few seconds), and other devices come
// and go too. Skip refreshes while a dialog is open or a switch is in
// flight so we never yank UI out from under the user's finger.
// After a successful pair, follow the new device until it comes online
// (the desktop needs a few seconds to claim its token and reconnect).
// Short burst, then silent — no steady-state polling on this page.
function watchNewDevice(deviceId){
var n=0,busy=false,t=setInterval(function(){
if(document.hidden||busy)return;
busy=true;if(++n>=10)clearInterval(t);
load().then(function(ds){
busy=false;
if(ds&&ds.some(function(d){return d.id===deviceId&&d.online}))clearInterval(t);
});
},3000);
}
// Refresh when the tab returns to the foreground — the page may have been
// away for a long time and the list is stale.
document.addEventListener('visibilitychange',function(){if(!document.hidden)load()});
</script></body></html>`

// PairingPostHandler is registered by main for the pairing form POST
// (path-independent so the entry prefix does not matter).
func (s *Server) HandlePairing(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if ok, peer, client := s.cfg.ACL.IsTrusted(r); !ok {
		log.Printf("[Authz] pairing from untrusted peer %s (client %s)", peer, client)
		http.Error(w, "untrusted source", http.StatusUnauthorized)
		return
	}
	info, err := s.cfg.Auth.Authenticate(r)
	if err != nil {
		log.Printf("[Authz] pairing identity rejected: %v", err)
		http.Error(w, "invalid identity", http.StatusUnauthorized)
		return
	}
	code := strings.TrimSpace(r.FormValue("code"))
	s.lifecycle.Lock()
	deviceId, _, err := s.cfg.Store.Pair(info.UserID, code)
	if err == nil {
		s.disconnect(deviceId)
	}
	s.lifecycle.Unlock()
	if err == nil {
		s.cfg.Audit.Event("pair", map[string]any{"user": info.UserID, "deviceId": deviceId, "ip": clientIP(r)})
		s.cfg.Telemetry.Track(telemetry.Event{
			Name: "relay.pair", User: info.UserID,
			Props: map[string]any{"deviceId": deviceId},
		})
	}
	if err != nil {
		log.Printf("[Pairing] user %s pairing failed: %v", info.UserID, err)
		switch err {
		case binding.ErrNotFound, binding.ErrPairingFailed, binding.ErrBound:
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "invalid_code"})
		case binding.ErrCapacity:
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "capacity"})
		default:
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "unavailable"})
		}
		return
	}
	log.Printf("[Pairing] user %s paired deviceId %s", info.UserID, deviceId)
	// The fresh device token stays server-side; the desktop learns it
	// through its pairing-result poll endpoint (token never transits the
	// browser).
	writeJSON(w, http.StatusOK, map[string]string{"status": "paired", "deviceId": deviceId})
}

// The route cookie pins both the selected instance and its current enrollment.
const relayDeviceIDCookie = "halo_relay_device_v2"

// HandleSession reports this browser session's relay identity: the
// authenticated user and the watermark text the app should render. It is
// the app-side watermark's data source — the relay provides identity,
// never markup or code.
func (s *Server) HandleSession(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	userID := s.authUser(w, r)
	if userID == "" {
		return
	}
	deviceId, id := s.selection(r, userID)
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{
		"document":  sessionMarker(s.browserSession(r, userID, deviceId, id)),
		"relay":     true,
		"user":      userID,
		"watermark": watermarkContent(userID),
	})
}

// HandleDevices lists the user's enrolled devices with tunnel online state.
func (s *Server) HandleDevices(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	userID := s.authUser(w, r)
	if userID == "" {
		return
	}
	devices := s.cfg.Store.Devices(userID)
	out := make([]map[string]any, 0, len(devices))
	selected, _ := s.selection(r, userID)
	w.Header().Set("Cache-Control", "no-store")
	for _, d := range devices {
		_, online := s.hub.Get(d.DeviceID)
		out = append(out, map[string]any{
			"id": d.DeviceID, "bindingId": d.BindingID, "name": d.Label(), "hostname": d.Hostname, "productName": d.ProductName, "suffix": d.Suffix,
			"online":   online,
			"selected": d.DeviceID == selected,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"currentDeviceId": selected,
		"devices":         out,
	})
}

// HandleSelect switches this browser session's routing to another enrolled
// device. The cookie is HttpOnly: the SPA cannot read it, only the relay.

func (s *Server) HandleSelect(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	userID := s.authUser(w, r)
	if userID == "" {
		return
	}
	// Directory v1 uses JSON; the management page also pins the enrollment.
	deviceId := ""
	if strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
		var body struct {
			DeviceID string `json:"deviceId"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&body); err == nil {
			deviceId = strings.TrimSpace(body.DeviceID)
		}
	}
	if deviceId == "" {
		deviceId = strings.TrimSpace(r.FormValue("deviceId"))
	}
	if _, ok := s.cfg.Store.LookupDeviceIDFor(userID, deviceId); !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "unknown device"})
		return
	}
	id := s.cfg.Store.BindingID(userID, deviceId)
	if id == "" {
		http.Error(w, "unknown device", 404)
		return
	}
	if !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") && r.PostFormValue("bindingId") != id {
		http.Error(w, "stale selection", 409)
		return
	}
	http.SetCookie(w, browserCookie(r, relayDeviceIDCookie, deviceId+"."+id))
	// 204 = switched, no body (the directory v1 contract).
	w.WriteHeader(http.StatusNoContent)
}

// HandleUnbind removes one of the user's enrolled devices (the web analog of
// the Android swipe-to-delete). The desktop's stored token stops validating
// on its next reconnect and falls back to the pairing-code flow.
func (s *Server) HandleUnbind(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	userID := s.authUser(w, r)
	if userID == "" {
		return
	}
	deviceId := strings.TrimSpace(r.FormValue("deviceId"))
	if _, ok := s.cfg.Store.LookupDeviceIDFor(userID, deviceId); !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "unknown device"})
		return
	}
	s.lifecycle.Lock()
	defer s.lifecycle.Unlock()
	id := s.cfg.Store.BindingID(userID, deviceId)
	if id == "" || r.PostFormValue("bindingId") != id {
		http.Error(w, "stale selection", 409)
		return
	}
	if err := s.cfg.Store.Unbind(userID, deviceId); err != nil {
		log.Printf("[Unbind] user %s deviceId %s: %v", userID, deviceId, err)
		http.Error(w, "unbind failed", http.StatusInternalServerError)
		return
	}
	// If this session was routed to the removed device, drop the stale
	// selection so the next request falls back to the (new) default.
	s.disconnect(deviceId)
	expired := browserCookie(r, "halo_rb_"+id, "")
	expired.MaxAge = -1
	http.SetCookie(w, expired)
	if c, err := r.Cookie(relayDeviceIDCookie); err == nil && c.Value == deviceId+"."+id {
		http.SetCookie(w, &http.Cookie{Name: relayDeviceIDCookie, Value: "", Path: "/", HttpOnly: true, MaxAge: -1})
	}
	s.cfg.Audit.Event("unbind", map[string]any{"user": userID, "deviceId": deviceId, "ip": clientIP(r)})
	s.cfg.Telemetry.Track(telemetry.Event{
		Name: "relay.unbind", User: userID,
		Props: map[string]any{"deviceId": deviceId},
	})
	writeJSON(w, http.StatusOK, map[string]string{"status": "unbound", "deviceId": deviceId})
}

func validDesktopVersion(w http.ResponseWriter, versions []string) bool {
	if len(versions) != 1 || versions[0] != strconv.Itoa(protocol.Version) {
		http.Error(w, "unsupported desktop protocol version", http.StatusBadRequest)
		return false
	}
	return true
}

// HandleDesktopCode reserves an unbound device for one pairing attempt.
func (s *Server) HandleDesktopCode(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if err := r.ParseForm(); err != nil {
		http.Error(w, "invalid form", http.StatusBadRequest)
		return
	}
	if !validDesktopVersion(w, r.PostForm["version"]) {
		return
	}
	deviceId := r.PostFormValue("deviceId")
	code, key, err := s.cfg.Store.IssuePairing(deviceId, binding.Metadata{Hostname: r.PostFormValue("hostname"), ProductName: r.PostFormValue("productName")})
	switch err {
	case nil:
	case binding.ErrInvalid:
		http.Error(w, "invalid identity", 400)
		return
	case binding.ErrBound, binding.ErrPending:
		writeJSON(w, 409, map[string]string{"error": err.Error()})
		return
	default:
		http.Error(w, "pairing unavailable", 503)
		return
	}
	s.cfg.Audit.Event("pair_code", map[string]any{"deviceId": deviceId, "ip": clientIP(r)})
	writeJSON(w, 200, map[string]any{"code": code, "claimKey": key, "ttlSeconds": 300})
}

// HandleDesktopClaim accepts only the private key returned to the desktop.
func (s *Server) HandleDesktopClaim(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if err := r.ParseForm(); err != nil {
		http.Error(w, "invalid form", http.StatusBadRequest)
		return
	}
	if !validDesktopVersion(w, r.PostForm["version"]) {
		return
	}
	deviceId, key := r.PostFormValue("deviceId"), r.PostFormValue("claimKey")
	if len(key) != 64 {
		http.Error(w, "invalid claim key", 400)
		return
	}
	token, err := s.cfg.Store.Claim(deviceId, key)
	if err != nil {
		log.Printf("[Desktop] claim rejected for deviceId %q from %s", deviceId, r.RemoteAddr)
		http.Error(w, "no claimable token (not yet paired or already claimed)", http.StatusForbidden)
		return
	}
	log.Printf("[Desktop] token claimed for deviceId %q from %s", deviceId, r.RemoteAddr)
	s.cfg.Audit.Event("pair_claim", map[string]any{"deviceId": deviceId, "ip": clientIP(r)})
	writeJSON(w, http.StatusOK, map[string]string{"deviceId": deviceId, "token": token})
}

// The desktop leg authenticates independently of browser sessions.
func (s *Server) HandleDesktopWS(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	if !validDesktopVersion(w, q["version"]) {
		return
	}
	deviceId := q.Get("deviceId")
	meta := binding.Metadata{Hostname: q.Get("hostname"), ProductName: q.Get("productName")}
	if !binding.ValidIdentity(deviceId, meta) {
		http.Error(w, "invalid identity", 400)
		return
	}
	token, bearer := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !bearer || token == "" || !s.cfg.Store.CheckToken(deviceId, token) {
		log.Printf("[Desktop] auth rejected for deviceId %q from %s", deviceId, r.RemoteAddr)
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "auth"})
		return
	}

	ws, err := s.wsUpgr.Upgrade(w, r, nil)
	if err != nil {
		log.Printf("[Desktop] upgrade failed: %v", err)
		return
	}
	defer ws.Close()

	// send serializes writes; gorilla WS writes are not safe concurrently.
	// Every write sets a fresh deadline: gorilla keeps one connection-wide
	// write deadline, so a stale one from the ping path would otherwise
	// make the next frame write fail instantly with i/o timeout.
	var sendMu sync.Mutex
	send := func(f *protocol.Frame) error {
		data, err := protocol.Encode(f)
		if err != nil {
			return err
		}
		sendMu.Lock()
		defer sendMu.Unlock()
		_ = ws.SetWriteDeadline(time.Now().Add(writeTimeout))
		return ws.WriteMessage(websocket.TextMessage, data)
	}

	done := make(chan struct{})
	s.lifecycle.Lock()
	if err := s.cfg.Store.Refresh(deviceId, token, meta); err != nil {
		s.lifecycle.Unlock()
		return
	}
	conn := s.hub.Register(deviceId, send)
	// Attach before serving: the hub uses the closer to abort this socket
	// when a newer dial for the same deviceId evicts it.
	conn.Attach(done, func() { _ = ws.Close() })
	s.lifecycle.Unlock()
	log.Printf("[Desktop] tunnel up for deviceId %q from %s", deviceId, r.RemoteAddr)
	s.cfg.Audit.Event("desktop_up", map[string]any{"deviceId": deviceId, "ip": clientIP(r)})
	s.cfg.Telemetry.Track(telemetry.Event{
		Name:  "relay.desktop_up",
		Props: map[string]any{"deviceId": deviceId},
	})
	upAt := time.Now()
	defer func() {
		s.hub.Unregister(conn)
		// Notify every waiter even on a NORMAL disconnect: without this the
		// WS sinks of bridged browser WebSockets are never signalled and
		// those handlers hang until the phone gives up — each pinning one of
		// the socket's MaxTunneledWS slots. RoundTrip is also unblocked
		// (done is closed below, but shutdown makes both paths equivalent).
		conn.Shutdown()
		close(done)
		s.cfg.Audit.Event("desktop_down", map[string]any{"deviceId": deviceId})
		s.cfg.Telemetry.Track(telemetry.Event{
			Name: "relay.desktop_down",
			Props: map[string]any{
				"deviceId":   deviceId,
				"durationMs": time.Since(upAt).Milliseconds(),
			},
		})
	}()

	// Reader loop: frames from the desktop route to waiters.
	type readResult struct {
		data []byte
		err  error
	}
	readErr := make(chan readResult, 1)
	go func() {
		// Bound reads so a silent half-open socket cannot pin the reader
		// forever. The deadline lives OUTSIDE ReadMessage: ping/pong
		// control frames are consumed inside one call and never return,
		// so the pong handler (not the loop) must keep renewing it —
		// otherwise a healthy but quiet link is killed every 90s.
		_ = ws.SetReadDeadline(time.Now().Add(90 * time.Second))
		ws.SetPongHandler(func(string) error {
			return ws.SetReadDeadline(time.Now().Add(90 * time.Second))
		})
		for {
			_, data, err := ws.ReadMessage()
			readErr <- readResult{data, err}
			if err != nil {
				return
			}
		}
	}()

	ping := time.NewTicker(30 * time.Second)
	defer ping.Stop()

	for {
		select {
		case res := <-readErr:
			if res.err != nil {
				log.Printf("[Desktop] deviceId %s read: %v", deviceId, res.err)
				return
			}
			f, err := protocol.Decode(res.data)
			if err != nil {
				log.Printf("[Desktop] deviceId %s bad frame: %v", deviceId, err)
				continue
			}
			if f.T == protocol.TypeRevokeBrowsers {
				s.lifecycle.Lock()
				if current, ok := s.hub.Get(deviceId); ok && current == conn {
					if err := s.cfg.Store.RevokeBrowsers(deviceId, token); err != nil {
						log.Printf("[Relay] cannot persist browser revocation: %v", err)
					}
				}
				s.lifecycle.Unlock()
				continue
			}
			conn.Deliver(f)
		case <-ping.C:
			sendMu.Lock()
			_ = ws.SetWriteDeadline(time.Now().Add(writeTimeout))
			err := ws.WriteMessage(websocket.PingMessage, nil)
			sendMu.Unlock()
			if err != nil {
				log.Printf("[Desktop] deviceId %s ping: %v", deviceId, err)
				return
			}
		case <-done:
			return
		}
	}
}

// gatePage renders one of the relay's own HTML answers (pairing / offline),
// with the top-right back-to-devices button and the user watermark injected
// when possible. Pages without a <head> tag (tests) pass through unchanged.
// base is the external URL prefix ("" when the relay is served at the root).
func gatePage(html string, base string, wm string, lang string) []byte {
	body := []byte(html)
	if marked := injectRelayMarker(body, base, wm, lang); marked != nil {
		body = marked
	}
	body = replaceTokens(body, lang)
	// Hand the same table to pages with runtime strings (the pairing gate
	// renders its inline error from it).
	return bytes.ReplaceAll(body, []byte("__T_JSON__"), []byte(relayUIJSON(lang)))
}

// watermarkContent renders the watermark text: YY/MM/DD + user ID. The
// user ID is sanitized so it can never break out of the JS/SVG string
// contexts the watermark is embedded into.
func watermarkContent(userid string) string {
	userid = strings.Map(func(r rune) rune {
		switch {
		case r >= '0' && r <= '9', r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z',
			r == '-', r == '_', r == '.':
			return r
		}
		return -1
	}, userid)
	if userid == "" {
		userid = "unknown"
	}
	return time.Now().Format("06/01/02 ") + userid
}

// watermarkScript emits a full-page tiled watermark (255x180 tile, -45°,
// 13px, opacity 0.15): a non-interactive fixed overlay above every page the
// relay serves or proxies. A second, fully transparent layer carries the
// content doubled — an anti-tamper copy that survives screenshots even if
// the visible layer is cropped or covered.
func watermarkScript(content string) string {
	txt, _ := json.Marshal(content)
	return `<script>(function(){
if(window.__HALO_RELAY_WM__)return;window.__HALO_RELAY_WM__=1;
var T=` + string(txt) + `;
function layer(t,op){
var d=document.createElement('div');d.setAttribute('aria-hidden','true');
d.style.cssText='position:fixed;inset:0;z-index:2147483600;pointer-events:none;opacity:'+op;
var S="<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"255\" height=\"180\">"+
"<text x=\"127\" y=\"96\" font-size=\"13\" font-family=\"system-ui,sans-serif\" fill=\"#808080\" text-anchor=\"middle\" transform=\"rotate(-45 127 96)\">"+t+"</text></svg>";
d.style.backgroundImage='url(data:image/svg+xml;base64,'+btoa(S)+')';
d.style.backgroundRepeat='repeat';
if(document.body){document.body.appendChild(d)}
else{document.addEventListener('DOMContentLoaded',function(){document.body.appendChild(d)})}
}
layer(T,'0.15');      // visible watermark
layer(T+T,'0');       // invisible doubled copy (anti-tamper)
})();</script>`
}

// relayBase returns the external URL prefix for this request (e.g.
// "/halo-relay") taken from X-Forwarded-Prefix, which the front proxy
// sets. Empty when the relay is exposed at the root — then all page URLs
// stay absolute-from-root as before.
func relayBase(r *http.Request) string {
	p := strings.Trim(r.Header.Get("X-Forwarded-Prefix"), " \t/")
	if p == "" {
		return ""
	}
	return "/" + p
}

// baseScript emits the window.__HALO_RELAY_BASE__ declaration the relay's
// pages use to prefix every URL they fetch or navigate to.
func baseScript(base string) string {
	return "<script>window.__HALO_RELAY_BASE__=" + strconv.Quote(base) + ";</script>"
}

func (s *Server) deviceGate(r *http.Request, user, deviceID string, offline bool) []byte {
	template := s.cfg.OfflineHTML
	if !offline {
		template = strings.ReplaceAll(template, "__T_offline_", "__T_unavailable_")
	}
	display := ""
	for _, d := range s.cfg.Store.Devices(user) {
		if d.DeviceID == deviceID {
			display = d.Label()
			break
		}
	}
	body := gatePage(template, relayBase(r), watermarkContent(user), pageLang(r))
	return bytes.ReplaceAll(body, []byte("__DEVICE_NAME__"), []byte(html.EscapeString(display)))
}

// serveUnavailable answers a failed tunneled request. Navigation requests
// (document fetches) get the styled offline gate page — complete with the
// back-to-devices button — instead of a bare "desktop error" text page, so a
// half-dead tunnel still lands the user somewhere they can act. API/asset
// requests keep the plain-text error their callers expect.
func (s *Server) serveUnavailable(w http.ResponseWriter, r *http.Request, msg, user, deviceID string) {
	dest := r.Header.Get("Sec-Fetch-Dest")
	isNav := dest == "document" ||
		(dest == "" && strings.Contains(r.Header.Get("Accept"), "text/html"))
	if isNav {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusBadGateway)
		_, _ = w.Write(s.deviceGate(r, user, deviceID, false))
		return
	}
	http.Error(w, msg, http.StatusBadGateway)
}

// directoryMetaTag emits the device-directory discovery declaration the
// Halo web client looks for (hello-halo src/shared/remote-device-directory/
// PROTOCOL.md v1). Relative content so it resolves against the page URL and
// any reverse-proxy path prefix survives; the directory itself lives under
// the relay's own /api/relay/ endpoints.
func directoryMetaTag() string {
	return `<meta name="halo-device-directory-v1" content="./api/relay/">`
}

// injectDirectoryMeta inserts only the inert device-directory meta tag
// after <head> — the single modification the relay makes to tunneled
// documents. Returns nil when no usable <head> is found (fragment, dev
// partial): the body then passes through untouched.
func injectDirectoryMeta(body []byte) []byte {
	low := bytes.ToLower(body)
	i := bytes.Index(low, []byte("<head"))
	if i < 0 {
		return nil
	}
	gt := bytes.IndexByte(low[i:], '>')
	if gt < 0 {
		return nil
	}
	at := i + gt + 1
	// "Already declared" must match the actual tag form, not any occurrence
	// of the name: app-side scripts legitimately reference the tag via
	// querySelector('meta[name="halo-device-directory-v1"]'), and a bare
	// name match would false-positive on that literal and silently skip
	// injection (seen on the desktop access-code gate page).
	if bytes.Contains(low[at:], []byte(`<meta name="halo-device-directory-v1"`)) {
		return nil // already declared by the document itself
	}
	out := make([]byte, 0, len(body)+len(directoryMetaTag()))
	out = append(out, body[:at]...)
	out = append(out, directoryMetaTag()...)
	out = append(out, body[at:]...)
	return out
}

// injectRelayMarker inserts the relay's own minimal chrome right after
// <head> — used ONLY on pages the relay itself authors (pairing / offline
// gate pages). Chrome is: the device-directory meta declaration, the base
// prefix, and a plain top-right "back to devices" button that lands on the
// relay's manage page (device list, switching, pairing, unbinding). No
// floating switcher anymore: the app shell owns in-app switching, and the
// relay's escape hatch is a regular corner button, consistent with the one
// the desktop access-code gate renders. When wm != "" a full-coverage
// watermark layer is appended too.
// Returns nil when no <head> tag is found (fragment, dev partial, etc.) —
// the body is then passed through as-is.
func injectRelayMarker(body []byte, base string, wm string, lang string) []byte {
	// Match <head> and attribute-carrying variants (<head lang="zh">).
	low := bytes.ToLower(body)
	i := bytes.Index(low, []byte("<head"))
	if i < 0 {
		return nil
	}
	gt := bytes.IndexByte(low[i:], '>')
	if gt < 0 {
		return nil
	}
	at := i + gt + 1
	snip := directoryMetaTag() + baseScript(base) + `<script>(function(){
if(window.__HALO_RELAY_GATE__)return;window.__HALO_RELAY_GATE_=1;
function ready(fn){if(document.readyState!=='loading')fn();else document.addEventListener('DOMContentLoaded',fn);}
ready(function(){
var css=document.createElement('style');css.textContent=
'.halo-relay-back{position:fixed;top:12px;right:12px;z-index:2147483000;display:inline-flex;align-items:center;gap:6px;'+
'padding:8px 14px;border-radius:8px;border:1px solid rgba(255,255,255,.25);background:rgba(29,29,31,.92);'+
'color:#eee;font-size:13px;font-family:system-ui,sans-serif;cursor:pointer;-webkit-tap-highlight-color:transparent}'+
'.halo-relay-back:active{opacity:.8}.halo-relay-back svg{width:16px;height:16px;pointer-events:none}';
document.head.appendChild(css);
var b=document.createElement('button');b.className='halo-relay-back';b.type='button';
b.setAttribute('aria-label','__T_back_devices__');
b.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="18" x2="12" y2="21"/></svg>__T_back_devices__';
b.addEventListener('click',function(){location.href=(window.__HALO_RELAY_BASE__||'')+'/relay/manage';});
document.body.appendChild(b);
});
})();</script>`
	if wm != "" {
		snip += watermarkScript(wm)
	}
	out := make([]byte, 0, len(body)+len(snip))
	out = append(out, body[:at]...)
	out = append(out, snip...)
	out = append(out, body[at:]...)
	return out
}

// authUser extracts and validates the gateway signature, writing the failure
// response itself. Returns "" on failure.
func (s *Server) authUser(w http.ResponseWriter, r *http.Request) string {
	if ok, peer, client := s.cfg.ACL.IsTrusted(r); !ok {
		log.Printf("[Authz] untrusted peer %s (client %s) %s %s", peer, client, r.Method, r.URL.Path)
		http.Error(w, "untrusted source", http.StatusUnauthorized)
		return ""
	}
	info, err := s.cfg.Auth.Authenticate(r)
	if err != nil {
		log.Printf("[Authz] identity rejected peer=%s: %v", r.RemoteAddr, err)
		http.Error(w, "invalid identity", http.StatusUnauthorized)
		return ""
	}
	return info.UserID
}

// handleBrowser serves one tunneled HTTP request end to end.
func (s *Server) handleBrowser(w http.ResponseWriter, r *http.Request) {
	ok, peer, client := s.cfg.ACL.IsTrusted(r)
	if !ok {
		log.Printf("[Authz] untrusted peer %s (client %s) %s %s", peer, client, r.Method, r.URL.Path)
		http.Error(w, "untrusted source", http.StatusUnauthorized)
		return
	}

	info, err := s.cfg.Auth.Authenticate(r)
	if err != nil {
		log.Printf("[Authz] identity rejected peer=%s client=%s: %v", peer, client, err)
		http.Error(w, "invalid identity", http.StatusUnauthorized)
		return
	}

	deviceId, id := s.selection(r, info.UserID)
	session := s.browserSession(r, info.UserID, deviceId, id)
	login := r.Method == "POST" && r.URL.Path == "/api/remote/login" && !isUpgrade(r)
	read := r.Method == "GET" || r.Method == "HEAD"
	public := read && !isUpgrade(r) && (r.URL.Path == "/api/remote/status" || r.URL.Path == "/api/security/policy" || fileTicket.MatchString(r.URL.Path) || !strings.HasPrefix(strings.ToLower(r.URL.Path), "/api"))
	if login {
		if id == "" || r.Header.Get("X-Halo-Binding") != id {
			writeJSON(w, 409, map[string]any{"success": false, "error": "Device selection changed"})
			return
		}
	} else if !public {
		marker := sessionMarker(session)
		if session == "" || !(r.Header.Get("Authorization") == "Bearer "+marker || r.URL.Query().Get("token") == marker || (isUpgrade(r) && r.URL.Query().Get("document") == marker)) {
			writeJSON(w, 401, map[string]any{"success": false, "error": "Device authorization required"})
			return
		}
		r.Header.Set("Authorization", "Bearer "+session)
	}
	dest := r.Header.Get("Sec-Fetch-Dest")
	document := dest == "document" || (dest == "" && strings.Contains(r.Header.Get("Accept"), "text/html"))
	if deviceId == "" {
		deviceId, _ = s.cfg.Store.LookupDeviceID(info.UserID)
	}
	// Home always offers selection. Deep links only need the picker if unbound.
	page := !strings.HasPrefix(strings.ToLower(r.URL.Path), "/api") && !strings.HasPrefix(r.URL.Path, "/assets/") && r.URL.Path != "/favicon.ico"
	if id == "" && (r.URL.Path == "/" || deviceId == "") && page && document && r.Method == http.MethodGet && !isUpgrade(r) {
		w.Header().Set("Cache-Control", "no-store")
		http.Redirect(w, r, relayBase(r)+"/relay/manage", http.StatusFound)
		return
	}
	if deviceId == "" {
		log.Printf("[Pairing] unbound user %s on %s", info.UserID, r.URL.Path)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusPreconditionFailed)
		// The relay-served gate pages also get the device switcher: a session
		// routed to an offline/default device must always have an escape hatch.
		_, _ = w.Write(gatePage(s.cfg.PairingHTML, relayBase(r), watermarkContent(info.UserID), pageLang(r)))
		return
	}

	conn, live := s.hub.Get(deviceId)
	if s.cfg.Store.BindingID(info.UserID, deviceId) == "" || (id != "" && s.cfg.Store.BindingID(info.UserID, deviceId) != id) {
		http.Error(w, "binding changed", 401)
		return
	}
	r.Header.Del("Cookie")
	if public || login {
		r.Header.Del("Authorization")
	}
	if !live {
		log.Printf("[Tunnel] user %s deviceId %s offline", info.UserID, deviceId)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write(s.deviceGate(r, info.UserID, deviceId, true))
		return
	}

	// Tunneled browser WebSocket (Halo's /ws and friends).
	if isUpgrade(r) {
		s.handleTunneledWS(w, r, conn, info.UserID, id)
		return
	}

	// Self-hosted UI: non-API documents come from the local mirror of the
	// desktop's renderer build. Only /api/* and upgrades ride the tunnel.
	if s.cfg.UI != nil && (r.Method == http.MethodGet || r.Method == http.MethodHead) &&
		!strings.HasPrefix(r.URL.Path, "/api/") {
		s.cfg.UI.Ensure(deviceId, assets.TunnelFetcher(conn.RoundTrip))
		// Only documents carry session metadata. Static assets must keep their manifest hashes.
		if s.cfg.UI.Serve(w, r, deviceId, strings.TrimPrefix(r.URL.Path, "/"), sessionHTML(session, id)) {
			return
		}
		// Never fall through to the direct-login page, which stores the
		// desktop password and has no enrollment-scoped login handshake.
		s.serveUnavailable(w, r, "UI mirror unavailable", info.UserID, deviceId)
		return
	}

	// Read one byte over the cap so "exactly MaxFrameBytes" stays legal and
	// only genuinely oversized bodies fail loudly (a truncated upload must
	// never be forwarded as if intact).
	body, err := io.ReadAll(io.LimitReader(r.Body, protocol.MaxFrameBytes+1))
	if err != nil {
		http.Error(w, "read body", http.StatusBadRequest)
		return
	}
	if len(body) > protocol.MaxFrameBytes {
		http.Error(w, "body too large", http.StatusRequestEntityTooLarge)
		return
	}

	f := &protocol.Frame{T: protocol.TypeReq, M: r.Method, P: r.URL.RequestURI(), H: map[string]string{}}
	for k, vs := range r.Header {
		if hopHeaders[k] {
			continue
		}
		f.H[k] = strings.Join(vs, ", ")
	}
	// Identity for the desktop's "connected devices" display: the relay knows
	// the authenticated userid; the desktop alone only sees 127.0.0.1.
	f.H["X-Halo-Remote-User"] = info.UserID
	f.H["X-Halo-Client-IP"] = clientIP(r)
	// Only HTML documents need to be injectable; everything else (JS/CSS/
	// images — the bulk of the bytes) keeps the browser's own
	// Accept-Encoding so gzip survives the desktop↔relay hop even when the
	// relay is off-host on a WAN. For requests that may return HTML we ask
	// for identity; as a belt-and-braces fallback a compressed HTML answer
	// is still decompressed below and injected.
	if strings.Contains(r.Header.Get("Accept"), "text/html") {
		f.H["Accept-Encoding"] = "identity"
	}
	f.SetBody(body)

	res, err := conn.RoundTrip(f)
	if err != nil {
		log.Printf("[Tunnel] user %s %s %s: %v", info.UserID, r.Method, r.URL.Path, err)
		s.serveUnavailable(w, r, "tunnel unavailable", info.UserID, deviceId)
		return
	}

	if res.T == protocol.TypeErr {
		log.Printf("[Tunnel] user %s %s %s: desktop err %s %s", info.UserID, r.Method, r.URL.Path, res.Code, res.Msg)
		s.serveUnavailable(w, r, "desktop error", info.UserID, deviceId)
		return
	}
	resBody, err := res.Body()
	if err != nil {
		s.serveUnavailable(w, r, "bad tunnel frame", info.UserID, deviceId)
		return
	}
	if res.S == 401 && session != "" && !login && !public {
		// A late 401 must not overwrite a newer login's same-name cookie.
		if err := s.cfg.Store.RevokeSession(info.UserID, deviceId, id, session); err != nil {
			log.Printf("[Relay] cannot persist session revocation: %v", err)
		}
	}
	if login && res.S == 200 {
		s.finishLogin(w, r, info.UserID, deviceId, id, resBody)
		return
	}
	for k, v := range res.H {
		if hopHeaders[k] || strings.EqualFold(k, "Set-Cookie") {
			continue
		}
		w.Header().Set(k, v)
	}
	// The single modification the relay makes to tunneled documents: the
	// inert device-directory meta tag (data, not code) that lets the Halo
	// web client discover the relay and render its OWN watermark, device
	// list and navigation — see hello-halo src/shared/remote-device-
	// directory/PROTOCOL.md. Scripts are never injected into tunnel
	// content: injected JS would run inside the app's origin and could
	// drive the user's session and, through it, the desktop. The relay's
	// own pages (gate/manage) keep their injected switcher.
	// Compressed HTML (a desktop that ignored the identity request) is
	// decompressed first so the meta insert always has a chance. HTML is
	// also no-store: the tag's content evolves with the relay, and a
	// cached document would pin an old one.
	if ct := w.Header().Get("Content-Type"); strings.Contains(ct, "text/html") {
		switch strings.ToLower(strings.TrimSpace(w.Header().Get("Content-Encoding"))) {
		case "gzip":
			if raw, err := gunzip(resBody); err == nil {
				resBody = raw
				w.Header().Del("Content-Encoding")
			}
		case "deflate":
			if raw, err := inflate(resBody); err == nil {
				resBody = raw
				w.Header().Del("Content-Encoding")
			}
		}
		if w.Header().Get("Content-Encoding") == "" {
			if marked := sessionHTML(session, id)(resBody); marked != nil {
				resBody = marked
				w.Header().Del("Content-Length")
			}
			w.Header().Set("Cache-Control", "no-store")
		}
	}
	w.WriteHeader(res.S)
	if len(resBody) > 0 {
		_, _ = w.Write(resBody)
	}
	// Session activity: one tunneled request extends the (user, deviceId)
	// session. Telemetry reports settled sessions only — see Sessions.
	s.cfg.Sessions.Touch(info.UserID, deviceId)
	log.Printf("[Access] user=%s %s %s -> %d", info.UserID, r.Method, r.URL.Path, res.S)
	s.cfg.Audit.Event("http", map[string]any{"user": info.UserID, "deviceId": deviceId,
		"method": r.Method, "path": r.URL.Path, "status": res.S, "ip": clientIP(r)})
}

// Most frames are input or subscriptions. A JSON string equal to auth is
// either literal or contains a Unicode escape. Keep re-authentication valid.
func mayAuthenticate(data []byte) bool {
	return bytes.Contains(data, []byte(`"auth"`)) || bytes.Contains(data, []byte(`\u`))
}

// handleTunneledWS bridges one browser WebSocket through the tunnel.
func (s *Server) handleTunneledWS(w http.ResponseWriter, r *http.Request, conn *tunnel.Conn, userID, id string) {
	bw, err := s.wsUpgr.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer bw.Close()

	cid := nextCID()
	events := make(chan *protocol.Frame, 32)
	// dead stops the sink the moment this handler returns. Without it a
	// racing Deliver (it may already hold the sink after UnregisterWS)
	// would push into a channel nobody drains; enough stale frames would
	// block the desktop's shared read loop and freeze the whole tunnel.
	dead := make(chan struct{})
	sink := func(f *protocol.Frame) {
		select {
		case events <- f:
		case <-dead:
		}
	}
	defer close(dead)
	// Forward the path + forwarding-relevant headers so the desktop performs a
	// real WS handshake against the local server (subprotocol, cookies, auth,
	// user agent — the desktop's connected-devices display reads it).
	wsHeader := map[string]string{}
	for _, k := range []string{"Sec-Websocket-Protocol", "Cookie", "Authorization", "User-Agent"} {
		if v := r.Header.Get(k); v != "" {
			wsHeader[k] = v
		}
	}
	// Same identity headers as the HTTP path (see handleBrowser).
	wsHeader["X-Halo-Remote-User"] = userID
	wsHeader["X-Halo-Client-IP"] = clientIP(r)
	if err := conn.RegisterWS(cid, r.URL.RequestURI(), wsHeader, sink); err != nil {
		log.Printf("[WS] user %s register: %v", userID, err)
		return
	}
	defer conn.UnregisterWS(cid)
	s.cfg.Audit.Event("ws_open", map[string]any{"user": userID, "deviceId": conn.DeviceID(),
		"cid": cid, "ip": clientIP(r)})
	defer s.cfg.Audit.Event("ws_close", map[string]any{"user": userID, "deviceId": conn.DeviceID(), "cid": cid})

	// Keep the browser leg alive and reap dead sockets: without a read
	// deadline a phone that vanished (tunnel switch, app kill, elevator)
	// pins this handler and one of the desktop's MaxTunneledWS slots
	// forever. Browsers answer WS pings automatically at protocol level.
	_ = bw.SetReadDeadline(time.Now().Add(90 * time.Second))
	bw.SetPongHandler(func(string) error {
		return bw.SetReadDeadline(time.Now().Add(90 * time.Second))
	})
	bping := time.NewTicker(30 * time.Second)
	defer bping.Stop()

	readErr := make(chan error, 1)
	go func() {
		for {
			_, data, err := bw.ReadMessage()
			if err != nil {
				readErr <- err
				return
			}
			var msg struct {
				Type    string `json:"type"`
				Payload struct {
					Token string `json:"token"`
				} `json:"payload"`
			}
			if mayAuthenticate(data) && json.Unmarshal(data, &msg) == nil && msg.Type == "auth" {
				token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
				if msg.Payload.Token != sessionMarker(token) {
					readErr <- io.EOF
					return
				}
				msg.Payload.Token = token
				data, _ = json.Marshal(msg)
			}
			if err := conn.SendWSData(cid, data); err != nil {
				readErr <- err
				return
			}
		}
	}()

	for {
		select {
		case <-readErr:
			log.Printf("[WS] user %s cid %s browser closed", userID, cid)
			_ = conn.SendWSClose(cid)
			return
		case <-bping.C:
			if !s.cfg.Store.Authorized(userID, conn.DeviceID(), id, strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")) {
				_ = bw.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(4001, "session expired"))
				_ = conn.SendWSClose(cid)
				return
			}
			_ = bw.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if err := bw.WriteMessage(websocket.PingMessage, nil); err != nil {
				log.Printf("[WS] user %s cid %s ping: %v", userID, cid, err)
				_ = conn.SendWSClose(cid)
				return
			}
		case f := <-events:
			if f == nil { // desktop connection lost
				code, reason := websocket.CloseGoingAway, "desktop offline"
				if s.cfg.Store.BindingID(userID, conn.DeviceID()) != id {
					code, reason = 4001, "device unbound"
				}
				_ = bw.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason))
				return
			}
			switch f.T {
			case protocol.TypeWsOpen:
				// accepted; nothing to forward — the browser already got 101
			case protocol.TypeWsData:
				data, err := f.Body()
				if err == nil && len(data) > 0 {
					_ = bw.SetWriteDeadline(time.Now().Add(30 * time.Second))
					if err := bw.WriteMessage(websocket.TextMessage, data); err != nil {
						log.Printf("[WS] user %s cid %s write: %v", userID, cid, err)
						_ = conn.SendWSClose(cid)
						return
					}
				}
			case protocol.TypeWsClose:
				code := f.Close
				if code == 4001 {
					if err := s.cfg.Store.RevokeSession(userID, conn.DeviceID(), id, strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")); err != nil {
						log.Printf("[Relay] cannot persist session revocation: %v", err)
					}
				}
				if code == 0 {
					code = websocket.CloseNormalClosure
				}
				_ = bw.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(code, ""))
				return
			}
		}
	}
}

var cidCounter int64
var cidMu sync.Mutex

func nextCID() string {
	cidMu.Lock()
	defer cidMu.Unlock()
	cidCounter++
	return "c" + strconv.FormatInt(cidCounter, 10)
}

func isUpgrade(r *http.Request) bool {
	return strings.EqualFold(r.Header.Get("Upgrade"), "websocket")
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
