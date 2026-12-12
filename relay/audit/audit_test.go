package audit

import (
	"bufio"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestEventWritesJSONL(t *testing.T) {
	dir := t.TempDir()
	l := New(dir)
	l.Event("ws_open", map[string]any{"user": "sample-user-a", "deviceId": "host-a", "ip": "192.0.2.1"})
	l.Event("ws_close", map[string]any{"user": "sample-user-a", "deviceId": "host-a"})
	l.Close()

	files, err := filepath.Glob(filepath.Join(dir, "audit-*.jsonl"))
	if err != nil || len(files) != 1 {
		t.Fatalf("expected one audit file, got %v (%v)", files, err)
	}
	f, err := os.Open(files[0])
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	var recs []map[string]any
	for sc.Scan() {
		var r map[string]any
		if err := json.Unmarshal(sc.Bytes(), &r); err != nil {
			t.Fatalf("bad line: %v", err)
		}
		recs = append(recs, r)
	}
	if len(recs) != 2 {
		t.Fatalf("want 2 records, got %d", len(recs))
	}
	if recs[0]["event"] != "ws_open" || recs[0]["user"] != "sample-user-a" || recs[0]["ts"] == "" {
		t.Fatalf("record missing fields: %v", recs[0])
	}
	if _, err := time.Parse(time.RFC3339, recs[0]["ts"].(string)); err != nil {
		t.Fatalf("ts not RFC3339: %v", err)
	}
}

// A nil Logger must be safe — handlers call it unconditionally.
func TestNilLoggerSafe(t *testing.T) {
	var l *Logger
	l.Event("x", nil) // must not panic
}
