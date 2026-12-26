// Package audit records relay activity in daily JSONL files.
package audit

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// Logger serializes writes and silently drops failed records so requests can proceed.
type Logger struct {
	mu  sync.Mutex
	dir string
	day string
	f   *os.File
}

func New(dir string) *Logger {
	return &Logger{dir: dir}
}

func (l *Logger) Close() {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.f != nil {
		_ = l.f.Close()
		l.f = nil
	}
}

// Event appends one record. `fields` must not contain the reserved keys
// ts/event (they are set here).
func (l *Logger) Event(event string, fields map[string]any) {
	if l == nil {
		return
	}
	rec := make(map[string]any, len(fields)+2)
	for k, v := range fields {
		rec[k] = v
	}
	rec["event"] = event
	rec["ts"] = time.Now().Format(time.RFC3339)

	line, err := json.Marshal(rec)
	if err != nil {
		return
	}

	l.mu.Lock()
	defer l.mu.Unlock()
	if err := l.rotateLocked(); err != nil {
		return
	}
	_, _ = l.f.Write(append(line, '\n'))
}

// Caller holds l.mu.
func (l *Logger) rotateLocked() error {
	day := time.Now().Format("2006-01-02")
	if l.f != nil && day == l.day {
		return nil
	}
	if l.f != nil {
		_ = l.f.Close()
		l.f = nil
	}
	if err := os.MkdirAll(l.dir, 0o755); err != nil {
		return err
	}
	f, err := os.OpenFile(filepath.Join(l.dir, "audit-"+day+".jsonl"),
		os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	l.f, l.day = f, day
	return nil
}
