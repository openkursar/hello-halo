package tunnel

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"os"
	"os/exec"
	"testing"
	"time"
)

func TestReverseElectron(t *testing.T) {
	if os.Getenv("ELECTRON") == "" {
		t.Skip("set ELECTRON to run the desktop interop test")
	}
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	check(err)
	cert := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(time.Hour), IPAddresses: []net.IP{net.ParseIP("127.0.0.1")}, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key)
	check(err)
	l, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.ParseIP("127.0.0.1")})
	check(err)
	defer l.Close()
	l.SetDeadline(time.Now().Add(10 * time.Second))
	cmd := exec.CommandContext(ctx, os.Getenv("ELECTRON"), "testdata/desktop.cjs", fmt.Sprint(l.Addr().(*net.TCPAddr).Port), base64.StdEncoding.EncodeToString(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})))
	cmd.Env = append(os.Environ(), "ELECTRON_RUN_AS_NODE=1")
	cmd.Stderr = os.Stderr
	check(cmd.Start())
	defer func() { cancel(); cmd.Wait() }()
	raw, err := l.Accept()
	check(err)
	conn := tls.Server(raw, &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}, NextProtos: []string{"h2"}, MinVersion: tls.VersionTLS13})
	published := false
	c, err := Accept(ctx, conn, func(p Proof) (func(*Reverse) error, error) {
		if p.Ticket != "test-ticket" || p.DeviceID != "test-device" {
			return nil, fmt.Errorf("bad proof")
		}
		return func(*Reverse) error { published = true; return nil }, nil
	})
	check(err)
	defer c.Close()
	if !published {
		t.Fatal("not active")
	}
	req, _ := http.NewRequestWithContext(ctx, "GET", "https://test/api/download", nil)
	res, err := c.RoundTrip(req)
	check(err)
	defer res.Body.Close()
	ws, cleanup, err := c.OpenWS(ctx, "", "")
	check(err)
	defer cleanup()
	ws.SetReadDeadline(time.Now().Add(5 * time.Second))
	for i := 0; i < 20; i++ {
		kind := 1 + i%2
		check(ws.WriteMessage(kind, []byte("hello")))
		typ, msg, err := ws.ReadMessage()
		check(err)
		if typ != kind || string(msg) != "hello" {
			t.Fatal("WS mismatch")
		}
	}
	n, err := io.Copy(io.Discard, res.Body)
	check(err)
	if n != 16<<20 {
		t.Fatal(n)
	}
	body := bytes.Repeat([]byte("b"), 12<<20)
	req, _ = http.NewRequestWithContext(ctx, "PUT", "https://test/api/echo", bytes.NewReader(body))
	res, err = c.RoundTrip(req)
	check(err)
	defer res.Body.Close()
	got, err := io.ReadAll(res.Body)
	check(err)
	if !bytes.Equal(got, body) {
		t.Fatal("echo mismatch")
	}
}
