package httpapi_test

// A team's first host comes back after its members elected a successor that
// now holds the room. The gateway never displaces a connected host, so the
// returning node reclaims the office over the federation plane: its refused
// session stays in the room as a pending member, reaches the room's host and
// hears back, and attaches once the successor steps down and leaves.

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/openkursar/hello-halo/gateway/internal/gwtest"
	"github.com/openkursar/hello-halo/gateway/internal/room"
	"github.com/openkursar/hello-halo/gateway/internal/wire"
)

func expectRefusalTerm(t *testing.T, env wire.Envelope, code string, term int64) {
	t.Helper()
	expectGwError(t, env, code)
	var p wire.GwError
	if err := json.Unmarshal(env.Payload, &p); err != nil {
		t.Fatalf("refusal payload: %v", err)
	}
	if p.Term == nil || *p.Term != term {
		t.Fatalf("refusal term = %v, want %d (payload=%s)", p.Term, term, env.Payload)
	}
}

func TestRefusedAttachReportsPinnedTermAndLeavesPinAlone(t *testing.T) {
	srv, m := newGateway(t, gatewayOpts{room: room.Config{HostRetention: time.Hour}})
	successorNode, ownerNode := gwtest.NewNode(t, 1), gwtest.NewNode(t, 2)

	successor := gwtest.Dial(t, srv)
	successor.Auth(successorNode, office)
	hostAttachTerm(successor, office, 3)
	successor.Expect(wire.TypeGwAttached, 2*time.Second)

	owner := gwtest.Dial(t, srv)
	owner.Auth(ownerNode, office)
	owner.Send(map[string]any{"type": "gw:host-attach", "payload": map[string]any{"officeId": office}})
	expectRefusalTerm(t, owner.Recv(2*time.Second), wire.CodeHostConflict, 3)

	// A higher term does not displace a connected host, and the refusal must not
	// move the pin or count a takeover.
	hostAttachTerm(owner, office, 5)
	expectRefusalTerm(t, owner.Recv(2*time.Second), wire.CodeHostConflict, 3)
	if got := m.HostTakeoversTotal.Load(); got != 0 {
		t.Fatalf("host takeovers = %d after refused attaches, want 0", got)
	}

	// The successor keeps the room: a reconnect at its own term is admitted.
	again := gwtest.Dial(t, srv)
	again.Auth(successorNode, office)
	hostAttachTerm(again, office, 3)
	again.Expect(wire.TypeGwAttached, 2*time.Second)
}

func TestStaleTermRefusalReportsPinnedTerm(t *testing.T) {
	srv, _ := newGateway(t, gatewayOpts{room: room.Config{HostRetention: time.Hour}})
	successorNode, ownerNode := gwtest.NewNode(t, 1), gwtest.NewNode(t, 2)

	successor := gwtest.Dial(t, srv)
	successor.Auth(successorNode, office)
	hostAttachTerm(successor, office, 4)
	successor.Expect(wire.TypeGwAttached, 2*time.Second)
	_ = successor.Conn.Close()

	owner := gwtest.Dial(t, srv)
	owner.Auth(ownerNode, office)
	hostAttachTerm(owner, office, 2)
	expectRefusalTerm(t, owner.Recv(2*time.Second), wire.CodeStaleTerm, 4)
}

func TestRefusedHostReachesRoomHostAndAttachesWhenItLeaves(t *testing.T) {
	srv, m := newGateway(t, gatewayOpts{room: room.Config{HostRetention: time.Hour}})
	successorNode, ownerNode := gwtest.NewNode(t, 1), gwtest.NewNode(t, 2)

	successor := gwtest.Dial(t, srv)
	successor.Auth(successorNode, office)
	hostAttachTerm(successor, office, 1)
	successor.Expect(wire.TypeGwAttached, 2*time.Second)

	owner := gwtest.Dial(t, srv)
	owner.Auth(ownerNode, office)
	owner.Send(map[string]any{"type": "gw:host-attach", "payload": map[string]any{"officeId": office}})
	expectRefusalTerm(t, owner.Recv(2*time.Second), wire.CodeHostConflict, 1)

	// The refused session is a pending member: its frames reach the room's host
	// with the proven origin stamped...
	owner.SendFederation("", fedPayload(ownerNode, "catchup-request", map[string]any{"lastAckedSeq": 10, "fid": "probe-1"}))
	probe := successor.Expect(wire.TypeFederation, 2*time.Second)
	if payloadKind(t, probe) != "catchup-request" || probe.From != ownerNode.ID {
		t.Fatalf("host got kind=%q from=%q, want catchup-request from the owner", payloadKind(t, probe), probe.From)
	}

	// ...and the host's addressed answer reaches it before any admission.
	successor.SendFederation(ownerNode.ID, fedPayload(successorNode, "catchup-response", map[string]any{
		"term": 1, "reFid": "probe-1", "mode": "incremental", "entries": []any{}, "committedSeq": 12, "fid": "r-1",
	}))
	reply := owner.Expect(wire.TypeFederation, 2*time.Second)
	if payloadKind(t, reply) != "catchup-response" {
		t.Fatalf("owner got %q, want catchup-response", payloadKind(t, reply))
	}

	// The successor steps down and closes its room claim: the owner's session
	// hears the room free up and attaches on it with the higher term.
	_ = successor.Conn.Close()
	owner.Expect(wire.TypeGwHostLost, 2*time.Second)
	hostAttachTerm(owner, office, 2)
	owner.Expect(wire.TypeGwAttached, 2*time.Second)
	if got := m.HostTakeoversTotal.Load(); got != 1 {
		t.Fatalf("host takeovers = %d, want 1", got)
	}
}
