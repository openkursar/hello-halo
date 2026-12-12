// Package tunnel is the meeting point of the relay: desktop sockets dial in
// over WebSocket and register under a deviceId; browser HTTP requests and
// WebSockets addressed to that deviceId are wrapped into protocol frames and
// multiplexed over the socket.
package tunnel

import (
	"errors"
	"log"
	"sync"
	"time"

	"github.com/openkursar/hello-halo/relay/protocol"
)

// ErrNoDesktop is answered to the browser when the deviceId has no live tunnel.
var ErrNoDesktop = errors.New("tunnel: desktop offline")

// Conn is one live desktop socket.
type Conn struct {
	deviceId string
	send     func(frame *protocol.Frame) error // serialized by the caller
	mu       sync.Mutex
	doneCh   chan struct{}
	closer   func() // aborts the socket (eviction); nil when not attached

	inflightMu sync.Mutex
	inflight   map[string]chan *protocol.Frame // req id -> response waiter
	nextID     int64

	// slots bounds in-flight req frames. Requests over the cap queue here
	// instead of failing: an SPA first load fires dozens of parallel chunk
	// fetches, and an instant 502 on the overflow breaks the page.
	slots chan struct{}

	wsMu      sync.Mutex
	wsWaiters map[string]func(frame *protocol.Frame) // cid -> WS event sink
}

// Hub owns deviceId -> Conn. New dials evict old ones (newest wins).
type Hub struct {
	mu    sync.Mutex
	conns map[string]*Conn
}

func NewHub() *Hub {
	return &Hub{conns: map[string]*Conn{}}
}

// Register attaches a desktop socket for deviceId, evicting any previous one.
func (h *Hub) Register(deviceId string, send func(*protocol.Frame) error) *Conn {
	c := &Conn{
		deviceId:  deviceId,
		send:      send,
		inflight:  map[string]chan *protocol.Frame{},
		wsWaiters: map[string]func(*protocol.Frame){},
		slots:     make(chan struct{}, protocol.MaxInflight),
	}
	h.mu.Lock()
	if old, ok := h.conns[deviceId]; ok {
		h.mu.Unlock()
		old.shutdown()
		// Drop the evicted socket too: without this its handler keeps
		// running (reader + ping loop) on a connection the hub no longer
		// routes to, holding the fd until the desktop gives up on it.
		old.forceClose()
		log.Printf("[Tunnel] deviceId %s: evicting stale connection", deviceId)
		h.mu.Lock()
	}
	h.conns[deviceId] = c
	h.mu.Unlock()
	log.Printf("[Tunnel] deviceId %s: desktop connected", deviceId)
	return c
}

// Unregister removes the connection if it is still the registered one
// (a reconnect may already have replaced it).
func (h *Hub) Unregister(c *Conn) {
	h.mu.Lock()
	if h.conns[c.deviceId] == c {
		delete(h.conns, c.deviceId)
		h.mu.Unlock()
		log.Printf("[Tunnel] deviceId %s: desktop disconnected", c.deviceId)
		return
	}
	h.mu.Unlock()
}

// Get returns the live connection for deviceId.
func (h *Hub) Get(deviceId string) (*Conn, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	c, ok := h.conns[deviceId]
	return c, ok
}

// Deliver routes one desktop->server frame to its waiter. Unknown ids are
// dropped (the request already timed out server-side).
// DeviceID is the desktop this connection serves (audit context).
func (c *Conn) DeviceID() string { return c.deviceId }

func (c *Conn) Deliver(f *protocol.Frame) {
	switch f.T {
	case protocol.TypeRes, protocol.TypeErr:
		c.inflightMu.Lock()
		ch, ok := c.inflight[f.ID]
		if ok {
			delete(c.inflight, f.ID)
		}
		c.inflightMu.Unlock()
		if ok {
			ch <- f
		}
	case protocol.TypeWsData, protocol.TypeWsOpen, protocol.TypeWsClose:
		c.wsMu.Lock()
		fn, ok := c.wsWaiters[f.CID]
		c.wsMu.Unlock()
		if ok {
			fn(f)
		}
	}
}

// roundTripTimeout bounds one tunneled HTTP request; the desktop is on a
// 30s heartbeat, so a silent 20s wait already means something is wrong.
const roundTripTimeout = 20 * time.Second

// RoundTrip sends req and waits for its res/err under the default timeout.
func (c *Conn) RoundTrip(f *protocol.Frame) (*protocol.Frame, error) {
	return c.RoundTripWithTimeout(f, roundTripTimeout)
}

// RoundTripWithTimeout is RoundTrip with an explicit timeout.
func (c *Conn) RoundTripWithTimeout(f *protocol.Frame, timeout time.Duration) (*protocol.Frame, error) {
	// Wait for a slot (bounded by the same timeout as the round trip itself).
	// A full tunnel means the desktop is busy, not broken — the request is
	// worth waiting for, and browsers retry far less gracefully than we can.
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case c.slots <- struct{}{}:
		defer func() { <-c.slots }()
	case <-timer.C:
		return nil, errors.New("tunnel: too many in-flight requests")
	case <-c.done():
		return nil, ErrNoDesktop
	}

	c.inflightMu.Lock()
	if f.ID == "" {
		f.ID = c.nextReqID()
	}
	ch := make(chan *protocol.Frame, 1)
	c.inflight[f.ID] = ch
	c.inflightMu.Unlock()

	if err := c.send(f); err != nil {
		c.forgetInflight(f.ID)
		return nil, err
	}
	select {
	case res := <-ch:
		if res == nil {
			// The channel was closed by shutdown (eviction/unregister):
			// distinguish that from a real frame, or the caller would
			// dereference nil.
			return nil, ErrNoDesktop
		}
		return res, nil
	case <-timer.C:
		c.forgetInflight(f.ID)
		return nil, errors.New("tunnel: desktop did not answer in time")
	case <-c.done():
		c.forgetInflight(f.ID)
		return nil, ErrNoDesktop
	}
}

// nextReqID must be called with inflightMu held.
func (c *Conn) nextReqID() string {
	c.nextID++
	return "r" + intToStr(c.nextID)
}

func (c *Conn) forgetInflight(id string) {
	c.inflightMu.Lock()
	delete(c.inflight, id)
	c.inflightMu.Unlock()
}

// RegisterWS starts a tunneled browser WebSocket: sends wsc to the desktop
// (carrying the request path + selected headers so the desktop can perform a
// REAL WebSocket handshake against the local server) and wires cid so
// Deliver routes wsdata/wsopen/wsclose to sink.
// Returns an error when the desktop is gone or the WS slot limit is hit.
func (c *Conn) RegisterWS(cid, path string, header map[string]string, sink func(*protocol.Frame)) error {
	c.wsMu.Lock()
	if len(c.wsWaiters) >= protocol.MaxTunneledWS {
		c.wsMu.Unlock()
		return errors.New("tunnel: too many tunneled websockets")
	}
	c.wsWaiters[cid] = sink
	c.wsMu.Unlock()

	return c.send(&protocol.Frame{T: protocol.TypeWsc, CID: cid, P: path, H: header})
}

// SendWSData pushes one browser->desktop WS payload.
func (c *Conn) SendWSData(cid string, data []byte) error {
	f := &protocol.Frame{T: protocol.TypeWsData, CID: cid}
	f.SetBody(data)
	return c.send(f)
}

// SendWSClose tells the desktop the browser side closed.
func (c *Conn) SendWSClose(cid string) error {
	return c.send(&protocol.Frame{T: protocol.TypeWsClose, CID: cid})
}

// UnregisterWS detaches the sink (desktop->browser direction closed).
func (c *Conn) UnregisterWS(cid string) {
	c.wsMu.Lock()
	delete(c.wsWaiters, cid)
	c.wsMu.Unlock()
}

// Shutdown is the exported form of shutdown, called by the desktop-leg
// handler when the socket ends (normal disconnect or error): every in-flight
// request fails with ErrNoDesktop and every bridged browser WebSocket gets
// its nil "connection lost" signal.
func (c *Conn) Shutdown() { c.shutdown() }

// Disconnect aborts the desktop leg; its owner tears down every WS bridge.
func (c *Conn) Disconnect() { c.forceClose() }

// shutdown drops every waiter: in-flight requests fail, WS sinks get nil
// (they translate that to an abnormal close).
func (c *Conn) shutdown() {
	c.inflightMu.Lock()
	pending := c.inflight
	c.inflight = map[string]chan *protocol.Frame{}
	c.inflightMu.Unlock()
	for _, ch := range pending {
		close(ch)
	}
	c.wsMu.Lock()
	ws := c.wsWaiters
	c.wsWaiters = map[string]func(*protocol.Frame){}
	c.wsMu.Unlock()
	for _, fn := range ws {
		fn(nil) // nil frame = connection lost
	}
}

// done exposes socket liveness to RoundTrip. The hub closes it on
// Unregister; implemented via a channel closed at unregister time.
func (c *Conn) done() <-chan struct{} {
	return c.doneCh
}

// Attach wires the done channel and the socket-abort hook; called by the
// desktop-leg handler at accept time.
func (c *Conn) Attach(done chan struct{}, closer func()) {
	c.mu.Lock()
	c.doneCh, c.closer = done, closer
	c.mu.Unlock()
}

// forceClose aborts the underlying socket, unblocking the handler's reader
// so the connection is reclaimed promptly (used on eviction). Calling
// gorilla's Close concurrently with Read/Write is the documented way to
// unblock a stuck reader.
func (c *Conn) forceClose() {
	c.mu.Lock()
	closer := c.closer
	c.mu.Unlock()
	if closer != nil {
		closer()
	}
}
