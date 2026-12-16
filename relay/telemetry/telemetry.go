// Package telemetry batches relay events by user and tracks device usage sessions.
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

const sessionGap = 30 * time.Minute

const batchInterval = 60 * time.Second

// maxBatchEvents caps the shared queue before events are split by user.
const maxBatchEvents = 512

// ClientVersion is reported as context.client_version. Bump when the event
// vocabulary changes so dashboards can split by generation.
const ClientVersion = "relay-v1"

// All relay instances share one install ID; context.user_id distinguishes users.
const installID = "halo-relay"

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

// New returns a disabled sink if either endpoint or apiKey is empty.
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

// Running reports whether telemetry was enabled at construction, even after Close.
func (s *Sink) Running() bool { return s != nil && s.running }

// Endpoint returns the backend base URL ("" when disabled) — for startup
// logs only; never logged with the key.
func (s *Sink) Endpoint() string {
	if s == nil {
		return ""
	}
	return s.endpoint
}

// Track drops the event if the sink is disabled, closed, or full.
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

// Warn once until the next successful POST. Caller holds s.mu.
func (s *Sink) warnDroppedLocked() {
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

// The backend accepts one user per batch. Drop failed batches rather than retry during outages.
func (s *Sink) flushOnce() {
	s.mu.Lock()
	if len(s.queue) == 0 {
		s.mu.Unlock()
		return
	}
	batch := s.queue
	s.queue = nil
	s.mu.Unlock()

	byUser := map[string][]Event{}
	for _, e := range batch {
		byUser[e.User] = append(byUser[e.User], e)
	}
	for user, events := range byUser {
		if s.requests.Err() == nil && s.post(user, events) {
			continue
		}
		s.mu.Lock()
		s.dropped += uint64(len(events))
		s.mu.Unlock()
	}
}

func (s *Sink) post(user string, events []Event) bool {
	ctx := map[string]any{
		"install_id":     installID,
		"client_version": ClientVersion,
		"platform":       "relay",
	}
	if user != "" {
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
	now  func() time.Time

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

// Touch records one tunneled request. Only Sweep or explicit settlement ends a session.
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

// Sweep settles sessions idle longer than sessionGap, including idle time in their duration.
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

// NewLiveness starts a heartbeat only for an enabled sink.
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
				select {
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

// Beats drops ticks when the buffer is full. Close does not close this channel.
func (l *Liveness) Beats() <-chan time.Time { return l.beats }

// Close stops the heartbeat.
func (l *Liveness) Close() {
	if l == nil {
		return
	}
	select {
	case <-l.done:
		return
	default:
	}
	close(l.stop)
	<-l.done
}

const HeartbeatInterval = 5 * time.Minute
