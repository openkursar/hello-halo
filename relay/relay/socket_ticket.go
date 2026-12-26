package relay

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"sync"
	"time"
)

// A ticket is useless without the original route and browser grant cookies.
// The marker hashes both, including the enrollment and selection nonce.
type socketTickets struct {
	sync.Mutex
	pending map[[32]byte]time.Time
}

func (t *socketTickets) issue(marker string) string {
	t.Lock()
	defer t.Unlock()
	if t.pending == nil {
		t.pending = make(map[[32]byte]time.Time)
	}
	now := time.Now()
	for k, exp := range t.pending {
		if !exp.After(now) {
			delete(t.pending, k)
		}
	}
	if len(t.pending) >= 8192 {
		return ""
	}
	var b [32]byte
	rand.Read(b[:])
	ticket := hex.EncodeToString(b[:])
	t.pending[sha256.Sum256([]byte(marker+":"+ticket))] = now.Add(30 * time.Second)
	return ticket
}
func (t *socketTickets) consume(marker, ticket string) bool {
	if marker == "" || len(ticket) != 64 {
		return false
	}
	k := sha256.Sum256([]byte(marker + ":" + ticket))
	t.Lock()
	defer t.Unlock()
	exp := t.pending[k]
	delete(t.pending, k)
	return exp.After(time.Now())
}
func (s *Server) issueSocketTicket(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != "POST" {
		w.WriteHeader(405)
		return
	}
	user := s.authUser(w, r)
	if user == "" {
		return
	}
	device, id := s.selection(r, user)
	marker := sessionMarker(s.browserSession(r, user, device, id), pageBinding(r, id))
	if marker == "" || r.Header.Get("Authorization") != "Bearer "+marker {
		w.WriteHeader(401)
		return
	}
	ticket := s.wsTickets.issue(marker)
	if ticket == "" {
		w.WriteHeader(503)
		return
	}
	writeJSON(w, 200, map[string]string{"ticket": ticket})
}
