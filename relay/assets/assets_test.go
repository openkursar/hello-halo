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

func TestColdRetryAndJoin(t *testing.T) {
	c, err := NewCache(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	const id = "cold"
	c.Ensure(id, func(string) (int, []byte, error) { return 503, nil, nil })
	c.Ensure(id, func(string) (int, []byte, error) { t.Fatal("no immediate retry"); return 0, nil, nil })
	c.lastSync[id] = c.lastSync[id].Add(-10 * time.Second)
	d := &fakeDesktop{version: "0123456789abcdef", files: map[string]string{"index.html": "ready", "assets/app.js": "ok"}}
	started, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		c.Ensure(id, func(uri string) (int, []byte, error) {
			if uri == "/api/remote/ui/manifest" {
				close(started)
				<-release
			}
			return d.fetch(uri)
		})
	}()
	select {
	case <-started:
	case <-done:
		t.Fatal("cold failure still cooling down")
	}
	joined := make(chan bool, 1)
	go func() { c.Ensure(id, d.fetch); joined <- c.Ready(id) }()
	select {
	case <-joined:
		close(release)
		<-done
		t.Fatal("returned before first mirror ready")
	case <-time.After(30 * time.Millisecond):
	}
	close(release)
	<-done
	if !<-joined {
		t.Fatal("mirror missing")
	}
	c.lastSync[id] = c.lastSync[id].Add(-time.Hour)
	c.Ensure(id, func(string) (int, []byte, error) { t.Fatal("warm interval changed"); return 0, nil, nil })
}

func TestSyncAndServe(t *testing.T) {
	dir := t.TempDir()
	c, err := NewCache(dir)
	if err != nil {
		t.Fatal(err)
	}
	desk := &fakeDesktop{version: "0123456789abcdef", files: map[string]string{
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
	if !c.Serve(w, r, "s1", "", nil) {
		t.Fatal("Serve fell back with a mirror present")
	}
	if got := w.Body.String(); got != "<html>v1</html>" {
		t.Fatalf("index body %q", got)
	}
	if v := w.Header().Get("X-Halo-Relay-UI"); v != "0123456789abcdef" {
		t.Fatalf("version header %q", v)
	}

	// a real asset with content type
	r = httptest.NewRequest("GET", "/assets/app.js", nil)
	w = httptest.NewRecorder()
	c.Serve(w, r, "s1", "assets/app.js", nil)
	if ct := w.Header().Get("Content-Type"); !strings.Contains(ct, "javascript") {
		t.Fatalf("content type %q", ct)
	}

	// SPA route falls back to index.html
	r = httptest.NewRequest("GET", "/chat/123", nil)
	w = httptest.NewRecorder()
	c.Serve(w, r, "s1", "chat/123", nil)
	if got := w.Body.String(); got != "<html>v1</html>" {
		t.Fatalf("spa fallback body %q", got)
	}

	// unknown deviceId → caller falls back to the tunnel
	r = httptest.NewRequest("GET", "/", nil)
	w = httptest.NewRecorder()
	if c.Serve(w, r, "s9", "", nil) {
		t.Fatal("Serve should report no mirror for unknown deviceId")
	}

	// ETag revalidation
	r = httptest.NewRequest("GET", "/", nil)
	w = httptest.NewRecorder()
	c.Serve(w, r, "s1", "", nil)
	r = httptest.NewRequest("GET", "/", nil)
	r.Header.Set("If-None-Match", w.Header().Get("ETag"))
	w = httptest.NewRecorder()
	c.Serve(w, r, "s1", "", nil)
	if w.Code != http.StatusNotModified {
		t.Fatalf("etag revalidation got %d", w.Code)
	}
}

func TestResyncOnNewVersion(t *testing.T) {
	c, err := NewCache(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	desk := &fakeDesktop{version: "0123456789abcdef", files: map[string]string{
		"index.html": "<html>v1</html>", "assets/app.js": "0123456789abcdef",
	}}
	c.Ensure("s1", desk.fetch)

	desk.version = "1123456789abcdef"
	desk.files = map[string]string{
		"index.html": "<html>v2</html>", "assets/app.js": "1123456789abcdef",
	}
	// The recheck interval would normally absorb this; age it out like a
	// later session would.
	c.mu.Lock()
	c.lastSync["s1"] = time.Now().Add(-2 * recheckInterval)
	c.mu.Unlock()
	c.Ensure("s1", desk.fetch)

	r := httptest.NewRequest("GET", "/", nil)
	w := httptest.NewRecorder()
	c.Serve(w, r, "s1", "", nil)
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

func TestBuildDigestValidation(t *testing.T) {
	c, err := NewCache(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(c.root, "s1"), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, version := range []string{"", "short", "0123456789abcdef0", "0123456789abcdeF", "0123456789abcdeg", "invalid/segment"} {
		d := &fakeDesktop{version: version, files: map[string]string{"index.html": "ready", "assets/app.js": "ok"}}
		if err := c.sync("s1", d.fetch); err == nil {
			t.Fatalf("accepted invalid build %q", version)
		}
		if err := os.WriteFile(filepath.Join(c.root, "s1", "CURRENT"), []byte(version), 0o600); err != nil {
			t.Fatal(err)
		}
		if c.Ready("s1") {
			t.Fatalf("accepted invalid CURRENT %q", version)
		}
	}
}

func TestSyncRejectsUnsafeManifestPath(t *testing.T) {
	c, err := NewCache(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	manifest := `{"success":true,"data":{"version":"0123456789abcdef","files":[` +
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
	if err := os.MkdirAll(filepath.Join(c.root, "s1", "0123456789abcdef"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(c.root, "s1", "CURRENT"), []byte("0123456789abcdef"), 0o644); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("GET", "/../secret.html", nil)
	w := httptest.NewRecorder()
	c.Serve(w, r, "s1", "../secret.html", nil)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for traversal, got %d", w.Code)
	}
}

// A mirrored index.html must pass through the relay's HTML transform (the
// inert device-directory declaration) while assets stay byte-identical.
func TestServeHTMLTransform(t *testing.T) {
	desk := &fakeDesktop{version: "0123456789abcdef", files: map[string]string{"index.html": "<html><head></head><body>v1</body></html>", "assets/app.js": "js"}}
	c, _ := NewCache(t.TempDir())
	c.Ensure("s1", desk.fetch)

	r := httptest.NewRequest("GET", "/", nil)
	w := httptest.NewRecorder()
	inject := func(b []byte) []byte { return append([]byte("<!--meta-->"), b...) }
	if !c.Serve(w, r, "s1", "", inject) {
		t.Fatal("Serve fell back")
	}
	if !strings.HasPrefix(w.Body.String(), "<!--meta-->") {
		t.Fatalf("transform not applied to index: %q", w.Body.String())
	}

	r = httptest.NewRequest("GET", "/assets/app.js", nil)
	w = httptest.NewRecorder()
	c.Serve(w, r, "s1", "assets/app.js", inject)
	if w.Body.String() != "js" {
		t.Fatalf("asset must stay verbatim, got %q", w.Body.String())
	}
}

// Two devices on the same build version share one copy: the second sync
// hardlinks from the first instead of re-downloading (asset fetches must
// not grow), and both deviceIds serve the same bytes.
func TestSyncDedupAcrossDeviceIDs(t *testing.T) {
	desk := &fakeDesktop{version: "0123456789abcdef", files: map[string]string{"index.html": "<html>v1</html>", "assets/app.js": "js"}}
	c, _ := NewCache(t.TempDir())

	fetches := 0
	counting := func(uri string) (int, []byte, error) {
		if strings.HasPrefix(uri, "/api/remote/ui/asset") {
			fetches++
		}
		return desk.fetch(uri)
	}

	c.Ensure("s1", counting)
	if fetches != 2 {
		t.Fatalf("first sync should download 2 assets, got %d", fetches)
	}
	c.Ensure("s2", counting)
	if fetches != 2 {
		t.Fatalf("same version must be linked, not downloaded (fetches %d)", fetches)
	}
	if c.currentVersion("s2") != "0123456789abcdef" {
		t.Fatalf("s2 not installed, CURRENT=%q", c.currentVersion("s2"))
	}
	for _, deviceId := range []string{"s1", "s2"} {
		r := httptest.NewRequest("GET", "/", nil)
		w := httptest.NewRecorder()
		if !c.Serve(w, r, deviceId, "", nil) || w.Body.String() != "<html>v1</html>" {
			t.Fatalf("%s serves wrong body %q", deviceId, w.Body.String())
		}
	}
}
