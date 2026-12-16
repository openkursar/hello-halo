// Package tunnel multiplexes Halo traffic over authenticated reverse HTTP/2 connections.
package tunnel

import "sync"

// Hub contains only activated connections. A failed candidate never evicts a peer.
type Hub struct {
	mu   sync.RWMutex
	live map[string]*Reverse
}

func NewHub() *Hub { return &Hub{live: make(map[string]*Reverse)} }
func (h *Hub) Get(device string) (*Reverse, bool) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	c, ok := h.live[device]
	return c, ok
}
func (h *Hub) Publish(device string, c *Reverse) {
	h.mu.Lock()
	old := h.live[device]
	h.live[device] = c
	h.mu.Unlock()
	if old != nil && old != c {
		old.Close()
	}
}
func (h *Hub) Remove(device string, c *Reverse) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.live[device] == c {
		delete(h.live, device)
	}
}
