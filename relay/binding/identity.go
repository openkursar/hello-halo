package binding

import (
	"errors"
	"regexp"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"
)

var (
	ErrBound   = errors.New("bound")
	ErrPending = errors.New("pending")
	ErrInvalid = errors.New("invalid device identity")
	uuidV4     = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
)

type Metadata struct {
	Hostname    string `json:"hostname"`
	ProductName string `json:"productName"`
}

func ValidIdentity(id string, m Metadata) bool {
	valid := func(v string, n int) bool {
		return utf8.ValidString(v) && strings.TrimSpace(v) != "" && utf8.RuneCountInString(v) <= n && strings.IndexFunc(v, unicode.IsControl) < 0
	}
	return uuidV4.MatchString(id) && valid(m.Hostname, 255) && valid(m.ProductName, 80)
}

func (s *Store) Refresh(id, token string, m Metadata) error {
	if !ValidIdentity(id, m) {
		return ErrInvalid
	}
	s.writer.Lock()
	defer s.writer.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.checkToken(id, token) {
		return ErrNotFound
	}
	d := s.byUser[s.byDeviceID[id]].Devices[id]
	old := d.Metadata
	if old == m {
		return nil
	}
	d.Metadata = m
	if err := s.save(); err != nil {
		d.Metadata = old
		return err
	}
	return nil
}

func (d DeviceInfo) Label() string { return d.Hostname + " · " + d.ProductName + d.Suffix }

func distinguish(devices []DeviceInfo) {
	if len(devices) < 2 {
		return
	}
	groups := make(map[Metadata][]int)
	for i, d := range devices {
		groups[d.Metadata] = append(groups[d.Metadata], i)
	}
	var hashes []string
	for _, group := range groups {
		if len(group) < 2 {
			continue
		}
		if hashes == nil {
			hashes = make([]string, len(devices))
		}
		for _, i := range group {
			hashes[i] = hashToken(devices[i].DeviceID)
		}
		// The longest shared prefix is always with a sorted neighbour.
		sort.Slice(group, func(i, j int) bool { return hashes[group[i]] < hashes[group[j]] })
		for pos, i := range group {
			n := 6
			for _, j := range group[max(0, pos-1):min(len(group), pos+2)] {
				if i == j {
					continue
				}
				for n < len(hashes[i]) && hashes[i][:n] == hashes[j][:n] {
					n++
				}
			}
			devices[i].Suffix = " · " + hashes[i][:n]
		}
	}
}
