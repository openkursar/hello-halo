package tunnel

import (
	"testing"
	"time"

	"github.com/openkursar/hello-halo/relay/protocol"
)

// TestRoundTripThroughPipe exercises Conn.RoundTrip end to end over an
// in-memory pipe: a "desktop" reader goroutine answers each req frame.
func TestRoundTripThroughPipe(t *testing.T) {
	reqs := make(chan *protocol.Frame, 8)
	send := func(f *protocol.Frame) error {
		reqs <- f
		return nil
	}
	hub := NewHub()
	conn := hub.Register("t", send)

	go func() {
		for f := range reqs {
			res := &protocol.Frame{T: protocol.TypeRes, ID: f.ID, S: 200}
			conn.Deliver(res)
		}
	}()

	f := &protocol.Frame{T: protocol.TypeReq, M: "GET", P: "/x", H: map[string]string{}}
	res, err := conn.RoundTrip(f)
	if err != nil {
		t.Fatalf("RoundTrip: %v", err)
	}
	if res.ID != f.ID || res.S != 200 {
		t.Fatalf("bad res: %+v", res)
	}
	hub.Unregister(conn)
}

// TestRoundTripEvictedNoPanic covers the eviction race: a newer dial for the
// same deviceId shuts this conn down while a RoundTrip is parked on its waiter
// channel. shutdown() closes the channel, so the waiter receives a nil
// frame — RoundTrip must translate that to ErrNoDesktop, not return
// (nil, nil) for the caller to dereference.
func TestRoundTripEvictedNoPanic(t *testing.T) {
	block := make(chan struct{})
	send := func(f *protocol.Frame) error { <-block; return nil }
	hub := NewHub()
	conn := hub.Register("t3", send)
	done := make(chan struct{})
	conn.Attach(done, func() {})

	res := make(chan struct {
		frame *protocol.Frame
		err   error
	})
	go func() {
		f := &protocol.Frame{T: protocol.TypeReq, M: "GET", P: "/x", H: map[string]string{}}
		fr, err := conn.RoundTripWithTimeout(f, 2*time.Second)
		res <- struct {
			frame *protocol.Frame
			err   error
		}{fr, err}
	}()

	// Wait until the request is in flight, then evict like a fresh dial.
	time.Sleep(50 * time.Millisecond)
	hub.Register("t3", func(f *protocol.Frame) error { return nil })
	close(block)

	got := <-res
	if got.err == nil || got.frame != nil {
		t.Fatalf("want (nil, ErrNoDesktop), got (%+v, %v)", got.frame, got.err)
	}
}

// TestDeliverAfterTimeout verifies a late res for an already-forgotten id
// is dropped without panicking. A short timeoutOverride keeps the test fast;
// the prod path uses roundTripTimeout.
func TestDeliverAfterTimeout(t *testing.T) {
	answers := make(chan *protocol.Frame, 4)
	send := func(f *protocol.Frame) error {
		answers <- f
		return nil
	}
	hub := NewHub()
	conn := hub.Register("t2", send)

	// A late answerer: reply 50ms after receiving the request, i.e. after
	// the round trip has timed out.
	f := &protocol.Frame{T: protocol.TypeReq, M: "GET", P: "/x", H: map[string]string{}}
	go func() {
		req := <-answers
		time.Sleep(50 * time.Millisecond)
		conn.Deliver(&protocol.Frame{T: protocol.TypeRes, ID: req.ID, S: 200})
	}()

	if _, err := conn.RoundTripWithTimeout(f, 10*time.Millisecond); err == nil {
		t.Fatal("expected timeout error")
	}
	// The late res lands on the forgotten id: must not panic.
	time.Sleep(100 * time.Millisecond)
	hub.Unregister(conn)
}
