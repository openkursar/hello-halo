package device

import (
	"encoding/json"
	"testing"

	"github.com/openkursar/hello-halo/relay/binding"
)

func TestSnapshotSeparatesSelectionAndPresence(t *testing.T) {
	rows := []binding.DeviceInfo{{DeviceID: "A", BindingID: "first"}, {DeviceID: "B"}}
	online := func(id string) bool { return id == "B" }
	list := Snapshot(rows, "A", "first", online)
	if len(list.Devices) != 2 || list.Current != "A" {
		t.Fatalf("unexpected directory: %+v", list)
	}
	a, b := list.Devices[0], list.Devices[1]
	if !a.Selected || a.Online || a.BindingID != "first" || !b.Online || b.Selected {
		t.Fatalf("selection confused with presence: %+v", list)
	}
	if stale := Snapshot(rows, "A", "old", online); stale.Current != "" || stale.Devices[0].Selected {
		t.Fatalf("exposed stale selection: %+v", stale)
	}
	data, err := json.Marshal(Snapshot(nil, "", "", online))
	if err != nil || string(data) != `{"currentDeviceId":"","devices":[]}` {
		t.Fatalf("empty directory: %s (%v)", data, err)
	}
}
