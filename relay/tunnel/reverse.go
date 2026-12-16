package tunnel

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"slices"
	"sync/atomic"
	"time"
)

const authority = "halo-ws:443"
const controlLimit = 16 << 10

var ErrBusy = errors.New("tunnel busy")
var processSlots = make(chan struct{}, 2048)

type Proof struct {
	Version      int      `json:"version"`
	Nonce        string   `json:"nonce"`
	DeviceID     string   `json:"deviceId"`
	Ticket       string   `json:"ticket"`
	GrantEpoch   string   `json:"grantEpoch"`
	Capabilities []string `json:"capabilities"`
}

// Authenticate consumes a credential. The returned function must recheck
// enrollment and publish only after the peer has acknowledged activation.
type Authenticate func(Proof) (publish func(*Reverse) error, err error)

type Reverse struct {
	done                chan struct{}
	closed              atomic.Bool
	conn                *tls.Conn
	transport           *http.Transport
	active, waiting, ws chan struct{}
}

func (c *Reverse) Close() {
	if c.closed.Swap(true) {
		return
	}
	close(c.done)
	if c.conn != nil {
		c.conn.NetConn().Close()
	}
	if c.transport != nil {
		c.transport.CloseIdleConnections()
	}
}
func randomID() string { var b [32]byte; rand.Read(b[:]); return hex.EncodeToString(b[:]) }

func Accept(ctx context.Context, conn *tls.Conn, authenticate Authenticate) (*Reverse, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	ok := false
	defer func() {
		if !ok {
			conn.Close()
		}
	}()
	if err := conn.HandshakeContext(ctx); err != nil {
		return nil, err
	}
	if conn.ConnectionState().NegotiatedProtocol != "h2" {
		return nil, errors.New("expected h2")
	}
	protocols := new(http.Protocols)
	protocols.SetHTTP2(true)
	var used atomic.Bool
	tr := &http.Transport{Protocols: protocols, DisableCompression: true, MaxResponseHeaderBytes: 64 << 10, ResponseHeaderTimeout: 45 * time.Second, DialTLSContext: func(context.Context, string, string) (net.Conn, error) {
		if !used.CompareAndSwap(false, true) {
			return nil, errors.New("no tunnel redial")
		}
		return conn, nil
	}}
	c := &Reverse{done: make(chan struct{}), conn: conn, transport: tr, active: make(chan struct{}, 32), waiting: make(chan struct{}, 32), ws: make(chan struct{}, 8)}
	nonce := randomID()
	caps := []string{"http-stream", "ws-connect"}
	data, err := c.control(ctx, "session", map[string]any{"version": 1, "nonce": nonce, "required": caps}, 200)
	if err != nil {
		return nil, err
	}
	var p Proof
	if json.Unmarshal(data, &p) != nil || p.Nonce != nonce || p.Version != 1 || p.DeviceID == "" || p.Ticket == "" || p.GrantEpoch == "" || !slices.Contains(p.Capabilities, caps[0]) || !slices.Contains(p.Capabilities, caps[1]) {
		return nil, errors.New("invalid tunnel proof")
	}
	publish, err := authenticate(p)
	if err != nil {
		return nil, err
	}
	if _, err = c.control(ctx, "activate", map[string]any{"version": 1, "sessionId": randomID(), "accepted": caps}, 204); err != nil {
		return nil, err
	}
	if err = ctx.Err(); err != nil {
		return nil, err
	}
	if err = publish(c); err != nil {
		return nil, err
	}
	ok = true
	return c, nil
}
func (c *Reverse) control(ctx context.Context, op string, v any, status int) ([]byte, error) {
	body, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	r, err := http.NewRequestWithContext(ctx, "POST", "https://"+authority+"/_halo/"+op, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	r.GetBody = nil
	r.Header.Set("Content-Type", "application/json")
	res, err := c.transport.RoundTrip(r)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, controlLimit+1))
	if err != nil || len(data) > controlLimit || res.StatusCode != status {
		return nil, errors.New("tunnel control rejected")
	}
	return data, nil
}

// Watch detects half-open connections even when there is no browser activity.
func (c *Reverse) Watch(ctx context.Context) {
	defer c.Close()
	timer := time.NewTicker(25 * time.Second)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-c.done:
			return
		case <-timer.C:
			probe, cancel := context.WithTimeout(ctx, 10*time.Second)
			_, err := c.control(probe, "ping", nil, 204)
			cancel()
			if err != nil {
				return
			}
		}
	}
}

type slotBody struct {
	io.ReadCloser
	release func()
	closed  atomic.Bool
}

func (b *slotBody) Close() error {
	if b.closed.Swap(true) {
		return nil
	}
	defer b.release()
	return b.ReadCloser.Close()
}
func (c *Reverse) RoundTrip(r *http.Request) (*http.Response, error) {
	slots := c.active
	if r.Method == "CONNECT" {
		slots = c.ws
	}
	select {
	case slots <- struct{}{}:
	default:
		if r.Method == "CONNECT" {
			return nil, ErrBusy
		}
		select {
		case c.waiting <- struct{}{}:
		default:
			return nil, ErrBusy
		}
		defer func() { <-c.waiting }()
		select {
		case slots <- struct{}{}:
		case <-c.done:
			return nil, net.ErrClosed
		case <-r.Context().Done():
			return nil, r.Context().Err()
		case <-time.After(5 * time.Second):
			return nil, ErrBusy
		}
	}
	select {
	case processSlots <- struct{}{}:
	default:
		<-slots
		return nil, ErrBusy
	}
	release := func() { <-slots; <-processSlots }
	out := r.Clone(r.Context())
	out.RequestURI = ""
	out.GetBody = nil
	out.Host = authority
	out.URL = &url.URL{Scheme: "https", Host: authority, Path: r.URL.Path, RawPath: r.URL.RawPath, RawQuery: r.URL.RawQuery}
	if r.Method == "CONNECT" {
		out.URL.Path = ""
		out.URL.RawPath = ""
		out.URL.RawQuery = ""
	}
	res, err := c.transport.RoundTrip(out)
	if err != nil {
		release()
		return nil, err
	}
	res.Body = &slotBody{ReadCloser: res.Body, release: release}
	return res, nil
}
