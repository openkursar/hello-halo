package binding

import (
	"maps"
	"slices"
	"time"
)

const BrowserLifetime = 30 * 24 * time.Hour

type BrowserGrant struct {
	Hash    string    `json:"hash"`
	Expires time.Time `json:"expires"`
}

// A distinct public ID per enrollment, including records predating browser
// sessions. DeviceHash already rotates with every successful pairing.
func (s *Store) BindingID(user, deviceID string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.bindingID(user, deviceID)
}
func (s *Store) bindingID(user, deviceID string) string {
	e := s.byUser[user]
	if e == nil || e.Devices[deviceID] == nil {
		return ""
	}
	return hashToken("browser-v1:" + e.Devices[deviceID].DeviceHash)
}

// RevokeBrowsers invalidates the grants, not the desktop enrollment. Never
// re-enable invalidated sessions in memory on a disk error.
func (s *Store) RevokeBrowsers(deviceID, token string) error {
	s.writer.Lock()
	defer s.writer.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.checkToken(deviceID, token) {
		return ErrNotFound
	}
	d := s.byUser[s.byDeviceID[deviceID]].Devices[deviceID]
	if len(d.Sessions) == 0 {
		return nil
	}
	d.Sessions = nil
	return s.persistRevocation()
}

// A stale reconnect after an offline password change identifies only one
// invalid grant. Never discard a newer login in another tab.
func (s *Store) RevokeSession(user, deviceID, id, session string) error {
	s.writer.Lock()
	defer s.writer.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	if id == "" || s.bindingID(user, deviceID) != id {
		return nil
	}
	d := s.byUser[user].Devices[deviceID]
	hash := hashToken(session)
	i := slices.IndexFunc(d.Sessions, func(g BrowserGrant) bool { return g.Hash == hash })
	if i < 0 {
		return nil
	}
	d.Sessions = slices.Delete(d.Sessions, i, i+1)
	return s.persistRevocation()
}

// The caller holds writer and mu. Keep writer through the atomic save so the
// durable records stay immutable, but let readers see the revocation immediately.
func (s *Store) persistRevocation() error {
	users := s.byUser
	s.mu.Unlock()
	defer s.mu.Lock()
	return s.saveUsers(users)
}

// Compare the original enrollment again AFTER the desktop login round trip.
func (s *Store) Grant(user, deviceID, id, session string) error {
	s.writer.Lock()
	defer s.writer.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	if id == "" || id != s.bindingID(user, deviceID) || session == "" {
		return ErrNotFound
	}
	d := s.byUser[user].Devices[deviceID]
	previous := d.Sessions
	const maxSessions = 64
	grant := BrowserGrant{Hash: hashToken(session), Expires: time.Now().Add(BrowserLifetime)}
	// Copy only the modified branch. writer pins all other durable records;
	// readers see the previous grant list until the atomic rename succeeds.
	users := maps.Clone(s.byUser)
	entry := *users[user]
	entry.Devices = maps.Clone(entry.Devices)
	next := *d
	next.Sessions = append([]BrowserGrant{grant}, previous[:min(len(previous), maxSessions-1)]...)
	entry.Devices[deviceID] = &next
	users[user] = &entry
	s.mu.Unlock()
	err := s.saveUsers(users)
	s.mu.Lock()
	if err != nil {
		return err
	}
	d.Sessions = next.Sessions
	return nil
}
func (s *Store) Authorized(user, deviceID, id, session string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if id == "" || id != s.bindingID(user, deviceID) || session == "" {
		return false
	}
	hash := hashToken(session)
	return slices.ContainsFunc(s.byUser[user].Devices[deviceID].Sessions, func(g BrowserGrant) bool { return g.Hash == hash && time.Now().Before(g.Expires) })
}
