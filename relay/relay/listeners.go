package relay

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"strconv"
)

// Listener separates the public TLS port from the private bind address.
type Listener struct {
	Addr, Cert, Key string
	Port            int
	DesktopTLS      bool
}

func TunnelListener(get func(string) string) (Listener, error) {
	l := Listener{Addr: get("RELAY_TUNNEL_ADDR"), Cert: get("RELAY_TUNNEL_CERT"), Key: get("RELAY_TUNNEL_KEY")}
	_, port, err := net.SplitHostPort(l.Addr)
	n, e := strconv.Atoi(port)
	p, pe := strconv.Atoi(get("RELAY_TUNNEL_PORT"))
	if err != nil || e != nil || pe != nil || n < 1 || n > 65535 || p < 1 || p > 65535 || l.Cert == "" || l.Key == "" {
		return Listener{}, errors.New("required tunnel configuration: RELAY_TUNNEL_ADDR, RELAY_TUNNEL_PORT, RELAY_TUNNEL_CERT, RELAY_TUNNEL_KEY")
	}
	switch get("RELAY_DESKTOP_TLS") {
	case "true":
		l.DesktopTLS = true
	case "", "false": // protected upstream behind HTTPS termination
	default:
		return Listener{}, errors.New("RELAY_DESKTOP_TLS must be true or false")
	}
	l.Port = p
	return l, nil
}

// ListenDesktop terminates ordinary HTTPS independently of reverse HTTP/2.
func (l Listener) ListenDesktop(addr string) (net.Listener, error) {
	if !l.DesktopTLS {
		return net.Listen("tcp", addr)
	}
	pair, err := tls.LoadX509KeyPair(l.Cert, l.Key)
	if err != nil {
		return nil, err
	}
	return tls.Listen("tcp", addr, &tls.Config{MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{pair}})
}

func (s *Server) Run(ctx context.Context, l Listener, serveHTTP func(context.Context) error) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	done := make(chan error, 2)
	go func() { done <- s.ServeTunnel(ctx, l.Addr, l.Cert, l.Key) }()
	go func() { done <- serveHTTP(ctx) }()
	err := <-done
	cancel()
	return errors.Join(err, <-done)
}
