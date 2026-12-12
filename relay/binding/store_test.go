package binding

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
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

	code, _, err := s.IssuePairing("00000000-0000-4000-8000-000000000003", Metadata{Hostname: "PC", ProductName: "Halo"})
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
	code, _, _ := s.IssuePairing("00000000-0000-4000-8000-000000000003", Metadata{Hostname: "PC", ProductName: "Halo"})

	if _, _, err := s.Pair("sample-user-a", code); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.Pair("sample-user-b", code); !errors.Is(err, ErrNotFound) {
		t.Fatalf("reused code must be ErrNotFound, got %v", err)
	}
}

func TestPairSecondDeviceAppends(t *testing.T) {
	s := newTestStore(t)
	code1, _, _ := s.IssuePairing("00000000-0000-4000-8000-000000000003", Metadata{Hostname: "PC", ProductName: "Halo"})
	deviceId1, token1, _ := s.Pair("sample-user-a", code1)

	// Same user pairs a second desktop: it is enrolled alongside the first.
	code2, _, _ := s.IssuePairing("00000000-0000-4000-8000-000000000004", Metadata{Hostname: "PC", ProductName: "Halo"})
	deviceId2, token2, err := s.Pair("sample-user-a", code2)
	if err != nil {
		t.Fatal(err)
	}
	if deviceId1 == deviceId2 {
		t.Fatal("expected new deviceId")
	}
	// Default stays the earliest-paired device; both devices route.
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
	code, _, _ := s.IssuePairing("00000000-0000-4000-8000-000000000003", Metadata{Hostname: "PC", ProductName: "Halo"})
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
	code, _, _ := s1.IssuePairing("00000000-0000-4000-8000-000000000003", Metadata{Hostname: "PC", ProductName: "Halo"})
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

	// The on-disk file must not contain the plaintext token.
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
	c1, _, _ := s.IssuePairing("00000000-0000-4000-8000-000000000003", Metadata{Hostname: "PC", ProductName: "Halo"})
	if _, _, err := s.Pair("u1", c1); err != nil {
		t.Fatal(err)
	}
	// Codes can still be issued (the desktop displays one before we know
	// who will redeem it); the cap bites at Pair time, for a NEW user.
	c2, _, _ := s.IssuePairing("00000000-0000-4000-8000-000000000004", Metadata{Hostname: "PC", ProductName: "Halo"})
	if _, _, err := s.Pair("u2", c2); err == nil {
		t.Fatal("expected limit error on second enrollment")
	}
	// An already-enrolled user adding another device is never capped.
	c3, _, _ := s.IssuePairing("00000000-0000-4000-8000-000000000005", Metadata{Hostname: "PC", ProductName: "Halo"})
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
	code1, _, _ := s.IssuePairing("00000000-0000-4000-8000-000000000003", Metadata{Hostname: "PC", ProductName: "Halo"})
	deviceId1, _, _ := s.Pair("sample-user-a", code1)
	code2, _, _ := s.IssuePairing("00000000-0000-4000-8000-000000000004", Metadata{Hostname: "PC", ProductName: "Halo"})
	deviceId2, _, _ := s.Pair("sample-user-a", code2)

	// Remove the default device: default falls to the remaining one.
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

	// Removing the last device empties the user; token stops validating.
	if err := s.Unbind("sample-user-a", deviceId2); err != nil {
		t.Fatal(err)
	}
	if _, ok := s.LookupDeviceID("sample-user-a"); ok {
		t.Fatal("user must be gone after last unbind")
	}

	// Unknown user/deviceId unbinds fail.
	if err := s.Unbind("nobody", "00000000-0000-4000-8000-000000000003"); err == nil {
		t.Fatal("expected error for unknown user")
	}
}

func TestUnbindPersists(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "bindings.json")
	s := newTestStoreAt(t, path)
	code, _, _ := s.IssuePairing("00000000-0000-4000-8000-000000000003", Metadata{Hostname: "PC", ProductName: "Halo"})
	s.Pair("sample-user-a", code)
	if err := s.Unbind("sample-user-a", "00000000-0000-4000-8000-000000000003"); err != nil {
		t.Fatal(err)
	}
	s2 := newTestStoreAt(t, path)
	if _, ok := s2.LookupDeviceID("sample-user-a"); ok {
		t.Fatal("unbind must persist across store reload")
	}
}
