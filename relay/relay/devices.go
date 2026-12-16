package relay

import (
	"net/http"

	"github.com/openkursar/hello-halo/relay/device"
)

// HandleDevices lists enrollments for the authenticated browser user only.
func (s *Server) HandleDevices(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	user := s.authUser(w, r)
	if user == "" {
		return
	}
	selected, enrollment := s.selection(r, user)
	list := device.Snapshot(s.cfg.Store.Devices(user), selected, enrollment, func(id string) bool {
		_, online := s.hub.Get(id)
		return online
	})
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, list)
}
