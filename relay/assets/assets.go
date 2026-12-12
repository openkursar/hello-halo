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

// Cache is a per-deviceId on-disk mirror of the renderer build. The on-disk
// layout is <root>/<deviceId>/<version>/<file>, with at most one version kept
// per deviceId; a version marker file records what was synced.
type Cache struct {
	root string

	mu       sync.Mutex
	syncing  map[string]chan struct{} // closed when the in-flight sync finishes
	lastSync map[string]time.Time     // deviceId -> when the manifest was last checked
}

// NewCache creates a cache rooted at dir (created on demand).
func NewCache(dir string) (*Cache, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	return &Cache{root: dir, syncing: map[string]chan struct{}{}, lastSync: map[string]time.Time{}}, nil
}

// recheckInterval bounds how often a sync trigger hits the tunnel. The
// build only changes across desktop upgrades; one check per browser session
// is plenty.
const recheckInterval = 6 * time.Hour

// Ensure makes sure a current mirror of deviceId's build exists, fetching it
// through fetch when needed. Safe to call on every browser request: after a
// successful check it is a no-op until recheckInterval has passed.
func (c *Cache) Ensure(deviceId string, fetch Fetcher) {
	c.mu.Lock()
	if done := c.syncing[deviceId]; done != nil {
		c.mu.Unlock()
		if !c.Ready(deviceId) {
			<-done
		}
		return
	}
	if time.Since(c.lastSync[deviceId]) < recheckInterval {
		c.mu.Unlock()
		return
	}
	done := make(chan struct{})
	c.syncing[deviceId] = done
	c.mu.Unlock()

	err := c.sync(deviceId, fetch)

	interval := recheckInterval
	if err != nil {
		log.Printf("[Assets] sync %s failed: %v", deviceId, err)
		if !c.Ready(deviceId) {
			interval = 5 * time.Second
		}
	}
	c.mu.Lock()
	delete(c.syncing, deviceId)
	c.lastSync[deviceId] = time.Now().Add(interval - recheckInterval)
	close(done)
	c.mu.Unlock()
}

// Both the manifest and CURRENT supply a directory name, not a path.
func validBuildDigest(version string) bool {
	if len(version) != 16 || strings.ToLower(version) != version {
		return false
	}
	_, err := hex.DecodeString(version)
	return err == nil
}

func (c *Cache) currentVersion(deviceId string) string {
	data, err := os.ReadFile(filepath.Join(c.root, deviceId, "CURRENT"))
	if err != nil {
		return ""
	}
	version := strings.TrimSpace(string(data))
	if !validBuildDigest(version) {
		return ""
	}
	return version
}

func (c *Cache) sync(deviceId string, fetch Fetcher) error {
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
	if !res.Success || !validBuildDigest(res.Data.Version) {
		return fmt.Errorf("bad manifest response")
	}
	if res.Data.Version == c.currentVersion(deviceId) {
		return nil
	}

	dir := filepath.Join(c.root, deviceId, res.Data.Version)
	tmp := dir + ".tmp"
	if err := os.RemoveAll(tmp); err != nil {
		return err
	}

	// Version-level dedup: builds are keyed by version, and one version
	// means one set of bytes, so an already-synced copy under another deviceId
	// can be hardlinked instead of downloaded again (two users on the same
	// Halo release share one copy on disk and one download over the
	// tunnel). Every file is still verified against THIS device's manifest
	// before use; any mismatch or an unsupportable link falls back to the
	// full download below.
	if donor := c.donorDir(res.Data.Version, deviceId); donor != "" {
		if err := cloneDonor(donor, tmp, res.Data.Files); err == nil {
			return c.install(deviceId, res.Data.Version, tmp, len(res.Data.Files), true)
		}
		_ = os.RemoveAll(tmp) // donor unusable — download instead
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
	return c.install(deviceId, res.Data.Version, tmp, len(res.Data.Files), false)
}

// install promotes a fully written tmp dir to deviceId's current build: the
// .complete marker, the atomic rename, the CURRENT swap (a mirror without
// CURRENT is never served, so a crashed sync cannot half-serve a build) and
// the single-version prune.
func (c *Cache) install(deviceId, version string, tmp string, files int, fromDonor bool) error {
	dir := filepath.Join(c.root, deviceId, version)
	if err := os.WriteFile(filepath.Join(tmp, ".complete"), nil, 0o644); err != nil {
		return err
	}
	if err := os.RemoveAll(dir); err != nil {
		return err
	}
	if err := os.Rename(tmp, dir); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(c.root, deviceId, "CURRENT"), []byte(version), 0o644); err != nil {
		return err
	}
	// Prune other versions.
	entries, _ := os.ReadDir(filepath.Join(c.root, deviceId))
	for _, e := range entries {
		if e.IsDir() && e.Name() != version {
			_ = os.RemoveAll(filepath.Join(c.root, deviceId, e.Name()))
		}
	}
	how := "downloaded"
	if fromDonor {
		how = "linked from an existing copy"
	}
	log.Printf("[Assets] synced %s build %s (%d files, %s)", deviceId, version, files, how)
	return nil
}

// donorDir returns another deviceId's complete install of this exact version,
// or "" when none exists.
func (c *Cache) donorDir(version, skipDeviceID string) string {
	deviceIds, err := os.ReadDir(c.root)
	if err != nil {
		return ""
	}
	for _, e := range deviceIds {
		if !e.IsDir() || e.Name() == skipDeviceID {
			continue
		}
		d := filepath.Join(c.root, e.Name(), version)
		if st, err := os.Stat(filepath.Join(d, ".complete")); err == nil && !st.IsDir() {
			return d
		}
	}
	return ""
}

// cloneDonor hardlinks every manifest file from a donor install into tmp,
// verifying each byte against this device's manifest first. Returns an
// error on any mismatch so the caller can fall back to a full download.
func cloneDonor(donor, tmp string, files []ManifestFile) error {
	byPath := make(map[string]ManifestFile, len(files))
	for _, f := range files {
		byPath[f.Path] = f
	}
	var links int
	err := filepath.WalkDir(donor, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		rel, err := filepath.Rel(donor, p)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if rel == ".complete" {
			return nil
		}
		m, ok := byPath[rel]
		if !ok {
			// Extra file in the donor this manifest does not list.
			return fmt.Errorf("donor has extra file %s", rel)
		}
		body, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		sum := sha256.Sum256(body)
		if hex.EncodeToString(sum[:]) != m.SHA256 || int64(len(body)) != m.Size {
			return fmt.Errorf("donor file %s failed integrity check", rel)
		}
		dst := filepath.Join(tmp, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
			return err
		}
		if err := os.Link(p, dst); err != nil {
			return err
		}
		links++
		return nil
	})
	if err != nil {
		return err
	}
	if links != len(files) {
		return fmt.Errorf("donor incomplete: %d/%d files", links, len(files))
	}
	return nil
}

// Ready reports whether a synced build exists for deviceId.
func (c *Cache) Ready(deviceId string) bool { return c.currentVersion(deviceId) != "" }

// Serve answers one browser request from the mirror. urlPath follows the
// desktop's static rules: "" or a trailing slash means index.html, unknown
// extension-less paths fall back to index.html (SPA routing). htmlTransform,
// when non-nil, is applied to every HTML document before it is written —
// the relay uses it to declare the device-directory meta tag on mirrored
// pages too (data, never code; asset bytes stay untouched, only the HTML
// response stream is amended). Returns false when no mirror exists and the
// caller should fall back to the tunnel.
func (c *Cache) Serve(w http.ResponseWriter, r *http.Request, deviceId, urlPath string, htmlTransform func([]byte) []byte) bool {
	version := c.currentVersion(deviceId)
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
	full := filepath.Join(c.root, deviceId, version, filepath.FromSlash(file))
	body, err := os.ReadFile(full)
	if err != nil {
		// Missing file inside a synced build: SPA fallback keeps client-side
		// routes working, mirroring the desktop's wildcard handler.
		body, err = os.ReadFile(filepath.Join(c.root, deviceId, version, "index.html"))
		if err != nil {
			return false
		}
		file = "index.html"
	}
	// Amend HTML documents only: the transform declares relay discovery
	// data (meta tag). Asset bytes are served verbatim, so the mirror's
	// per-file sha256 guarantees stay intact.
	if htmlTransform != nil && strings.EqualFold(path.Base(file), "index.html") {
		if transformed := htmlTransform(body); transformed != nil {
			body = transformed
		}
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
	if htmlTransform != nil && path.Base(file) == "index.html" {
		// The authenticated document marker changes independently of the build.
		w.Header().Del("ETag")
		w.Header().Set("Cache-Control", "private, no-store")
	} else if match := r.Header.Get("If-None-Match"); match == etag {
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
