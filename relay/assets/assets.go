// Package assets caches a mirror of the desktop's renderer build so the
// relay can serve the remote UI itself instead of proxying every page over
// the tunnel. Only `/api/*` requests stay tunneled; static files come from
// this cache, which makes the browser leg fast and lets the UI load even
// while the tunnel is briefly congested.
//
// Sync is v1-simple: the relay pulls the manifest (version + per-file
// SHA-256) from the desktop over the existing tunnel req/res frames
// (`GET /api/remote/ui/manifest`), and whenever the version differs from
// the cached one it re-downloads the whole build (a few MB). Incremental
// sync is a v2 concern.
package assets

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/openkursar/hello-halo/relay/protocol"
)

// Fetcher performs one GET against the desktop's loopback HTTP surface,
// tunneled. The relay has no direct HTTP path to the desktop — everything
// rides the desktop's outbound WebSocket as req/res frames.
type Fetcher func(uri string) (status int, body []byte, err error)

// TunnelFetcher builds a Fetcher from a live tunnel connection.
func TunnelFetcher(roundTrip func(f *protocol.Frame) (*protocol.Frame, error)) Fetcher {
	return func(uri string) (int, []byte, error) {
		res, err := roundTrip(&protocol.Frame{
			T: protocol.TypeReq, M: http.MethodGet, P: uri,
			H: map[string]string{"Accept-Encoding": "identity"},
		})
		if err != nil {
			return 0, nil, err
		}
		if res.T == protocol.TypeErr {
			return 0, nil, fmt.Errorf("desktop error %s: %s", res.Code, res.Msg)
		}
		body, err := res.Body()
		if err != nil {
			return 0, nil, err
		}
		return res.S, body, nil
	}
}

// Manifest mirrors the desktop's /api/remote/ui/manifest response.
type Manifest struct {
	Version string         `json:"version"`
	Files   []ManifestFile `json:"files"`
}

// ManifestFile is one file of the renderer build, content-addressed.
type ManifestFile struct {
	Path   string `json:"path"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

// Cache is a per-slug on-disk mirror of the renderer build. The on-disk
// layout is <root>/<slug>/<version>/<file>, with at most one version kept
// per slug; a version marker file records what was synced.
type Cache struct {
	root string

	mu       sync.Mutex
	syncing  map[string]bool      // slug -> a sync is in flight
	lastSync map[string]time.Time // slug -> when the manifest was last checked
}

// NewCache creates a cache rooted at dir (created on demand).
func NewCache(dir string) (*Cache, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	return &Cache{root: dir, syncing: map[string]bool{}, lastSync: map[string]time.Time{}}, nil
}

// recheckInterval bounds how often a sync trigger hits the tunnel. The
// build only changes across desktop upgrades; one check per browser session
// is plenty.
const recheckInterval = 6 * time.Hour

// Ensure makes sure a current mirror of slug's build exists, fetching it
// through fetch when needed. Safe to call on every browser request: after a
// successful check it is a no-op until recheckInterval has passed.
func (c *Cache) Ensure(slug string, fetch Fetcher) {
	c.mu.Lock()
	if c.syncing[slug] || time.Since(c.lastSync[slug]) < recheckInterval {
		c.mu.Unlock()
		return
	}
	c.syncing[slug] = true
	c.mu.Unlock()

	err := c.sync(slug, fetch)

	c.mu.Lock()
	delete(c.syncing, slug)
	if err != nil {
		log.Printf("[Assets] sync %s failed: %v", slug, err)
		// Back off on failure so a broken desktop endpoint is not hammered.
		c.lastSync[slug] = time.Now()
	} else {
		c.lastSync[slug] = time.Now()
	}
	c.mu.Unlock()
}

func (c *Cache) currentVersion(slug string) string {
	data, err := os.ReadFile(filepath.Join(c.root, slug, "CURRENT"))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

func (c *Cache) sync(slug string, fetch Fetcher) error {
	status, body, err := fetch("/api/remote/ui/manifest")
	if err != nil {
		return err
	}
	if status != http.StatusOK {
		return fmt.Errorf("manifest status %d", status)
	}
	var res struct {
		Success bool     `json:"success"`
		Data    Manifest `json:"data"`
	}
	if err := json.Unmarshal(body, &res); err != nil {
		return err
	}
	if !res.Success || res.Data.Version == "" {
		return fmt.Errorf("bad manifest response")
	}
	if res.Data.Version == c.currentVersion(slug) {
		return nil
	}

	dir := filepath.Join(c.root, slug, res.Data.Version)
	tmp := dir + ".tmp"
	if err := os.RemoveAll(tmp); err != nil {
		return err
	}
	for _, f := range res.Data.Files {
		if !safeRelPath(f.Path) {
			return fmt.Errorf("unsafe manifest path %q", f.Path)
		}
		status, body, err := fetch("/api/remote/ui/asset?path=" + urlQueryEscape(f.Path))
		if err != nil {
			return err
		}
		if status != http.StatusOK {
			return fmt.Errorf("asset %s status %d", f.Path, status)
		}
		sum := sha256.Sum256(body)
		if hex.EncodeToString(sum[:]) != f.SHA256 || int64(len(body)) != f.Size {
			return fmt.Errorf("asset %s failed integrity check", f.Path)
		}
		dst := filepath.Join(tmp, filepath.FromSlash(f.Path))
		if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
			return err
		}
		if err := os.WriteFile(dst, body, 0o644); err != nil {
			return err
		}
	}
	if err := os.WriteFile(filepath.Join(tmp, ".complete"), nil, 0o644); err != nil {
		return err
	}
	if err := os.RemoveAll(dir); err != nil {
		return err
	}
	if err := os.Rename(tmp, dir); err != nil {
		return err
	}
	// CURRENT is swapped last: a mirror without a CURRENT marker is never
	// served, so a crashed sync cannot half-serve a build.
	if err := os.WriteFile(filepath.Join(c.root, slug, "CURRENT"), []byte(res.Data.Version), 0o644); err != nil {
		return err
	}
	// Prune other versions.
	entries, _ := os.ReadDir(filepath.Join(c.root, slug))
	for _, e := range entries {
		if e.IsDir() && e.Name() != res.Data.Version {
			_ = os.RemoveAll(filepath.Join(c.root, slug, e.Name()))
		}
	}
	log.Printf("[Assets] synced %s build %s (%d files)", slug, res.Data.Version, len(res.Data.Files))
	return nil
}

// Ready reports whether a synced build exists for slug.
func (c *Cache) Ready(slug string) bool { return c.currentVersion(slug) != "" }

// Serve answers one browser request from the mirror. urlPath follows the
// desktop's static rules: "" or a trailing slash means index.html, unknown
// extension-less paths fall back to index.html (SPA routing). Returns false
// when no mirror exists and the caller should fall back to the tunnel.
func (c *Cache) Serve(w http.ResponseWriter, r *http.Request, slug, urlPath string) bool {
	version := c.currentVersion(slug)
	if version == "" {
		return false
	}
	file := urlPath
	if file == "" || strings.HasSuffix(file, "/") || !strings.Contains(path.Base(file), ".") {
		file = "index.html"
	}
	if !safeRelPath(file) {
		http.Error(w, "invalid path", http.StatusBadRequest)
		return true
	}
	full := filepath.Join(c.root, slug, version, filepath.FromSlash(file))
	body, err := os.ReadFile(full)
	if err != nil {
		// Missing file inside a synced build: SPA fallback keeps client-side
		// routes working, mirroring the desktop's wildcard handler.
		body, err = os.ReadFile(filepath.Join(c.root, slug, version, "index.html"))
		if err != nil {
			return false
		}
		file = "index.html"
	}
	etag := `"` + version + `-` + fmt.Sprint(len(body)) + `"`
	w.Header().Set("ETag", etag)
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Halo-Relay-UI", version)
	if ext := path.Ext(file); ext != "" {
		if ct := mime.TypeByExtension(ext); ct != "" {
			w.Header().Set("Content-Type", ct)
		}
	}
	if r.Method == http.MethodHead {
		w.WriteHeader(http.StatusOK)
		return true
	}
	if match := r.Header.Get("If-None-Match"); match == etag {
		w.WriteHeader(http.StatusNotModified)
		return true
	}
	w.Header().Set("Content-Length", fmt.Sprint(len(body)))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body)
	return true
}

// safeRelPath rejects dot-segments, null bytes and absolute paths — the
// same shape of rules the desktop's resolveAssetPath applies.
func safeRelPath(p string) bool {
	if p == "" || strings.ContainsRune(p, 0) || path.IsAbs(p) {
		return false
	}
	for _, seg := range strings.FieldsFunc(p, func(r rune) bool { return r == '/' || r == '\\' }) {
		if seg == "." || seg == ".." || strings.HasPrefix(seg, ".") {
			return false
		}
	}
	return true
}

func urlQueryEscape(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == '&' || c == '=' || c == '?' || c == '#' || c <= ' ' || c == '%' || c == '+' {
			b.WriteString(fmt.Sprintf("%%%02X", c))
		} else {
			b.WriteByte(c)
		}
	}
	return b.String()
}
