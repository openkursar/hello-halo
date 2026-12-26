package binding

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestStateVersion(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bindings.json")
	for _, raw := range []string{`{"users":{}}`, `{"version":2,"users":{}}`, `{"version":1,"users":{}}`} {
		if err := os.WriteFile(path, []byte(raw), 0600); err != nil {
			t.Fatal(err)
		}
		_, err := New(path, 16)
		if (err == nil) != strings.Contains(raw, `"version":1`) {
			t.Fatalf("unexpected load result for %s: %v", raw, err)
		}
	}
}

func newTestStore(t *testing.T) *Store {
	t.Helper()
	path := filepath.Join(t.TempDir(), "bindings.json")
	s, err := New(path, 100)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func newTestStoreAt(t *testing.T, path string) *Store {
	t.Helper()
	s, err := New(path, 100)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestPairAndLookup(t *testing.T) {
	s := newTestStore(t)

	code, _, _, err := s.IssuePairing("00000000-0000-4000-8000-000000000003", Metadata{Hostname: "PC", ProductName: "Halo"})
	if err != nil {
		t.Fatal(err)
	}
	if len(code) != 6 || strings.ContainsAny(code, "abcdefg") {
		t.Fatalf("code not 6 digits: %q", code)
	}

	deviceId, token, err := s.Pair("sample-user-a", code)
	if err != nil {
		t.Fatal(err)
	}
	if deviceId != "00000000-0000-4000-8000-000000000003" || token == "" {
		t.Fatalf("pair returned deviceId=%q", deviceId)
	}

	got, ok := s.LookupDeviceID("sample-user-a")
	if !ok || got != "00000000-0000-4000-8000-000000000003" {
		t.Fatalf("lookup: ok=%v deviceId=%q", ok, got)
	}
	if !s.CheckToken("00000000-0000-4000-8000-000000000003", token) {
		t.Fatal("token should validate")
	}
	if s.CheckToken("00000000-0000-4000-8000-000000000003", token+"x") {
		t.Fatal("tampered token must not validate")
	}
	if s.CheckToken("deviceId-unknown", token) {
		t.Fatal("unknown deviceId must not validate")
	}
}

func TestPairCodeOneTimeUse(t *testing.T) {
	s := newTestStore(t)
	code, _, _, _ := s.IssuePairing("00000000-0000-4000-8000-000000000003", Metadata{Hostname: "PC", ProductName: "Halo"})

	if _, _, err := s.Pair("sample-user-a", code); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.Pair("sample-user-b", code); !errors.Is(err, ErrNotFound) {
		t.Fatalf("reused code must be ErrNotFound, got %v", err)
	}
}

func TestPairSecondDeviceAppends(t *testing.T) {
	s := newTestStore(t)
	code1, _, _, _ := s.IssuePairing("00000000-0000-4000-8000-000000000003", Metadata{Hostname: "PC", ProductName: "Halo"})
	deviceId1, token1, _ := s.Pair("sample-user-a", code1)

	code2, _, _, _ := s.IssuePairing("00000000-0000-4000-8000-000000000004", Metadata{Hostname: "PC", ProductName: "Halo"})
	deviceId2, token2, err := s.Pair("sample-user-a", code2)
	if err != nil {
		t.Fatal(err)
	}
	if deviceId1 == deviceId2 {
		t.Fatal("expected new deviceId")
	}
	if def, _ := s.LookupDeviceID("sample-user-a"); def != deviceId1 {
		t.Fatalf("default should stay earliest device, got %s", def)
	}
	if got, ok := s.LookupDeviceIDFor("sample-user-a", deviceId2); !ok || got != deviceId2 {
		t.Fatal("second device must be addressable")
	}
	if !s.CheckToken(deviceId1, token1) {
		t.Fatal("first device token must keep validating")
	}
	if !s.CheckToken(deviceId2, token2) {
		t.Fatal("second device token must validate")
	}

	if len(s.Devices("sample-user-a")) != 2 {
		t.Fatal("user must have two devices")
	}
}

func TestGuestUserIDRejected(t *testing.T) {
	s := newTestStore(t)
	code, _, _, _ := s.IssuePairing("00000000-0000-4000-8000-000000000003", Metadata{Hostname: "PC", ProductName: "Halo"})
	if _, _, err := s.Pair("v_waixiao", code); !errors.Is(err, ErrPairingFailed) {
		t.Fatalf("v_ userid must be ErrPairingFailed, got %v", err)
	}
}

func TestPersistenceRoundTrip(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bindings.json")
	s1, err := New(path, 100)
	if err != nil {
		t.Fatal(err)
	}
	code, _, _, _ := s1.IssuePairing("00000000-0000-4000-8000-000000000003", Metadata{Hostname: "PC", ProductName: "Halo"})
	deviceId, token, _ := s1.Pair("sample-user-a", code)

	s2, err := New(path, 100)
	if err != nil {
		t.Fatal(err)
	}
	if got, ok := s2.LookupDeviceID("sample-user-a"); !ok || got != deviceId {
		t.Fatalf("after reload: ok=%v deviceId=%q", ok, got)
	}
	if !s2.CheckToken(deviceId, token) {
		t.Fatal("token hash must survive reload")
	}

	data := readFile(t, path)
	if strings.Contains(data, token) {
		t.Fatal("plaintext device token leaked to disk")
	}
}

func TestUserLimit(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bindings.json")
	s, err := New(path, 1)
	if err != nil {
		t.Fatal(err)
	}
	c1, _, _, _ := s.IssuePairing("00000000-0000-4000-8000-000000000003", Metadata{Hostname: "PC", ProductName: "Halo"})
	if _, _, err := s.Pair("u1", c1); err != nil {
		t.Fatal(err)
	}
	// The user limit applies at redemption because issuance doesn't identify the user.
	c2, _, _, _ := s.IssuePairing("00000000-0000-4000-8000-000000000004", Metadata{Hostname: "PC", ProductName: "Halo"})
	if _, _, err := s.Pair("u2", c2); err == nil {
		t.Fatal("expected limit error on second enrollment")
	}
	c3, _, _, _ := s.IssuePairing("00000000-0000-4000-8000-000000000005", Metadata{Hostname: "PC", ProductName: "Halo"})
	if _, _, err := s.Pair("u1", c3); err != nil {
		t.Fatalf("existing user adding a device: %v", err)
	}
}

func readFile(t *testing.T, path string) string {
	t.Helper()
	b, err := osReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestUnbind(t *testing.T) {
	s := newTestStore(t)
	code1, _, _, _ := s.IssuePairing("00000000-0000-4000-8000-000000000003", Metadata{Hostname: "PC", ProductName: "Halo"})
	deviceId1, _, _ := s.Pair("sample-user-a", code1)
	code2, _, _, _ := s.IssuePairing("00000000-0000-4000-8000-000000000004", Metadata{Hostname: "PC", ProductName: "Halo"})
	deviceId2, _, _ := s.Pair("sample-user-a", code2)

	if err := s.Unbind("sample-user-a", deviceId1); err != nil {
		t.Fatal(err)
	}
	if def, _ := s.LookupDeviceID("sample-user-a"); def != deviceId2 {
		t.Fatalf("default must fall to remaining device, got %q", def)
	}
	if _, ok := s.LookupDeviceIDFor("sample-user-a", deviceId1); ok {
		t.Fatal("unbound device must not be addressable")
	}
	if len(s.Devices("sample-user-a")) != 1 {
		t.Fatal("user must have one device left")
	}

	if err := s.Unbind("sample-user-a", deviceId2); err != nil {
		t.Fatal(err)
	}
	if _, ok := s.LookupDeviceID("sample-user-a"); ok {
		t.Fatal("user must be gone after last unbind")
	}

	if err := s.Unbind("nobody", "00000000-0000-4000-8000-000000000003"); err == nil {
		t.Fatal("expected error for unknown user")
	}
}

func TestUnbindPersists(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "bindings.json")
	s := newTestStoreAt(t, path)
	code, _, _, _ := s.IssuePairing("00000000-0000-4000-8000-000000000003", Metadata{Hostname: "PC", ProductName: "Halo"})
	s.Pair("sample-user-a", code)
	if err := s.Unbind("sample-user-a", "00000000-0000-4000-8000-000000000003"); err != nil {
		t.Fatal(err)
	}
	s2 := newTestStoreAt(t, path)
	if _, ok := s2.LookupDeviceID("sample-user-a"); ok {
		t.Fatal("unbind must persist across store reload")
	}
}

func TestIssuePairingIdempotent(t *testing.T) {
	s := newTestStore(t)
	const id = "00000000-0000-4000-8000-000000000003"

	code1, key1, exp1, err := s.IssuePairing(id, Metadata{Hostname: "PC", ProductName: "Halo"})
	if err != nil {
		t.Fatal(err)
	}
	// Same device re-request while pending: identical code/key/expiry.
	code2, key2, exp2, err := s.IssuePairing(id, Metadata{Hostname: "PC", ProductName: "Halo"})
	if err != nil {
		t.Fatalf("re-issue failed: %v", err)
	}
	if code1 != code2 || key1 != key2 || !exp1.Equal(exp2) {
		t.Fatalf("re-issue not idempotent: %q/%q vs %q/%q", code1, key1[:6], code2, key2[:6])
	}
	if time.Until(exp1) <= 0 || time.Until(exp1) > pairingTTL {
		t.Fatalf("expiry out of range: %v", exp1)
	}
	// A different device still gets its own code.
	other, _, _, err := s.IssuePairing("00000000-0000-4000-8000-000000000004", Metadata{Hostname: "PC", ProductName: "Halo"})
	if err != nil || other == code1 {
		t.Fatalf("distinct device must get distinct code: %q %v", other, err)
	}
	// After the pending code expires, the same device can obtain a fresh one.
	p := s.pending[code1]
	p.expires = time.Now().Add(-time.Second)
	s.pending[code1] = p
	code3, _, _, err := s.IssuePairing(id, Metadata{Hostname: "PC", ProductName: "Halo"})
	if err != nil {
		t.Fatal(err)
	}
	if code3 == code1 {
		t.Fatal("expired pending code was reused")
	}
}
