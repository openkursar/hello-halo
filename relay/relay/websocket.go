package relay

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"errors"
	"github.com/gorilla/websocket"
	"github.com/openkursar/hello-halo/relay/tunnel"
	"net/http"
	"time"
)

func mayAuthenticate(data []byte) bool {
	return bytes.Contains(data, []byte(`"auth"`)) || bytes.Contains(data, []byte(`\u`))
}
func (s *Server) bridge(w http.ResponseWriter, r *http.Request, c *tunnel.Reverse, user, device, id, session string) {
	desk, cleanup, err := c.OpenWS(r.Context(), user, r.UserAgent())
	if err != nil {
		tunnelError(w, err)
		return
	}
	defer cleanup()
	defer desk.Close()
	upgrader := websocket.Upgrader{HandshakeTimeout: 8 * time.Second}
	browser, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer browser.Close()
	if s.cfg.Audit != nil {
		fields := map[string]any{"user": user, "deviceId": device, "cid": rand.Text()}
		s.cfg.Audit.Event("ws_open", fields)
		defer s.cfg.Audit.Event("ws_close", fields)
	}
	valid := func() bool { return s.cfg.Store.Authorized(user, device, id, session) }
	done := make(chan int, 2)
	pump := func(src, dst *websocket.Conn) {
		src.SetReadLimit(8 << 20)
		refresh := func(string) error { return src.SetReadDeadline(time.Now().Add(75 * time.Second)) }
		src.SetPongHandler(refresh)
		_ = refresh("")
		for {
			kind, data, err := src.ReadMessage()
			if err != nil {
				var ce *websocket.CloseError
				code := 1001
				if errors.As(err, &ce) && ce.Code != 1006 && ce.Code != 1005 && ce.Code != 1015 {
					code = ce.Code
				}
				if src == desk && code == 4001 {
					_ = s.cfg.Store.RevokeSession(user, device, id, session)
				}
				done <- code
				return
			}
			if !valid() {
				done <- 4001
				return
			}
			if src == browser && mayAuthenticate(data) {
				var msg struct {
					Type    string `json:"type"`
					Payload struct {
						Token string `json:"token"`
					} `json:"payload"`
				}
				if json.Unmarshal(data, &msg) == nil && msg.Type == "auth" {
					if msg.Payload.Token != sessionMarker(session, pageBinding(r, id)) {
						done <- 4001
						return
					}
					msg.Payload.Token = session
					data, _ = json.Marshal(msg)
				}
			}
			_ = dst.SetWriteDeadline(time.Now().Add(15 * time.Second))
			if dst.WriteMessage(kind, data) != nil {
				done <- 1001
				return
			}
		}
	}
	go pump(browser, desk)
	go pump(desk, browser)
	tick := time.NewTicker(20 * time.Second)
	defer tick.Stop()
	code := 1001
	defer func() {
		for _, peer := range []*websocket.Conn{browser, desk} {
			_ = peer.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, ""), time.Now().Add(time.Second))
		}
	}()
	for {
		select {
		case code = <-done:
			return
		case <-r.Context().Done():
			return
		case <-tick.C:
			if !valid() {
				code = 4001
				return
			}
			for _, peer := range []*websocket.Conn{browser, desk} {
				if peer.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second)) != nil {
					return
				}
			}
		}
	}
}
