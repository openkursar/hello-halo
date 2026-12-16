package relay

import (
	"strings"
	"testing"
	"time"
)

func TestSocketTicket(t *testing.T) {
	var tickets socketTickets
	v := tickets.issue("page")
	if tickets.consume("other", v) || !tickets.consume("page", v) || tickets.consume("page", v) {
		t.Fatal("wrong binding or replay")
	}
	v = tickets.issue("page")
	for k := range tickets.pending {
		tickets.pending[k] = time.Now()
	}
	if tickets.consume("page", v) {
		t.Fatal("expired")
	}
}
func TestActivateRevocation(t *testing.T) {
	s, id, _ := newTestServer(t)
	store := s.cfg.Store
	epoch := strings.Repeat("a", 64)
	if store.Activate(alice, deviceA, id, epoch) != nil || store.Grant(alice, deviceA, id, "grant") != nil {
		t.Fatal("setup")
	}
	if store.Activate(alice, deviceA, "old", epoch) == nil || store.Activate(alice, deviceA, id, epoch) != nil || !store.Authorized(alice, deviceA, id, "grant") {
		t.Fatal("same epoch should retain grant")
	}
	if store.Activate(alice, deviceA, id, strings.Repeat("b", 64)) != nil || store.Authorized(alice, deviceA, id, "grant") {
		t.Fatal("offline password rotation must revoke grant")
	}
}
