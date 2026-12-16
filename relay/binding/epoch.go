package binding

// Enrollment authenticates a device without exposing its token to the tunnel.
func (s *Store) Enrollment(device, token string) (user, id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.checkToken(device, token) {
		return "", ""
	}
	user = s.byDeviceID[device]
	return user, s.bindingID(user, device)
}

// Activate synchronizes revocation before the new connection becomes visible.
func (s *Store) Activate(user, device, id, epoch string) error {
	s.writer.Lock()
	defer s.writer.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	if id == "" || s.bindingID(user, device) != id || epoch == "" {
		return ErrNotFound
	}
	d := s.byUser[user].Devices[device]
	if d.GrantEpoch == epoch {
		return nil
	}
	previous := d.GrantEpoch
	d.GrantEpoch = epoch
	d.Sessions = nil
	if err := s.persistRevocation(); err != nil {
		d.GrantEpoch = previous
		return err
	}
	return nil
}
