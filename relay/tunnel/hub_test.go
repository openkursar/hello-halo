package tunnel

import (
	"context"
	"errors"
	"net/http"
	"testing"
	"time"
)

func TestReplacement(t *testing.T) {
	h := NewHub()
	a, b := &Reverse{done: make(chan struct{})}, &Reverse{done: make(chan struct{})}
	h.Publish("a", a)
	done := make(chan struct{})
	go func() { a.Watch(context.Background()); close(done) }()
	h.Publish("a", b)
	h.Remove("a", a)
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("watch still alive")
	}
	if c, ok := h.Get("a"); !ok || c != b {
		t.Fatal("late disconnect evicted replacement")
	}
	h.Remove("a", b)
	b.Close()
	if _, ok := h.Get("a"); ok {
		t.Fatal("still online")
	}
}
func TestSaturation(t *testing.T) {
	c := &Reverse{waiting: make(chan struct{}, 1)}
	ctx, cancel := context.WithTimeout(context.Background(), time.Millisecond)
	defer cancel()
	r, _ := http.NewRequestWithContext(ctx, "GET", "/", nil)
	if _, err := c.RoundTrip(r); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	if len(c.waiting) != 0 {
		t.Fatal("leaked waiter")
	}
	c.waiting <- struct{}{}
	for _, method := range []string{"GET", "CONNECT"} {
		r.Method = method
		if _, err := c.RoundTrip(r); err != ErrBusy {
			t.Fatal(err)
		}
	}
}
