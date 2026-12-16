// Package binding maps an authenticated user ID to the desktop tunnels
// (deviceIds) enrolled for them, plus the one-time pairing codes a desktop
// presents to claim its deviceId. State is one JSON file — expected size is a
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
	DeviceID string `json:"deviceId"`
	Metadata
	DeviceHash string         `json:"deviceHash"`
	GrantEpoch string         `json:"grantEpoch"`
	Sessions   []BrowserGrant `json:"browserGrants,omitempty"`
	PairedAt   time.Time      `json:"pairedAt"`
}

// Entry is one enrolled user and the tunnels that serve them. Routing picks
// DefaultDeviceID unless the browser session selected a specific device.
type Entry struct {
	Devices         map[string]*Device `json:"devices"`
	DefaultDeviceID string             `json:"defaultDeviceID"`
	UserID          string             `json:"userId"`
}

// Store persists bindings and pending pairing codes.
type Store struct {
	// Serialize durable updates before taking mu. Login snapshots can then
	// flush without blocking unrelated session checks or directory reads.
	writer     sync.Mutex
	mu         sync.Mutex
	path       string
	byUser     map[string]*Entry // userid -> entry
	byDeviceID map[string]string // deviceId -> userid
	pending    map[string]pendingCode
	claims     map[string]claimTicket
	maxUsers   int
}

type pendingCode struct {
	Metadata
	keyHash  string
	deviceId string
	expires  time.Time
	attempts int
}

// Short-lived handoff indexed by the hash of the private desktop key.
type claimTicket struct {
	deviceId string
	token    string
	expires  time.Time
}

// persisted is the on-disk shape; device tokens are kept as SHA-256 hashes
// only, so a file leak does not leak usable credentials.
type persisted struct {
	Version int               `json:"version"`
	Users   map[string]*Entry `json:"users"`
}

const (
	stateVersion  = 1
	pairingTTL    = 5 * time.Minute
	claimTTL      = 10 * time.Minute
	pairingMaxTry = 5
)

// ErrNotFound is returned when no binding or code matches.
var ErrNotFound = errors.New("binding: not found")
var ErrCapacity = errors.New("binding: user limit reached")

// ErrPairingFailed covers expired/overtried pairing codes.
var ErrPairingFailed = errors.New("binding: pairing failed")

// New creates (or loads) a store rooted at path.
func New(path string, maxUsers int) (*Store, error) {
	s := &Store{
		path:       path,
		byUser:     map[string]*Entry{},
		byDeviceID: map[string]string{},
		pending:    map[string]pendingCode{},
		claims:     map[string]claimTicket{},
		maxUsers:   maxUsers,
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return s, nil
		}
		return nil, fmt.Errorf("binding: read %s: %w", path, err)
	}
	var p persisted
	if err := json.Unmarshal(data, &p); err != nil {
		return nil, fmt.Errorf("binding: parse: %w", err)
	}
	if p.Version != stateVersion || p.Users == nil {
		return nil, fmt.Errorf("binding: expected v%d state; check the configured file", stateVersion)
	}
	for uid, e := range p.Users {
		if uid == "" || e == nil || e.UserID != uid || e.Devices[e.DefaultDeviceID] == nil {
			return nil, ErrInvalid
		}
		for id, d := range e.Devices {
			if d == nil || d.DeviceID != id || !ValidIdentity(id, d.Metadata) || len(d.DeviceHash) != 64 || len(d.GrantEpoch) != 64 || s.byDeviceID[id] != "" {
				return nil, ErrInvalid
			}
			s.byDeviceID[id] = uid
		}
		s.byUser[uid] = e
	}
	return s, nil
}

// save writes the file atomically (tmp + rename) with 0600.
func (s *Store) save() error {
	return s.saveUsers(s.byUser)
}

func (s *Store) saveUsers(users map[string]*Entry) error {
	data, err := json.Marshal(persisted{Version: stateVersion, Users: users})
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

func (s *Store) IssuePairing(deviceId string, meta Metadata) (string, string, error) {
	if !ValidIdentity(deviceId, meta) {
		return "", "", ErrInvalid
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.gcPending()
	if _, ok := s.byDeviceID[deviceId]; ok {
		return "", "", ErrBound
	}
	for _, p := range s.pending {
		if p.deviceId == deviceId {
			return "", "", ErrPending
		}
	}
	key, err := randomToken()
	if err != nil {
		return "", "", err
	}
	for i := 0; i < 32; i++ {
		code, err := randomCode()
		if err != nil {
			return "", "", err
		}
		if _, ok := s.pending[code]; ok {
			continue
		}
		s.pending[code] = pendingCode{deviceId: deviceId, Metadata: meta, keyHash: hashToken(key), expires: time.Now().Add(pairingTTL)}
		return code, key, nil
	}
	return "", "", errors.New("no available pairing code")
}

// Pair consumes a pairing code on behalf of userid, enrolling the deviceId as one
// of that user's devices with a fresh device token. Pairing a new device no
// longer displaces previously enrolled ones. One code = one use.
func (s *Store) Pair(userID, code string) (deviceId, deviceToken string, err error) {
	s.writer.Lock()
	defer s.writer.Unlock()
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

	deviceId = p.deviceId
	token, err := randomToken()
	if err != nil {
		return "", "", err
	}
	if _, exists := s.byDeviceID[deviceId]; exists {
		return "", "", ErrBound
	}
	e, exists := s.byUser[userID]
	if !exists {
		if len(s.byUser) >= s.maxUsers {
			return "", "", ErrCapacity
		}
		e = &Entry{Devices: map[string]*Device{}, UserID: userID}
		s.byUser[userID] = e
	}
	e.Devices[deviceId] = &Device{
		DeviceID:   deviceId,
		Metadata:   p.Metadata,
		DeviceHash: hashToken(token),
		GrantEpoch: hashToken("initial:" + token),
		PairedAt:   time.Now(),
	}
	if e.DefaultDeviceID == "" {
		e.DefaultDeviceID = deviceId
	}
	s.byDeviceID[deviceId] = userID
	if err := s.save(); err != nil {
		delete(e.Devices, deviceId)
		delete(s.byDeviceID, deviceId)
		if !exists {
			delete(s.byUser, userID)
		}
		return "", "", fmt.Errorf("binding: persist: %w", err)
	}
	delete(s.pending, code)
	s.claims[p.keyHash] = claimTicket{deviceId: deviceId, token: token, expires: time.Now().Add(claimTTL)}
	return deviceId, token, nil
}

// Claim requires the desktop-only secret, never the displayed pairing code.
func (s *Store) Claim(deviceId, key string) (string, error) {
	code := hashToken(key)
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.claims[code]
	if !ok || t.deviceId != deviceId || time.Now().After(t.expires) {
		return "", ErrNotFound
	}
	delete(s.claims, code)
	return t.token, nil
}

// firstDevice returns the earliest-paired deviceId (deterministic default).
func firstDevice(e *Entry) string {
	var deviceIds []string
	for deviceId := range e.Devices {
		deviceIds = append(deviceIds, deviceId)
	}
	if len(deviceIds) == 0 {
		return ""
	}
	sort.Slice(deviceIds, func(i, j int) bool {
		return e.Devices[deviceIds[i]].PairedAt.Before(e.Devices[deviceIds[j]].PairedAt)
	})
	return deviceIds[0]
}

// LookupDeviceID resolves the default serving deviceId for an authenticated userid.
func (s *Store) LookupDeviceID(userID string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.byUser[userID]
	if !ok || e.DefaultDeviceID == "" {
		return "", false
	}
	return e.DefaultDeviceID, true
}

// LookupDeviceIDFor resolves a user-specific deviceId; ok is false when that user has
// no such device enrolled.
func (s *Store) LookupDeviceIDFor(userID, deviceId string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.byUser[userID]
	if !ok {
		return "", false
	}
	if _, ok := e.Devices[deviceId]; !ok {
		return "", false
	}
	return deviceId, true
}

// DeviceInfo is the API-facing summary of one enrolled device.
type DeviceInfo struct {
	Metadata
	BindingID string
	Suffix    string
	DeviceID  string    `json:"deviceId"`
	PairedAt  time.Time `json:"pairedAt"`
}

// Devices lists a user's enrolled devices, earliest-paired first.
func (s *Store) Devices(userID string) []DeviceInfo {
	s.mu.Lock()
	e, ok := s.byUser[userID]
	if !ok {
		s.mu.Unlock()
		return nil
	}
	out := make([]DeviceInfo, 0, len(e.Devices))
	for _, d := range e.Devices {
		out = append(out, DeviceInfo{DeviceID: d.DeviceID, PairedAt: d.PairedAt, Metadata: d.Metadata, BindingID: s.bindingID(userID, d.DeviceID)})
	}
	s.mu.Unlock()
	sort.Slice(out, func(i, j int) bool {
		return out[i].PairedAt.Before(out[j].PairedAt)
	})
	distinguish(out)
	return out
}

// Unbind removes one of the user's enrolled devices. The desktop's stored
// token stops validating on its next reconnect (its deviceId is gone from the
// user's roster), which drops it back into the pairing-code flow.
func (s *Store) Unbind(userID, deviceId string) error {
	s.writer.Lock()
	defer s.writer.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.byUser[userID]
	if !ok {
		return ErrNotFound
	}
	d := e.Devices[deviceId]
	if d == nil {
		return ErrNotFound
	}
	previous := e.DefaultDeviceID
	delete(e.Devices, deviceId)
	if len(e.Devices) == 0 {
		delete(s.byUser, userID)
	} else if previous == deviceId {
		e.DefaultDeviceID = firstDevice(e)
	}
	if err := s.save(); err != nil {
		s.byUser[userID] = e
		e.Devices[deviceId] = d
		e.DefaultDeviceID = previous
		return err
	}
	delete(s.byDeviceID, deviceId)
	for k, t := range s.claims {
		if t.deviceId == deviceId {
			delete(s.claims, k)
		}
	}
	return nil
}

// CheckToken reports whether token is valid for deviceId (constant-time).
func (s *Store) CheckToken(deviceId, token string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.checkToken(deviceId, token)
}
func (s *Store) checkToken(deviceId, token string) bool {
	uid, ok := s.byDeviceID[deviceId]
	if !ok {
		return false
	}
	want := s.byUser[uid].Devices[deviceId].DeviceHash
	got := hashToken(token)
	return subtle.ConstantTimeCompare([]byte(want), []byte(got)) == 1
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
