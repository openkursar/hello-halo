package telemetry

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

func TestShutdownSharesBudgetWithInFlightBatch(t *testing.T) {
	started := make(chan struct{}, 8)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		started <- struct{}{}
		select {
		case <-r.Context().Done():
		case <-time.After(3 * time.Second):
		}
	}))
	defer srv.Close()
	s := newSink(srv.URL, "fixture", 10*time.Millisecond)
	defer s.Close()
	s.Track(Event{Name: "relay.session", User: "first"})
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("periodic request did not start")
	}
	for _, user := range []string{"second", "third", "fourth"} {
		s.Track(Event{Name: "relay.session", User: user})
	}
	start := time.Now()
	s.closeWithin(100 * time.Millisecond)
	if elapsed := time.Since(start); elapsed > time.Second || len(started) != 0 || s.dropped != 4 {
		t.Fatalf("elapsed=%s extra posts=%d unconfirmed=%d", elapsed, len(started), s.dropped)
	}
}

// fakeBackend captures every ingest POST.
type fakeBackend struct {
	mu      sync.Mutex
	batches []map[string]any
	key     string
	path    string
}

func newFakeBackend(t *testing.T) (*fakeBackend, *httptest.Server) {
	t.Helper()
	fb := &fakeBackend{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var batch map[string]any
		_ = json.Unmarshal(body, &batch)
		fb.mu.Lock()
		fb.path = r.URL.Path
		fb.key = r.Header.Get("Authorization")
		fb.batches = append(fb.batches, batch)
		fb.mu.Unlock()
		w.WriteHeader(200)
		_, _ = w.Write([]byte(`{"accepted":1}`))
	}))
	t.Cleanup(srv.Close)
	return fb, srv
}

// batchFor returns the captured batch whose context.user_id matches the
// wanted user ("" matches the anonymous batch, which has no user_id key).
// Flush order across users is nondeterministic.
func (f *fakeBackend) batchFor(user string) map[string]any {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, b := range f.batches {
		ctx, _ := b["context"].(map[string]any)
		if ctx == nil {
			continue
		}
		got, has := ctx["user_id"]
		if user == "" && !has {
			return b
		}
		if user != "" && has && got == user {
			return b
		}
	}
	return nil
}

// Disabled sink: no goroutine, all methods no-op.
func TestDisabledSink(t *testing.T) {
	s := New("", "")
	if s.running {
		t.Fatal("empty endpoint must disable")
	}
	s.Track(Event{Name: "x"}) // must not panic
	s.Close()

	var nilSink *Sink
	nilSink.Track(Event{Name: "x"})
	nilSink.Close()

	tr := NewSessions(nilSink)
	tr.Touch("u", "s")
	tr.Sweep()
	tr.Close()

	var nilTracker *Sessions
	nilTracker.Touch("u", "s")

	l := NewLiveness(nilSink, time.Millisecond)
	l.Close()
}

// One flush posts one batch per distinct user, with the right context and
// Bearer header, and the backend's accepted wire shape.
func TestFlushPerUserBatch(t *testing.T) {
	fb, srv := newFakeBackend(t)
	s := New(srv.URL, "test-key")
	defer s.Close()

	s.Track(Event{Name: "relay.pair", User: "sample-user-a", Props: map[string]any{"deviceId": "host-a"}})
	s.Track(Event{Name: "relay.session", User: "sample-user-a", Props: map[string]any{"deviceId": "host-a", "durationMs": 60_000, "reqCount": 3}})
	s.Track(Event{Name: "relay.desktop_up", Props: map[string]any{"deviceId": "host-a"}})
	s.flushOnce()

	batch := fb.batchFor("sample-user-a")
	if batch == nil {
		t.Fatal("no POST received for sample-user-a")
	}
	if fb.path != "/v1/events" {
		t.Fatalf("path = %q", fb.path)
	}
	if fb.key != "Bearer test-key" {
		t.Fatalf("auth = %q", fb.key)
	}
	ctx := batch["context"].(map[string]any)
	if ctx["user_id"] != "sample-user-a" || ctx["install_id"] != "halo-relay" || ctx["platform"] != "relay" {
		t.Fatalf("context = %v", ctx)
	}
	// The anonymous batch (desktop_up) must carry no user_id key at all.
	anon := fb.batchFor("")
	if anon == nil {
		t.Fatal("no anonymous POST received")
	}
	if _, has := anon["context"].(map[string]any)["user_id"]; has {
		t.Fatalf("anonymous batch leaked user_id: %v", anon["context"])
	}
	evs := batch["events"].([]any)
	if len(evs) != 2 { // sample-user-a's two events share one batch
		t.Fatalf("expected 2 events in sample-user-a batch, got %d", len(evs))
	}
	first := evs[0].(map[string]any)
	if first["event"] != "relay.pair" {
		t.Fatalf("event = %v", first)
	}
	if _, ok := batch["sent_at"]; !ok {
		t.Fatal("missing sent_at")
	}
}

// Failed POST drops the batch without retry and without blocking.
func TestFailedPostDrops(t *testing.T) {
	calls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.WriteHeader(500)
	}))
	defer srv.Close()
	s := New(srv.URL, "k")
	defer s.Close()

	s.Track(Event{Name: "relay.heartbeat"})
	s.flushOnce()
	s.flushOnce() // second flush: queue empty, no second POST for same event
	if calls != 1 {
		t.Fatalf("expected exactly 1 POST, got %d", calls)
	}
	s.mu.Lock()
	dropped := s.dropped
	s.mu.Unlock()
	if dropped != 1 {
		t.Fatalf("dropped = %d, want 1", dropped)
	}
}

// Sessions: touch opens, gap closes, duration and reqCount settle.
func TestSessionLifecycle(t *testing.T) {
	_, srv := newFakeBackend(t)
	s := New(srv.URL, "k")
	defer s.Close()

	base := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)
	now := base
	tr := NewSessions(s)
	tr.now = func() time.Time { return now }

	tr.Touch("sample-user-a", "host-a")
	now = now.Add(5 * time.Minute)
	tr.Touch("sample-user-a", "host-a")
	tr.Touch("sample-user-a", "host-a")

	// Within the gap: no session event yet.
	tr.Sweep()
	if got := len(s.queue); got != 0 {
		t.Fatalf("queue = %d, want 0", got)
	}

	// Beyond the gap: sweep settles exactly one relay.session.
	now = now.Add(31 * time.Minute)
	tr.Sweep()
	if got := len(s.queue); got != 1 {
		t.Fatalf("queue = %d, want 1", got)
	}
	e := s.queue[0]
	if e.Name != "relay.session" || e.User != "sample-user-a" {
		t.Fatalf("event = %+v", e)
	}
	if e.Props["deviceId"] != "host-a" || e.Props["reqCount"] != int64(3) {
		t.Fatalf("props = %v", e.Props)
	}
	if e.Props["durationMs"] != int64(36*60*1_000*1) { // 10:00 -> 10:36
		t.Fatalf("durationMs = %v", e.Props["durationMs"])
	}

	// Touch after settle opens a fresh session (reqCount resets).
	tr.Touch("sample-user-a", "host-a")
	tr.FlushNow()
	if got := len(s.queue); got != 2 {
		t.Fatalf("queue = %d, want 2", got)
	}
	if s.queue[1].Props["reqCount"] != int64(1) {
		t.Fatalf("second session reqCount = %v", s.queue[1].Props["reqCount"])
	}
}

// Close settles every live session regardless of idle time.
func TestSessionsClose(t *testing.T) {
	s := New("", "") // disabled sink: Close still must not panic
	tr := NewSessions(s)
	tr.Touch("u", "s")
	tr.Close()
}
