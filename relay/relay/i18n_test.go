package relay

import (
	"strings"
	"testing"
)

func TestRecoveryIsSelfContained(t *testing.T) {
	s, _, _ := newTestServer(t)
	w := browserGet(t, s, "/relay/manage", alice)
	if w.Code != 503 || strings.Contains(w.Body.String(), "__T_") || strings.Contains(w.Body.String(), "<script") || !strings.Contains(w.Body.String(), "Retry") {
		t.Fatal("invalid recovery page")
	}
}
