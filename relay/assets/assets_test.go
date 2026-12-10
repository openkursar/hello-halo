package assets

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// fakeDesktop serves a manifest and assets the way the desktop's
// /api/remote/ui endpoints do, over an in-memory Fetcher.
type fakeDesktop struct {
	version string
	files   map[string]string
}

func (d *fakeDesktop) fetch(uri string) (int, []byte, error) {
	if uri == "/api/remote/ui/manifest" {
		var b strings.Builder
		b.WriteString(`{"success":true,"data":{"version":"` + d.version + `","files":[`)
		first := true
		for _, p := range []string{"index.html", "assets/app.js"} {
			if !first {
				b.WriteString(",")
			}
			first = false
			body := d.files[p]
			fmt.Fprintf(&b, `{"path":%q,"size":%d,"sha256":"%s"}`, p, len(body), sha256hex(body))
		}
		b.WriteString("]}}")
		return 200, []byte(b.String()), nil
	}
	if strings.HasPrefix(uri, "/api/remote/ui/asset?path=") {
		p := strings.TrimPrefix(uri, "/api/remote/ui/asset?path=")
		if strings.Contains(p, "%2F") {
			p = strings.ReplaceAll(p, "%2F", "/")
		}
		body, ok := d.files[p]
		if !ok {
			return 404, nil, nil
		}
		return 200, []byte(body), nil
	}
	return 404, nil, nil
}

func sha256hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func TestSyncAndServe(t *testing.T) {
	dir := t.TempDir()
	c, err := NewCache(dir)
	if err != nil {
		t.Fatal(err)
	}
	desk := &fakeDesktop{version: "v1", files: map[string]string{
		"index.html":    "<html>v1</html>",
		"assets/app.js": "console.log('v1')",
	}}

	if c.Ready("s1") {
		t.Fatal("cache should start empty")
	}
	c.Ensure("s1", desk.fetch)
	if !c.Ready("s1") {
		t.Fatal("sync did not produce a mirror")
	}

	// index.html
	r := httptest.NewRequest("GET", "/", nil)
	w := httptest.NewRecorder()
	if !c.Serve(w, r, "s1", "") {
		t.Fatal("Serve fell back with a mirror present")
	}
	if got := w.Body.String(); got != "<html>v1</html>" {
		t.Fatalf("index body %q", got)
	}
	if v := w.Header().Get("X-Halo-Relay-UI"); v != "v1" {
		t.Fatalf("version header %q", v)
	}

	// a real asset with content type
	r = httptest.NewRequest("GET", "/assets/app.js", nil)
	w = httptest.NewRecorder()
	c.Serve(w, r, "s1", "assets/app.js")
	if ct := w.Header().Get("Content-Type"); !strings.Contains(ct, "javascript") {
		t.Fatalf("content type %q", ct)
	}

	// SPA route falls back to index.html
	r = httptest.NewRequest("GET", "/chat/123", nil)
	w = httptest.NewRecorder()
	c.Serve(w, r, "s1", "chat/123")
	if got := w.Body.String(); got != "<html>v1</html>" {
		t.Fatalf("spa fallback body %q", got)
	}

	// unknown slug → caller falls back to the tunnel
	r = httptest.NewRequest("GET", "/", nil)
	w = httptest.NewRecorder()
	if c.Serve(w, r, "s9", "") {
		t.Fatal("Serve should report no mirror for unknown slug")
	}

	// ETag revalidation
	r = httptest.NewRequest("GET", "/", nil)
	w = httptest.NewRecorder()
	c.Serve(w, r, "s1", "")
	r = httptest.NewRequest("GET", "/", nil)
	r.Header.Set("If-None-Match", w.Header().Get("ETag"))
	w = httptest.NewRecorder()
	c.Serve(w, r, "s1", "")
	if w.Code != http.StatusNotModified {
		t.Fatalf("etag revalidation got %d", w.Code)
	}
}

func TestResyncOnNewVersion(t *testing.T) {
	c, err := NewCache(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	desk := &fakeDesktop{version: "v1", files: map[string]string{
		"index.html": "<html>v1</html>", "assets/app.js": "v1",
	}}
	c.Ensure("s1", desk.fetch)

	desk.version = "v2"
	desk.files = map[string]string{
		"index.html": "<html>v2</html>", "assets/app.js": "v2",
	}
	// The recheck interval would normally absorb this; age it out like a
	// later session would.
	c.mu.Lock()
	c.lastSync["s1"] = time.Now().Add(-2 * recheckInterval)
	c.mu.Unlock()
	c.Ensure("s1", desk.fetch)

	r := httptest.NewRequest("GET", "/", nil)
	w := httptest.NewRecorder()
	c.Serve(w, r, "s1", "")
	if got := w.Body.String(); got != "<html>v2</html>" {
		t.Fatalf("expected v2 after resync, got %q", got)
	}
	// only the current version dir remains
	entries, err := os.ReadDir(filepath.Join(c.root, "s1"))
	if err != nil {
		t.Fatal(err)
	}
	dirs := 0
	for _, e := range entries {
		if e.IsDir() && e.Name() != "." {
			dirs++
		}
	}
	if dirs != 1 {
		t.Fatalf("expected 1 version dir, got %d", dirs)
	}
}

func TestSyncRejectsUnsafeManifestPath(t *testing.T) {
	c, err := NewCache(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	manifest := `{"success":true,"data":{"version":"bad","files":[` +
		`{"path":"../escape.txt","size":1,"sha256":"00"}]}}`
	fetch := func(uri string) (int, []byte, error) {
		if uri == "/api/remote/ui/manifest" {
			return 200, []byte(manifest), nil
		}
		return 200, []byte("x"), nil
	}
	c.Ensure("s1", fetch)
	if c.Ready("s1") {
		t.Fatal("unsafe manifest must not be installed")
	}
	if _, err := os.Stat(filepath.Join(c.root, "escape.txt")); !os.IsNotExist(err) {
		t.Fatal("file escaped the cache root")
	}
}

func TestServeRejectsTraversal(t *testing.T) {
	c, err := NewCache(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(c.root, "s1", "v1"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(c.root, "s1", "CURRENT"), []byte("v1"), 0o644); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("GET", "/../secret.html", nil)
	w := httptest.NewRecorder()
	c.Serve(w, r, "s1", "../secret.html")
	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for traversal, got %d", w.Code)
	}
}
