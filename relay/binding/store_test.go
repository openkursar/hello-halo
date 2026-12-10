package binding

import (
	"errors"
	"path/filepath"
	"strings"
	"testing"
)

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

	code, err := s.IssuePairing("slug-a")
	if err != nil {
		t.Fatal(err)
	}
	if len(code) != 6 || strings.ContainsAny(code, "abcdefg") {
		t.Fatalf("code not 6 digits: %q", code)
	}

	slug, token, err := s.Pair("zhangsan", code)
	if err != nil {
		t.Fatal(err)
	}
	if slug != "slug-a" || token == "" {
		t.Fatalf("pair returned slug=%q", slug)
	}

	got, ok := s.LookupSlug("zhangsan")
	if !ok || got != "slug-a" {
		t.Fatalf("lookup: ok=%v slug=%q", ok, got)
	}
	if !s.CheckToken("slug-a", token) {
		t.Fatal("token should validate")
	}
	if s.CheckToken("slug-a", token+"x") {
		t.Fatal("tampered token must not validate")
	}
	if s.CheckToken("slug-unknown", token) {
		t.Fatal("unknown slug must not validate")
	}
}

func TestPairCodeOneTimeUse(t *testing.T) {
	s := newTestStore(t)
	code, _ := s.IssuePairing("slug-a")

	if _, _, err := s.Pair("zhangsan", code); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.Pair("lisi", code); !errors.Is(err, ErrNotFound) {
		t.Fatalf("reused code must be ErrNotFound, got %v", err)
	}
}

func TestPairSecondDeviceAppends(t *testing.T) {
	s := newTestStore(t)
	code1, _ := s.IssuePairing("slug-a")
	slug1, token1, _ := s.Pair("zhangsan", code1)

	// Same user pairs a second desktop: it is enrolled alongside the first.
	code2, _ := s.IssuePairing("slug-b")
	slug2, token2, err := s.Pair("zhangsan", code2)
	if err != nil {
		t.Fatal(err)
	}
	if slug1 == slug2 {
		t.Fatal("expected new slug")
	}
	// Default stays the earliest-paired device; both devices route.
	if def, _ := s.LookupSlug("zhangsan"); def != slug1 {
		t.Fatalf("default should stay earliest device, got %s", def)
	}
	if got, ok := s.LookupSlugFor("zhangsan", slug2); !ok || got != slug2 {
		t.Fatal("second device must be addressable")
	}
	if !s.CheckToken(slug1, token1) {
		t.Fatal("first device token must keep validating")
	}
	if !s.CheckToken(slug2, token2) {
		t.Fatal("second device token must validate")
	}
	if s.TokenPlaintext(slug2) != token2 {
		t.Fatal("TokenPlaintext must round-trip")
	}
	if len(s.Devices("zhangsan")) != 2 {
		t.Fatal("user must have two devices")
	}
}

func TestGuestUserIDRejected(t *testing.T) {
	s := newTestStore(t)
	code, _ := s.IssuePairing("slug-a")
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
	code, _ := s1.IssuePairing("slug-a")
	slug, token, _ := s1.Pair("zhangsan", code)

	s2, err := New(path, 100)
	if err != nil {
		t.Fatal(err)
	}
	if got, ok := s2.LookupSlug("zhangsan"); !ok || got != slug {
		t.Fatalf("after reload: ok=%v slug=%q", ok, got)
	}
	if !s2.CheckToken(slug, token) {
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
	c1, _ := s.IssuePairing("slug-a")
	if _, _, err := s.Pair("u1", c1); err != nil {
		t.Fatal(err)
	}
	// Codes can still be issued (the desktop displays one before we know
	// who will redeem it); the cap bites at Pair time, for a NEW user.
	c2, _ := s.IssuePairing("slug-b")
	if _, _, err := s.Pair("u2", c2); err == nil {
		t.Fatal("expected limit error on second enrollment")
	}
	// An already-enrolled user adding another device is never capped.
	c3, _ := s.IssuePairing("slug-c")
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
	code1, _ := s.IssuePairing("slug-a")
	slug1, _, _ := s.Pair("zhangsan", code1)
	code2, _ := s.IssuePairing("slug-b")
	slug2, _, _ := s.Pair("zhangsan", code2)

	// Remove the default device: default falls to the remaining one.
	if err := s.Unbind("zhangsan", slug1); err != nil {
		t.Fatal(err)
	}
	if def, _ := s.LookupSlug("zhangsan"); def != slug2 {
		t.Fatalf("default must fall to remaining device, got %q", def)
	}
	if _, ok := s.LookupSlugFor("zhangsan", slug1); ok {
		t.Fatal("unbound device must not be addressable")
	}
	if len(s.Devices("zhangsan")) != 1 {
		t.Fatal("user must have one device left")
	}

	// Removing the last device empties the user; token stops validating.
	if err := s.Unbind("zhangsan", slug2); err != nil {
		t.Fatal(err)
	}
	if _, ok := s.LookupSlug("zhangsan"); ok {
		t.Fatal("user must be gone after last unbind")
	}

	// Unknown user/slug unbinds fail.
	if err := s.Unbind("nobody", "slug-a"); err == nil {
		t.Fatal("expected error for unknown user")
	}
}

func TestUnbindPersists(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "bindings.json")
	s := newTestStoreAt(t, path)
	code, _ := s.IssuePairing("slug-a")
	s.Pair("zhangsan", code)
	if err := s.Unbind("zhangsan", "slug-a"); err != nil {
		t.Fatal(err)
	}
	s2 := newTestStoreAt(t, path)
	if _, ok := s2.LookupSlug("zhangsan"); ok {
		t.Fatal("unbind must persist across store reload")
	}
}
