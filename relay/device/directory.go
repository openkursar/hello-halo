// Package device composes the reference device directory without owning connections.
package device

import "github.com/openkursar/hello-halo/relay/binding"

type Directory struct {
	Current string  `json:"currentDeviceId"`
	Devices []Entry `json:"devices"`
}

type Entry struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Online      bool   `json:"online"`
	BindingID   string `json:"bindingId"`
	Hostname    string `json:"hostname"`
	ProductName string `json:"productName"`
	Suffix      string `json:"suffix"`
	Selected    bool   `json:"selected"`
}

// Snapshot only queries presence for the caller's own enrollments. A selected
// device may be offline. Neither selection nor presence grants access.
func Snapshot(rows []binding.DeviceInfo, selected, enrollment string, online func(string) bool) Directory {
	out := Directory{Devices: make([]Entry, 0, len(rows))}
	for _, d := range rows {
		current := enrollment != "" && d.DeviceID == selected && d.BindingID == enrollment
		if current {
			out.Current = selected
		}
		out.Devices = append(out.Devices, Entry{
			ID: d.DeviceID, Name: d.Label(), Online: online(d.DeviceID),
			BindingID: d.BindingID, Hostname: d.Hostname, ProductName: d.ProductName,
			Suffix: d.Suffix, Selected: current,
		})
	}
	return out
}
