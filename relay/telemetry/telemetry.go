// Package telemetry reports relay usage to the Halo telemetry backend
// (a Halo telemetry backend, POST /v1/events) under `relay.*` event
// names. The desktop client already reports per-install events; the relay is
// the only component that knows the *person* (gateway-authenticated user ID)
// and the *device binding*, so the relay reports exactly that and nothing
// that duplicates desktop-side metrics:
//
//	relay.session     user, deviceId, durationMs, reqCount  (a usage session)
//	relay.pair        user, deviceId                        (binding funnel)
//	relay.unbind      user, deviceId
//	relay.desktop_up  deviceId, durationMs                  (device availability)
//	relay.desktop_down deviceId
//	relay.heartbeat   —                                 (relay liveness)
//
// A session is per (user, deviceId) with a 30-minute activity gap: every
// tunneled request touches the tracker, an idle session settles into one
// relay.session event, and the flusher sweeps the idle ones. identity maps
// to the backend's per-batch context: install_id "halo-relay" (one logical
// install), user_id the user ID, platform "relay" (so every event the
// backend stores is extractable with WHERE platform='relay'), and
// client_version a compile-time tag.
//
// Disabled when endpoint or apiKey is empty — then every method is a no-op
// and no goroutine runs.
package telemetry

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"
)

// sessionGap is the idle window that closes a session (web-analytics
// standard: 30 minutes without a request settles the session).
const sessionGap = 30 * time.Minute

// batchInterval is the flush cadence when nothing settles a batch earlier.
const batchInterval = 60 * time.Second

// maxBatchEvents bounds one POST payload. Sessions+pairings+availability
// events are single-digit daily per user; the cap only guards a runaway.
const maxBatchEvents = 512

// ClientVersion is reported as context.client_version. Bump when the event
// vocabulary changes so dashboards can split by generation.
const ClientVersion = "relay-v1"

// installID is the context.install_id for every batch. One relay process is
// one logical "install"; per-user distinction lives in context.user_id.
const installID = "halo-relay"

// Event is one reportable relay fact.
type Event struct {
	Name       string
	User       string // user ID; "" for relay-scoped (no user) events
	Props      map[string]any
	clientTime time.Time
}

// Sink batches events and POSTs them to the telemetry backend.
// The zero value (or New with empty endpoint/key) is disabled and safe.
type Sink struct {
	endpoint  string
	apiKey    string
	client    *http.Client
	requests  context.Context
	cancel    context.CancelFunc
	closeOnce sync.Once

	mu            sync.Mutex
	queue         []Event
	dropped       uint64 // events lost to a full queue or failed POST
	droppedWarned bool
	running       bool
	stop          chan struct{}
	stopped       chan struct{}
}

// New creates a sink. Empty endpoint or apiKey disables it (all methods
// no-op, no goroutine), mirroring the desktop client's empty-credential
// disable semantics.
func New(endpoint, apiKey string) *Sink {
	return newSink(endpoint, apiKey, batchInterval)
}

func newSink(endpoint, apiKey string, interval time.Duration) *Sink {
	s := &Sink{stop: make(chan struct{}), stopped: make(chan struct{})}
	if endpoint == "" || apiKey == "" {
		return s
	}
	s.endpoint = strings.TrimSuffix(endpoint, "/")
	s.apiKey = apiKey
	s.client = &http.Client{Timeout: 10 * time.Second}
	s.requests, s.cancel = context.WithCancel(context.Background())
	s.running = true
	go s.loop(interval)
	return s
}

// Running reports whether the sink posts events.
func (s *Sink) Running() bool { return s != nil && s.running }

// Endpoint returns the backend base URL ("" when disabled) — for startup
// logs only; never logged with the key.
func (s *Sink) Endpoint() string {
	if s == nil {
		return ""
	}
	return s.endpoint
}

// Track queues one event. Never blocks, never panics on a disabled sink.
func (s *Sink) Track(e Event) {
	if s == nil || !s.running {
		return
	}
	if e.Name == "" {
		return
	}
	s.mu.Lock()
	select {
	case <-s.stop:
		s.mu.Unlock()
		return
	default:
	}
	if len(s.queue) < maxBatchEvents {
		s.queue = append(s.queue, e)
	} else {
		s.dropped++
		s.warnDroppedLocked()
	}
	s.mu.Unlock()
}

// warnDroppedLocked reports queue overflow at most once per hour (caller
// holds the lock).
func (s *Sink) warnDroppedLocked() {
	// Throttled by resetting on successful flush; see flush().
	if s.droppedWarned {
		return
	}
	s.droppedWarned = true
	log.Printf("[Telemetry] queue full (%d cap) — dropping events", maxBatchEvents)
}

// Close flushes best-effort and stops the flusher goroutine.
func (s *Sink) Close() {
	if s == nil || !s.running {
		return
	}
	s.closeWithin(5 * time.Second)
}

// In-flight requests and the final queue share one shutdown budget.
func (s *Sink) closeWithin(budget time.Duration) {
	s.closeOnce.Do(func() {
		s.mu.Lock()
		before := s.dropped
		close(s.stop)
		s.mu.Unlock()
		timer := time.AfterFunc(budget, s.cancel)
		defer timer.Stop()
		defer s.cancel()
		<-s.stopped
		s.flushOnce()
		s.mu.Lock()
		lost := s.dropped - before
		s.mu.Unlock()
		if lost > 0 {
			log.Printf("[Telemetry] shutdown: %d events not confirmed", lost)
		}
	})
}

// loop is the flusher goroutine: periodic flush + shutdown.
func (s *Sink) loop(interval time.Duration) {
	defer close(s.stopped)
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-t.C:
			s.flushOnce()
		case <-s.stop:
			return
		}
	}
}

// flushOnce drains the queue into one POST per distinct user.
// A failed POST drops its batch (counted) — telemetry must never retry into
// a backend that is down and never block the data path.
func (s *Sink) flushOnce() {
	s.mu.Lock()
	if len(s.queue) == 0 {
		s.mu.Unlock()
		return
	}
	batch := s.queue
	s.queue = nil
	s.mu.Unlock()

	// One batch per distinct user (context is per-batch in the backend).
	byUser := map[string][]Event{}
	for _, e := range batch {
		byUser[e.User] = append(byUser[e.User], e)
	}
	for user, events := range byUser {
		if s.requests.Err() == nil && s.post(user, events) {
			continue
		}
		// Re-count the loss; the events themselves are gone (drop, no retry).
		s.mu.Lock()
		s.dropped += uint64(len(events))
		s.mu.Unlock()
	}
}

// post sends one user's events as one ingest batch. Returns success.
func (s *Sink) post(user string, events []Event) bool {
	ctx := map[string]any{
		"install_id":     installID,
		"client_version": ClientVersion,
		"platform":       "relay",
	}
	if user != "" {
		// Real user ID — the relay is the only source of person-level
		// identity in the whole pipeline. "" keeps the anonymous batch free
		// of a user_id key: the backend's active_users counts
		// COALESCE(user_id, install_id), and "halo-relay" would otherwise
		// show up as a phantom user row.
		ctx["user_id"] = user
	}
	evs := make([]map[string]any, 0, len(events))
	for _, e := range events {
		ts := e.clientTime
		if ts.IsZero() {
			ts = time.Now()
		}
		ev := map[string]any{"event": e.Name, "ts": ts.UnixMilli()}
		if len(e.Props) > 0 {
			ev["props"] = e.Props
		}
		evs = append(evs, ev)
	}
	payload, err := json.Marshal(map[string]any{
		"sent_at": time.Now().UnixMilli(),
		"context": ctx,
		"events":  evs,
	})
	if err != nil {
		return false
	}

	req, err := http.NewRequestWithContext(s.requests, http.MethodPost, s.endpoint+"/v1/events", bytes.NewReader(payload))
	if err != nil {
		return false
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+s.apiKey)
	resp, err := s.client.Do(req)
	if err != nil {
		log.Printf("[Telemetry] post failed: %v", err)
		return false
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		log.Printf("[Telemetry] post rejected: %s", resp.Status)
		return false
	}
	s.mu.Lock()
	s.droppedWarned = false // overflow warning re-arms after a healthy post
	s.mu.Unlock()
	return true
}

// Sessions tracks per (user, deviceId) usage sessions and settles idle ones
// into relay.session events. The zero value is not usable — construct with
// NewSessions.
type Sessions struct {
	sink *Sink
	now  func() time.Time // injectable clock for tests

	mu   sync.Mutex
	live map[sessionKey]*sessionState
}

type sessionKey struct {
	user, deviceId string
}

type sessionState struct {
	started  time.Time
	lastSeen time.Time
	reqCount int64
}

// NewSessions creates a session tracker feeding sink (nil sink disables).
func NewSessions(sink *Sink) *Sessions {
	return &Sessions{sink: sink, now: time.Now, live: map[sessionKey]*sessionState{}}
}

// Touch records one tunneled request: opens the session on first sight and
// extends it on every subsequent one. Called from the browser hot path, so
// it is one map lookup and never blocks.
func (t *Sessions) Touch(user, deviceId string) {
	if t == nil || t.sink == nil || !t.sink.running {
		return
	}
	if user == "" || deviceId == "" {
		return
	}
	now := t.now()
	t.mu.Lock()
	k := sessionKey{user, deviceId}
	st, ok := t.live[k]
	if !ok {
		t.live[k] = &sessionState{started: now, lastSeen: now, reqCount: 1}
		t.mu.Unlock()
		return
	}
	st.lastSeen = now
	st.reqCount++
	t.mu.Unlock()
}

// settleLocked emits the session event and removes it. Caller holds the lock.
func (t *Sessions) settleLocked(k sessionKey, st *sessionState, now time.Time) {
	dur := now.Sub(st.started).Milliseconds()
	if dur < 0 {
		dur = 0
	}
	t.sink.Track(Event{
		Name:       "relay.session",
		User:       k.user,
		Props:      map[string]any{"deviceId": k.deviceId, "durationMs": dur, "reqCount": st.reqCount},
		clientTime: now,
	})
	delete(t.live, k)
}

// Sweep settles every session idle beyond the gap. main runs it on the same
// ticker as the heartbeat so idle sessions close without a request arriving
// to trigger them.
func (t *Sessions) Sweep() {
	if t == nil || t.sink == nil {
		return
	}
	now := t.now()
	t.mu.Lock()
	for k, st := range t.live {
		if now.Sub(st.lastSeen) > sessionGap {
			t.settleLocked(k, st, now)
		}
	}
	t.mu.Unlock()
}

// Close settles every live session (process shutdown).
func (t *Sessions) Close() {
	if t == nil || t.sink == nil {
		return
	}
	now := t.now()
	t.mu.Lock()
	for k, st := range t.live {
		t.settleLocked(k, st, now)
	}
	t.mu.Unlock()
}

// FlushNow is a test hook: settle all sessions regardless of idle time.
func (t *Sessions) FlushNow() {
	if t == nil || t.sink == nil {
		return
	}
	now := t.now()
	t.mu.Lock()
	for k, st := range t.live {
		t.settleLocked(k, st, now)
	}
	t.mu.Unlock()
}

// Liveness emits relay.heartbeat on an interval. Stop with Close.
type Liveness struct {
	sink  *Sink
	stop  chan struct{}
	done  chan struct{}
	beats chan time.Time
}

// NewLiveness starts the heartbeat loop. Nil sink disables (returns a
// disabled Liveness whose Close is a no-op). Beats() exposes each tick so
// the caller can ride its cadence (the relay sweeps sessions on it).
func NewLiveness(sink *Sink, interval time.Duration) *Liveness {
	l := &Liveness{
		sink:  sink,
		stop:  make(chan struct{}),
		done:  make(chan struct{}),
		beats: make(chan time.Time, 1),
	}
	if sink == nil || !sink.running {
		close(l.done)
		return l
	}
	go func() {
		defer close(l.done)
		t := time.NewTicker(interval)
		defer t.Stop()
		for {
			select {
			case now := <-t.C:
				sink.Track(Event{Name: "relay.heartbeat", clientTime: now})
				select { // non-blocking: a beat nobody reads is dropped
				case l.beats <- now:
				default:
				}
			case <-l.stop:
				return
			}
		}
	}()
	return l
}

// Beats yields the heartbeat ticks (dropped when unread). The channel
// closes when the liveness stops.
func (l *Liveness) Beats() <-chan time.Time { return l.beats }

// Close stops the heartbeat.
func (l *Liveness) Close() {
	if l == nil {
		return
	}
	select {
	case <-l.done:
		return // disabled or already stopped
	default:
	}
	close(l.stop)
	<-l.done
}

// HeartbeatInterval is the relay liveness cadence.
const HeartbeatInterval = 5 * time.Minute
