package tunnel

import (
	"context"
	"encoding/base64"
	"github.com/gorilla/websocket"
	"io"
	"net"
	"net/http"
	"time"
)

// OpenWS runs the ordinary /ws upgrade inside a fixed HTTP/2 CONNECT stream.
func (c *Reverse) OpenWS(ctx context.Context, viewer, agent string) (*websocket.Conn, func(), error) {
	ctx, cancel := context.WithCancel(ctx)
	in, out := io.Pipe()
	req, _ := http.NewRequestWithContext(ctx, "CONNECT", "https://"+authority, in)
	if len(viewer) > 0 && len(viewer) <= 256 {
		req.Header.Set("X-Halo-Viewer", base64.RawURLEncoding.EncodeToString([]byte(viewer)))
	}
	req.Header.Set("User-Agent", agent[:min(len(agent), 512)])
	res, err := c.RoundTrip(req)
	if err != nil || res.StatusCode != 200 {
		cancel()
		in.Close()
		out.Close()
		if res != nil {
			res.Body.Close()
		}
		if err == nil {
			err = ErrBusy
		}
		return nil, nil, err
	}
	a, b := net.Pipe()
	cleanup := func() { cancel(); a.Close(); b.Close(); out.Close(); res.Body.Close() }
	go func() { io.Copy(out, b); out.Close() }()
	go func() { io.Copy(b, res.Body); b.Close() }()
	d := websocket.Dialer{HandshakeTimeout: 8 * time.Second, NetDial: func(string, string) (net.Conn, error) { return a, nil }}
	ws, _, err := d.DialContext(ctx, "ws://halo-ws/ws", nil)
	if err != nil {
		cleanup()
		return nil, nil, err
	}
	return ws, cleanup, nil
}
