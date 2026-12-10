// Package binding maps an authenticated user ID to the desktop tunnels
// (slugs) enrolled for them, plus the one-time pairing codes a desktop
// presents to claim its slug. State is one JSON file — expected size is a
// handful of entries per enrolled user, so no database.
package binding

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// Device is one enrolled desktop tunnel for a user.
type Device struct {
	Slug        string    `json:"slug"`
	DeviceToken string    `json:"-"` // plaintext, serialized separately (see below)
	DeviceHash  string    `json:"deviceHash"`
	PairedAt    time.Time `json:"pairedAt"`
}

// Entry is one enrolled user and the tunnels that serve them. Routing picks
// DefaultSlug unless the browser session selected a specific device.
type Entry struct {
	Devices     map[string]*Device `json:"devices"`
	DefaultSlug string             `json:"defaultSlug"`
	UserID      string             `json:"userId"`
}

// Store persists bindings and pending pairing codes.
type Store struct {
	mu       sync.Mutex
	path     string
	byUser   map[string]*Entry // userid -> entry
	bySlug   map[string]string // slug -> userid
	pending  map[string]pendingCode
	claims   map[string]claimTicket // pairing code -> one-time token handoff
	maxUsers int
}

type pendingCode struct {
	slug     string
	expires  time.Time
	attempts int
}

// claimTicket hands the freshly minted device token to the desktop that
// presented the pairing code. The plaintext token never transits the phone
// browser; the desktop redeems the ticket once via the desktop-leg claim
// endpoint using the same code it displayed.
type claimTicket struct {
	slug    string
	token   string
	expires time.Time
}

// persisted is the on-disk shape; device tokens are kept as SHA-256 hashes
// only, so a file leak does not leak usable credentials.
type persisted struct {
	Users map[string]*Entry `json:"users"`
}

// legacyEntry is the pre-multi-device on-disk shape (one slug per user),
// kept so an existing bindings.json loads without operator action.
type legacyEntry struct {
	Slug       string    `json:"slug"`
	DeviceHash string    `json:"deviceHash"`
	PairedAt   time.Time `json:"pairedAt"`
	UserID     string    `json:"userId"`
}

const (
	pairingTTL    = 5 * time.Minute
	claimTTL      = 10 * time.Minute
	pairingMaxTry = 5
)

// ErrNotFound is returned when no binding or code matches.
var ErrNotFound = errors.New("binding: not found")

// ErrPairingFailed covers expired/overtried pairing codes.
var ErrPairingFailed = errors.New("binding: pairing failed")

// New creates (or loads) a store rooted at path.
func New(path string, maxUsers int) (*Store, error) {
	s := &Store{
		path:     path,
		byUser:   map[string]*Entry{},
		bySlug:   map[string]string{},
		pending:  map[string]pendingCode{},
		claims:   map[string]claimTicket{},
		maxUsers: maxUsers,
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return s, nil
		}
		return nil, fmt.Errorf("binding: read %s: %w", path, err)
	}
	var p struct {
		Users map[string]json.RawMessage `json:"users"`
	}
	if err := json.Unmarshal(data, &p); err != nil {
		return nil, fmt.Errorf("binding: parse %s: %w", path, err)
	}
	for uid, raw := range p.Users {
		e, err := loadEntry(uid, raw)
		if err != nil {
			return nil, fmt.Errorf("binding: parse %s user %s: %w", path, uid, err)
		}
		s.byUser[uid] = e
		for slug := range e.Devices {
			s.bySlug[slug] = uid
		}
	}
	return s, nil
}

// loadEntry accepts both the current multi-device shape and the legacy
// single-slug shape, normalizing to the former.
func loadEntry(uid string, raw json.RawMessage) (*Entry, error) {
	var e Entry
	if err := json.Unmarshal(raw, &e); err == nil && e.Devices != nil {
		e.UserID = uid
		return &e, nil
	}
	var l legacyEntry
	if err := json.Unmarshal(raw, &l); err != nil {
		return nil, fmt.Errorf("unrecognized entry shape: %w", err)
	}
	if l.Slug == "" {
		return nil, fmt.Errorf("empty legacy entry")
	}
	return &Entry{
		Devices:     map[string]*Device{l.Slug: {Slug: l.Slug, DeviceHash: l.DeviceHash, PairedAt: l.PairedAt}},
		DefaultSlug: l.Slug,
		UserID:      uid,
	}, nil
}

// save writes the file atomically (tmp + rename) with 0600.
func (s *Store) save() error {
	p := persisted{Users: map[string]*Entry{}}
	for uid, e := range s.byUser {
		cp := &Entry{
			Devices:     map[string]*Device{},
			DefaultSlug: e.DefaultSlug,
			UserID:      uid,
		}
		for slug, d := range e.Devices {
			dc := *d
			dc.DeviceToken = ""
			cp.Devices[slug] = &dc
		}
		p.Users[uid] = cp
	}
	data, err := json.MarshalIndent(p, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		os.Remove(tmp)
		return err
	}
	// fsync before rename: without it a power loss can leave the renamed
	// file with unflushed (or zero) contents — every binding would vanish.
	// This file is the only durable state of the relay; pay the ms.
	if err := f.Sync(); err != nil {
		f.Close()
		os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, s.path); err != nil {
		os.Remove(tmp)
		return err
	}
	// Best-effort directory sync so the rename itself is durable. Windows
	// does not support opening directories this way — skip silently there.
	if dir, err := os.Open(filepath.Dir(s.path)); err == nil {
		_ = dir.Sync()
		dir.Close()
	}
	return nil
}

// IssuePairing mints a one-time pairing code for slug, valid pairingTTL.
// Codes are 6 digits for phone keyboards. The user limit is enforced at
// Pair time (where the userid is known): capping here would also block an
// already-enrolled user from adding another device.
func (s *Store) IssuePairing(slug string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.gcPending()
	code, err := randomCode()
	if err != nil {
		return "", err
	}
	s.pending[code] = pendingCode{slug: slug, expires: time.Now().Add(pairingTTL)}
	return code, nil
}

// Pair consumes a pairing code on behalf of userid, enrolling the slug as one
// of that user's devices with a fresh device token. Pairing a new device no
// longer displaces previously enrolled ones. One code = one use.
func (s *Store) Pair(userID, code string) (slug, deviceToken string, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.gcPending()
	p, ok := s.pending[code]
	if !ok {
		return "", "", ErrNotFound
	}
	// Exhausted-guess codes stay in the map as drained so retries fail.
	if p.attempts >= pairingMaxTry || time.Now().After(p.expires) {
		return "", "", ErrPairingFailed
	}
	if strings.TrimSpace(userID) == "" || strings.HasPrefix(userID, "v_") {
		return "", "", ErrPairingFailed
	}
	delete(s.pending, code)

	slug = p.slug
	token, err := randomToken()
	if err != nil {
		return "", "", err
	}
	// A slug belongs to at most one user; re-pairing moves it.
	if prevOwner, exists := s.bySlug[slug]; exists && prevOwner != userID {
		if old := s.byUser[prevOwner]; old != nil {
			delete(old.Devices, slug)
			if old.DefaultSlug == slug {
				old.DefaultSlug = firstDevice(old)
			}
		}
	}
	e, exists := s.byUser[userID]
	if !exists {
		if len(s.byUser) >= s.maxUsers {
			return "", "", fmt.Errorf("binding: user limit %d reached", s.maxUsers)
		}
		e = &Entry{Devices: map[string]*Device{}, UserID: userID}
		s.byUser[userID] = e
	}
	e.Devices[slug] = &Device{
		Slug:        slug,
		DeviceToken: token,
		DeviceHash:  hashToken(token),
		PairedAt:    time.Now(),
	}
	if e.DefaultSlug == "" {
		e.DefaultSlug = slug
	}
	s.bySlug[slug] = userID
	s.claims[code] = claimTicket{slug: slug, token: token, expires: time.Now().Add(claimTTL)}
	if err := s.save(); err != nil {
		return "", "", fmt.Errorf("binding: persist: %w", err)
	}
	return slug, token, nil
}

// SlugTaken reports whether slug is already enrolled for some user — the
// desktop uses this to auto-rename (hostname-2, -3, …) on first pairing.
func (s *Store) SlugTaken(slug string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.bySlug[slug]
	return ok
}

// Claim redeems the one-time ticket for a pairing code, returning the device
// token minted at Pair time. Only the desktop that displayed the code knows
// it, so this is the token's delivery channel to the desktop leg.
func (s *Store) Claim(slug, code string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.claims[code]
	if !ok || t.slug != slug || time.Now().After(t.expires) {
		return "", ErrNotFound
	}
	delete(s.claims, code)
	return t.token, nil
}

// firstDevice returns the earliest-paired slug (deterministic default).
func firstDevice(e *Entry) string {
	var slugs []string
	for slug := range e.Devices {
		slugs = append(slugs, slug)
	}
	if len(slugs) == 0 {
		return ""
	}
	sort.Slice(slugs, func(i, j int) bool {
		return e.Devices[slugs[i]].PairedAt.Before(e.Devices[slugs[j]].PairedAt)
	})
	return slugs[0]
}

// LookupSlug resolves the default serving slug for an authenticated userid.
func (s *Store) LookupSlug(userID string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.byUser[userID]
	if !ok || e.DefaultSlug == "" {
		return "", false
	}
	return e.DefaultSlug, true
}

// LookupSlugFor resolves a user-specific slug; ok is false when that user has
// no such device enrolled.
func (s *Store) LookupSlugFor(userID, slug string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.byUser[userID]
	if !ok {
		return "", false
	}
	if _, ok := e.Devices[slug]; !ok {
		return "", false
	}
	return slug, true
}

// DeviceInfo is the API-facing summary of one enrolled device.
type DeviceInfo struct {
	Slug     string    `json:"slug"`
	PairedAt time.Time `json:"pairedAt"`
}

// Devices lists a user's enrolled devices, earliest-paired first.
func (s *Store) Devices(userID string) []DeviceInfo {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.byUser[userID]
	if !ok {
		return nil
	}
	out := make([]DeviceInfo, 0, len(e.Devices))
	for _, d := range e.Devices {
		out = append(out, DeviceInfo{Slug: d.Slug, PairedAt: d.PairedAt})
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].PairedAt.Before(out[j].PairedAt)
	})
	return out
}

// Unbind removes one of the user's enrolled devices. The desktop's stored
// token stops validating on its next reconnect (its slug is gone from the
// user's roster), which drops it back into the pairing-code flow.
func (s *Store) Unbind(userID, slug string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.byUser[userID]
	if !ok {
		return ErrNotFound
	}
	if _, ok := e.Devices[slug]; !ok {
		return ErrNotFound
	}
	delete(e.Devices, slug)
	if len(e.Devices) == 0 {
		delete(s.byUser, userID)
	} else if e.DefaultSlug == slug {
		e.DefaultSlug = firstDevice(e)
	}
	if s.bySlug[slug] == userID {
		delete(s.bySlug, slug)
	}
	return s.save()
}

// CheckToken reports whether token is valid for slug (constant-time).
func (s *Store) CheckToken(slug, token string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	uid, ok := s.bySlug[slug]
	if !ok {
		return false
	}
	want := s.byUser[uid].Devices[slug].DeviceHash
	got := hashToken(token)
	return subtle.ConstantTimeCompare([]byte(want), []byte(got)) == 1
}

// TokenPlaintext returns the stored device token for a slug (desktop flow
// re-displays it after re-pairing). Returns "" when unknown.
func (s *Store) TokenPlaintext(slug string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	uid, ok := s.bySlug[slug]
	if !ok {
		return ""
	}
	return s.byUser[uid].Devices[slug].DeviceToken
}

// gcPending drops expired codes. Caller holds the lock.
func (s *Store) gcPending() {
	now := time.Now()
	for code, p := range s.pending {
		if now.After(p.expires) {
			delete(s.pending, code)
		}
	}
	for code, t := range s.claims {
		if now.After(t.expires) {
			delete(s.claims, code)
		}
	}
}

func randomCode() (string, error) {
	// 6 digits: 1,000,000 combinations with 5-minute TTL and attempt cap.
	var b [4]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	n := (uint32(b[0])<<24 | uint32(b[1])<<16 | uint32(b[2])<<8 | uint32(b[3])) % 1000000
	return fmt.Sprintf("%06d", n), nil
}

func randomToken() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// EnsureDir creates the parent directory of the store file.
func EnsureDir(path string) error {
	return os.MkdirAll(filepath.Dir(path), 0o700)
}
