package binding

import (
	"fmt"
	"testing"
)

func TestConcurrentGrantsRemainDurable(t *testing.T) {
	path := t.TempDir() + "/store.json"
	s, err := New(path, 16)
	if err != nil {
		t.Fatal(err)
	}
	const id = "00000000-0000-4000-8000-000000000001"
	code, _, _, err := s.IssuePairing(id, Metadata{Hostname: "PC", ProductName: "Halo"})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err = s.Pair("owner", code); err != nil {
		t.Fatal(err)
	}
	key := s.BindingID("owner", id)
	results := make(chan error, 16)
	for i := 0; i < cap(results); i++ {
		go func() { results <- s.Grant("owner", id, key, fmt.Sprint(i)) }()
	}
	for i := 0; i < cap(results); i++ {
		if len(s.Devices("owner")) != 1 {
			t.Fatal("lost device")
		}
		if err := <-results; err != nil {
			t.Fatal(err)
		}
	}
	restored, err := New(path, 16)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < cap(results); i++ {
		if !restored.Authorized("owner", id, key, fmt.Sprint(i)) {
			t.Fatal("lost grant", i)
		}
	}
}

func TestDuplicateSuffixes(t *testing.T) {
	rows := make([]DeviceInfo, 1001)
	for i := range rows {
		rows[i].DeviceID = fmt.Sprint(i)
	}
	rows[1000].ProductName = "other"
	distinguish(rows)
	if rows[1000].Suffix != "" {
		t.Fatal("unexpected suffix")
	}
	seen := map[string]bool{}
	for _, row := range rows[:1000] {
		if row.Suffix == "" || seen[row.Suffix] {
			t.Fatal("ambiguous label")
		}
		seen[row.Suffix] = true
	}
}

func BenchmarkDirectoryDuplicates(b *testing.B) {
	for _, n := range []int{3, 100, 500} {
		b.Run(fmt.Sprint(n), func(b *testing.B) {
			rows := make([]DeviceInfo, n)
			for i := range rows {
				rows[i].DeviceID = fmt.Sprintf("00000000-0000-4000-8000-%012x", i)
			}
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				distinguish(rows)
			}
		})
	}
}

func BenchmarkGrant(b *testing.B) {
	s, err := New(b.TempDir()+"/store.json", 16)
	if err != nil {
		b.Fatal(err)
	}
	e := &Entry{UserID: "owner", Devices: map[string]*Device{}}
	s.byUser[e.UserID] = e
	for i := 0; i < 100; i++ {
		id := fmt.Sprintf("00000000-0000-4000-8000-%012x", i)
		e.Devices[id] = &Device{DeviceID: id, Metadata: Metadata{Hostname: "PC", ProductName: "Halo"}, DeviceHash: hashToken(id), GrantEpoch: hashToken("test:" + id), Sessions: make([]BrowserGrant, 8)}
		e.DefaultDeviceID = id
	}
	id := e.DefaultDeviceID
	enrollment := s.BindingID(e.UserID, id)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if err := s.Grant(e.UserID, id, enrollment, "fixture"); err != nil {
			b.Fatal(err)
		}
	}
}
