package relay

import (
	"net/http/httptest"
	"strings"
	"testing"
)

// Accept-Language drives the relay-authored pages' language: any zh* tag
// selects Chinese, everything else falls back to English.
func TestPageLang(t *testing.T) {
	cases := map[string]string{
		"zh-CN,zh;q=0.9,en;q=0.8": "zh",
		"zh":                      "zh",
		"en-US,en;q=0.9":          "en",
		"":                        "en",
		"ja,en;q=0.5":             "en",
	}
	for al, want := range cases {
		r := httptest.NewRequest("GET", "/", nil)
		if al != "" {
			r.Header.Set("Accept-Language", al)
		}
		if got := pageLang(r); got != want {
			t.Errorf("Accept-Language %q -> %q, want %q", al, got, want)
		}
	}
}

// Every localized template token must resolve in every language, and the
// manage page template must not carry any literal English after replacement.
func TestManagePageLocalization(t *testing.T) {
	for _, lang := range []string{"en", "zh"} {
		page := string(replaceTokens([]byte(managePageHTML), lang))
		// __T_JSON__ is swapped for the JS table by the handler, not by
		// replaceTokens — emulate it here so the check sees the final page.
		page = strings.ReplaceAll(page, "__T_JSON__", relayUIJSON(lang))
		if strings.Contains(page, "__T_") {
			t.Fatalf("lang %q: unresolved token in manage page", lang)
		}
	}
	r := httptest.NewRequest("GET", "/", nil)
	r.Header.Set("Accept-Language", "zh-CN,zh;q=0.9")
	page := string(replaceTokens([]byte(managePageHTML), pageLang(r)))
	for _, want := range []string{"我的设备", "选择要连接的设备", "添加设备"} {
		if !strings.Contains(page, want) {
			t.Errorf("zh manage page missing %q", want)
		}
	}
	if strings.Contains(page, "Pick a device to connect") {
		t.Error("zh manage page still carries English subtitle")
	}
}
