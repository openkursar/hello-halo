package binding

import (
	"os"
	"testing"
	"time"
)

func TestV2Reservation(t *testing.T) {
	path := t.TempDir() + "/state.json"
	s, err := New(path, 10)
	if err != nil {
		t.Fatal(err)
	}
	const id = "21000000-0000-4000-8000-000000000001"
	m := Metadata{"OfficeOA01", "Halo"}
	type result struct {
		code, key string
		err       error
	}
	ch := make(chan result, 24)
	for i := 0; i < cap(ch); i++ {
		go func() { c, k, _, e := s.IssuePairing(id, m); ch <- result{c, k, e} }()
	}
	var winner result
	for i := 0; i < cap(ch); i++ {
		r := <-ch
		if r.err != nil {
			t.Fatalf("issue error: %v", r.err)
		}
		if winner.code == "" {
			winner = r
		} else if r.code != winner.code || r.key != winner.key {
			t.Fatal("concurrent duplicate reservation")
		}
	}
	if winner.code == "" {
		t.Fatal("no reservation")
	}
	s.path = path + "/missing/state.json"
	if _, _, err := s.Pair("owner", winner.code); err == nil || len(s.Devices("owner")) != 0 {
		t.Fatal("failed write published binding")
	}
	s.path = path
	_, token, err := s.Pair("owner", winner.code)
	if err != nil {
		t.Fatal(err)
	}
	before := s.BindingID("owner", id)
	if _, _, _, err := s.IssuePairing(id, m); err != ErrBound {
		t.Fatal("replaced bound device")
	}
	if _, _, err := s.Pair("other", winner.code); err == nil {
		t.Fatal("replayed code")
	}
	if _, err := s.Claim(id, winner.code); err == nil {
		t.Fatal("claimed with browser code")
	}
	m.Hostname = "NewOA01"
	if s.Refresh(id, "wrong", m) == nil || s.Devices("owner")[0].Hostname == m.Hostname {
		t.Fatal("unauthorized rename")
	}
	if s.Refresh(id, token, m) != nil || s.BindingID("owner", id) != before {
		t.Fatal("rename changed binding")
	}
	restored, err := New(path, 10)
	if err != nil || restored.Devices("owner")[0].Hostname != m.Hostname {
		t.Fatal("rename not durable")
	}
	if s.Unbind("owner", id) != nil {
		t.Fatal("unbind")
	}
	if _, err := s.Claim(id, winner.key); err == nil {
		t.Fatal("unbound claim")
	}
	code, _, _, _ := s.IssuePairing(id, m)
	p := s.pending[code]
	p.expires = time.Now().Add(-time.Second)
	s.pending[code] = p
	if _, _, _, err := s.IssuePairing(id, m); err != nil {
		t.Fatal("expired reservation")
	}
	if err := os.WriteFile(path, []byte(`{"users":{}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := New(path, 10); err == nil {
		t.Fatal("accepted old state")
	}
}
