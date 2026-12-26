package binding

import "testing"

func TestRevokeBrowsers(t *testing.T) {
	path := t.TempDir() + "/bindings.json"
	s, err := New(path, 16)
	if err != nil {
		t.Fatal(err)
	}
	const id = "00000000-0000-4000-8000-000000000001"
	code, _, _, err := s.IssuePairing(id, Metadata{Hostname: "PC", ProductName: "Halo"})
	if err != nil {
		t.Fatal(err)
	}
	_, token, err := s.Pair("owner", code)
	if err != nil {
		t.Fatal(err)
	}
	binding := s.BindingID("owner", id)
	for _, v := range []string{"a", "b"} {
		if err := s.Grant("owner", id, binding, v); err != nil {
			t.Fatal(err)
		}
	}
	if s.RevokeBrowsers(id, "wrong") == nil || !s.Authorized("owner", id, binding, "a") {
		t.Fatal("wrong device credential revoked grants")
	}
	if err := s.RevokeSession("owner", id, binding, "a"); err != nil || s.Authorized("owner", id, binding, "a") || !s.Authorized("owner", id, binding, "b") {
		t.Fatal("isolated session revoke failed")
	}
	if err := s.RevokeBrowsers(id, token); err != nil {
		t.Fatal(err)
	}
	s, err = New(path, 16)
	if err != nil {
		t.Fatal(err)
	}
	if s.BindingID("owner", id) != binding || s.Authorized("owner", id, binding, "a") || s.Authorized("owner", id, binding, "b") {
		t.Fatal("revocation not durable or binding lost")
	}
}

func TestRevocationWriteFailureDoesNotRestoreAccess(t *testing.T) {
	s, err := New(t.TempDir()+"/state", 1)
	if err != nil {
		t.Fatal(err)
	}
	const id = "00000000-0000-4000-8000-000000000001"
	code, _, _, err := s.IssuePairing(id, Metadata{Hostname: "PC", ProductName: "Halo"})
	if err != nil {
		t.Fatal(err)
	}
	_, token, err := s.Pair("owner", code)
	if err != nil {
		t.Fatal(err)
	}
	b := s.BindingID("owner", id)
	if err := s.Grant("owner", id, b, "old"); err != nil {
		t.Fatal(err)
	}
	s.path = t.TempDir() + "/missing/state"
	if s.RevokeBrowsers(id, token) == nil || s.Authorized("owner", id, b, "old") {
		t.Fatal("failed save restored access")
	}
}

func TestBrowserGrantsFollowEnrollment(t *testing.T) {
	path := t.TempDir() + "/bindings.json"
	open := func() *Store {
		s, err := New(path, 16)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	s := open()
	pair := func(deviceId string) string {
		code, _, _, err := s.IssuePairing(deviceId, Metadata{Hostname: "PC", ProductName: "Halo"})
		if err != nil {
			t.Fatal(err)
		}
		if _, _, err = s.Pair("owner", code); err != nil {
			t.Fatal(err)
		}
		return s.BindingID("owner", deviceId)
	}
	a, b := pair("00000000-0000-4000-8000-000000000001"), pair("00000000-0000-4000-8000-000000000002")
	for _, grant := range [][]string{{"00000000-0000-4000-8000-000000000001", a, "edge"}, {"00000000-0000-4000-8000-000000000001", a, "chrome"}, {"00000000-0000-4000-8000-000000000002", b, "other"}} {
		if err := s.Grant("owner", grant[0], grant[1], grant[2]); err != nil {
			t.Fatal(err)
		}
	}
	s = open()
	if !s.Authorized("owner", "00000000-0000-4000-8000-000000000001", a, "edge") || !s.Authorized("owner", "00000000-0000-4000-8000-000000000001", a, "chrome") || s.Authorized("stranger", "00000000-0000-4000-8000-000000000001", a, "edge") || s.Authorized("owner", "00000000-0000-4000-8000-000000000002", b, "edge") {
		t.Fatal("invalid restored session scope")
	}
	s.byUser["owner"].Devices["00000000-0000-4000-8000-000000000001"].Sessions[0].Expires = s.byUser["owner"].Devices["00000000-0000-4000-8000-000000000001"].PairedAt
	if s.Authorized("owner", "00000000-0000-4000-8000-000000000001", a, "chrome") || !s.Authorized("owner", "00000000-0000-4000-8000-000000000001", a, "edge") {
		t.Fatal("expiry must be per session")
	}
	if err := s.Unbind("owner", "00000000-0000-4000-8000-000000000001"); err != nil {
		t.Fatal(err)
	}
	replacement := pair("00000000-0000-4000-8000-000000000001")
	s = open()
	if replacement == a || s.Grant("owner", "00000000-0000-4000-8000-000000000001", a, "delayed-login") == nil || !s.Authorized("owner", "00000000-0000-4000-8000-000000000002", b, "other") {
		t.Fatal("wrong enrollment lifetime")
	}
	for _, id := range []string{a, replacement} {
		for _, client := range []string{"edge", "chrome", "delayed-login"} {
			if s.Authorized("owner", "00000000-0000-4000-8000-000000000001", id, client) {
				t.Fatal("revoked browser restored")
			}
		}
	}
}
