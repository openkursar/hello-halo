package web

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestVerifiedWeb(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "assets"), 0700); err != nil {
		t.Fatal(err)
	}
	write := func(name, text string) string {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
		return fmt.Sprintf("%x", sha256.Sum256([]byte(text)))
	}
	files := map[string]string{"index.html": write("index.html", "<head></head>"), "assets/app.js": write("assets/app.js", "abcdef")}
	manifest := func() {
		b, _ := json.Marshal(map[string]any{"version": 1, "files": files})
		write("web-manifest.json", string(b))
	}
	for _, text := range []string{"{", "{}", `{"version":1,"files":{}}`} {
		write("web-manifest.json", text)
		if _, err := Open(dir); err == nil {
			t.Fatal("invalid manifest accepted")
		}
	}
	for _, name := range []string{"assets/../index.html", "assets/missing", "env"} {
		files[name] = files["index.html"]
		manifest()
		if _, err := Open(dir); err == nil {
			t.Fatal(name)
		}
		delete(files, name)
	}
	manifest()
	b, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	check := func(method, path, prefix, part string, status int, text string) {
		t.Helper()
		r := httptest.NewRequest(method, path, nil)
		if part != "" {
			r.Header.Set("Range", part)
		}
		w := httptest.NewRecorder()
		b.Serve(w, r, prefix, func(v []byte) []byte { return v })
		if w.Code != status || !strings.Contains(w.Body.String(), text) || method == "HEAD" && w.Body.Len() != 0 {
			t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
		}
	}
	check("GET", "/", "/app", "", 200, `href="/app/"`)
	check("GET", "/", "/../x", "", 400, "")
	check("HEAD", "/assets/app.js", "", "", 200, "")
	check("GET", "/assets/app.js", "", "bytes=1-3", 206, "bcd")
	write("assets/app.js", "tampered")
	check("GET", "/assets/app.js", "", "", 404, "")
	if _, err := Open(dir); err == nil {
		t.Fatal("tampered asset accepted")
	}
}
