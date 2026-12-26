// Package web serves a versioned local renderer. It has no desktop dependency.
package web

import (
	"bytes"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"regexp"
	"strings"
	"time"
)

//go:embed recovery.html
var recovery []byte

type Bundle struct {
	dir   string
	files map[string]string
}

// Open verifies the package before use. A failed check leaves only recovery available.
func Open(dir string) (*Bundle, error) {
	b := &Bundle{dir: dir}
	data, err := b.load("web-manifest.json", 2<<20)
	if err != nil {
		return nil, err
	}
	var manifest struct {
		Version int
		Files   map[string]string
	}
	if json.Unmarshal(data, &manifest) != nil || manifest.Version != 1 || manifest.Files["index.html"] == "" {
		return nil, errors.New("incompatible web manifest")
	}
	b.files = manifest.Files
	for name := range b.files {
		if name != "index.html" && !strings.HasPrefix(name, "assets/") {
			return nil, errors.New("invalid web asset path")
		}
		if _, err := b.read(name); err != nil {
			return nil, err
		}
	}
	return b, nil
}
func (b *Bundle) load(name string, limit int64) ([]byte, error) {
	if !fs.ValidPath(name) || strings.Contains(name, `\`) {
		return nil, fs.ErrInvalid
	}
	f, err := os.OpenInRoot(b.dir, name)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > limit {
		return nil, fs.ErrInvalid
	}
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if int64(len(data)) > limit {
		return nil, fs.ErrInvalid
	}
	return data, err
}
func (b *Bundle) read(name string) ([]byte, error) {
	data, err := b.load(name, 64<<20)
	if err != nil {
		return nil, err
	}
	hash := sha256.Sum256(data)
	if hex.EncodeToString(hash[:]) != b.files[name] {
		return nil, fmt.Errorf("web checksum mismatch: %s", name)
	}
	return data, nil
}

var prefixPattern = regexp.MustCompile(`^(/[a-zA-Z0-9_~-][a-zA-Z0-9_.~-]*)*$`)

func ValidPrefix(prefix string) bool { return prefixPattern.MatchString(prefix) }

// Serve never falls back to proxying missing resources. A nil bundle serves recovery.
func (b *Bundle) Serve(w http.ResponseWriter, r *http.Request, prefix string, decorate func([]byte) []byte) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	if !prefixPattern.MatchString(prefix) {
		http.Error(w, "invalid prefix", 400)
		return
	}
	name := strings.TrimPrefix(r.URL.Path, "/")
	if name == "" || name == "relay/manage" || (r.Header.Get("Sec-Fetch-Dest") == "document" && !strings.HasPrefix(name, "assets/")) {
		name = "index.html"
	}
	if b != nil && b.files[name] != "" {
		if data, err := b.read(name); err == nil {
			if name == "index.html" {
				data = bytes.Replace(decorate(data), []byte("<head>"), []byte(`<head><base href="`+prefix+`/">`), 1)
			} else {
				w.Header().Set("Cache-Control", "private, no-cache")
			}
			http.ServeContent(w, r, name, time.Time{}, bytes.NewReader(data))
			return
		}
	}
	if name != "index.html" {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(503)
	if r.Method != "HEAD" {
		_, _ = w.Write(recovery)
	}
}
