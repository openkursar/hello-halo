// Package protocol defines the relay tunnel frame vocabulary (see PROTOCOL.md).
// The desktop client (TypeScript) implements the same contract; the fixtures
// under testdata/golden-frames are asserted byte-exact on both sides.
package protocol

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
)

const Version = 1

// Frame types.
const (
	TypeRevokeBrowsers = "revokeBrowsers" // desktop -> relay: access code changed
	TypeReq            = "req"            // server -> desktop: forward HTTP request
	TypeRes            = "res"            // desktop -> server: HTTP response
	TypeWsc            = "wsc"            // server -> desktop: browser WS connected
	TypeWsOpen         = "wsopen"         // desktop -> server: tunneled WS accepted
	TypeWsData         = "wsdata"         // both ways: tunneled WS payload
	TypeWsClose        = "wsclose"        // both ways: tunneled WS closed
	TypeErr            = "err"            // desktop -> server: request-level failure
	TypeAuthErr        = "autherr"        // server -> desktop: auth rejected, close follows
)

// Error codes carried by err frames.
const (
	CodeDial   = "DIAL" // desktop could not reach local Halo
	CodeTimout = "TIMEOUT"
	CodeShut   = "SHUT" // relay shutting down
	CodeAuth   = "AUTH" // desktop auth rejected
)

// MaxFrameBytes caps any single frame (JSON incl. base64 payload).
const MaxFrameBytes = 8 << 20

// MaxInflight bounds pending req frames per desktop socket.
const MaxInflight = 96

// MaxTunneledWS bounds concurrent tunneled browser WebSockets per socket.
const MaxTunneledWS = 8

// Frame is the union of all wire frames; fields irrelevant to a type stay zero.
type Frame struct {
	T        string            `json:"t"`
	V        int               `json:"v"`
	ID       string            `json:"id,omitempty"`
	Code     string            `json:"code,omitempty"`
	Msg      string            `json:"msg,omitempty"`
	M        string            `json:"m,omitempty"`
	P        string            `json:"p,omitempty"`
	H        map[string]string `json:"h,omitempty"`
	B64      string            `json:"b64,omitempty"`
	S        int               `json:"s,omitempty"`        // res: HTTP status
	CID      string            `json:"cid,omitempty"`      // tunneled WS connection id
	Close    int               `json:"close,omitempty"`    // wsclose: WS close code (0 = absent)
	DeviceID string            `json:"deviceId,omitempty"` // autherr context only
}

// Body decodes the base64 payload of req/res/wsdata frames.
func (f *Frame) Body() ([]byte, error) {
	if f.B64 == "" {
		return nil, nil
	}
	b, err := base64.StdEncoding.DecodeString(f.B64)
	if err != nil {
		return nil, fmt.Errorf("frame %s %s: bad base64: %w", f.T, f.ID, err)
	}
	return b, nil
}

// SetBody sets the base64 payload of req/res/wsdata frames.
func (f *Frame) SetBody(b []byte) {
	if len(b) == 0 {
		f.B64 = ""
		return
	}
	f.B64 = base64.StdEncoding.EncodeToString(b)
}

// Encode serializes a frame for the wire.
func Encode(f *Frame) ([]byte, error) {
	f.V = Version
	b, err := json.Marshal(f)
	if err != nil {
		return nil, fmt.Errorf("encode frame %s: %w", f.T, err)
	}
	if len(b) > MaxFrameBytes {
		return nil, fmt.Errorf("frame %s exceeds %d bytes", f.T, MaxFrameBytes)
	}
	return b, nil
}

// Decode parses one wire frame.
func Decode(data []byte) (*Frame, error) {
	if len(data) > MaxFrameBytes {
		return nil, fmt.Errorf("frame exceeds %d bytes", MaxFrameBytes)
	}
	var f Frame
	if err := json.Unmarshal(data, &f); err != nil {
		return nil, fmt.Errorf("decode frame: %w", err)
	}
	if f.T == "" {
		return nil, fmt.Errorf("frame missing type")
	}
	if f.V != Version {
		return nil, fmt.Errorf("unsupported protocol version %d", f.V)
	}
	return &f, nil
}
