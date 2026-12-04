package privatefs

import (
	"bytes"
	"encoding/json"
	"io"
)

const (
	// ProtectDirsCLIFlag is the internal launcher flag that protects Windows
	// private directories using native Win32 APIs instead of PowerShell.
	ProtectDirsCLIFlag = "--linger-internal-protect-windows-dirs"

	// ProtectDirsProtocol identifies the JSON protocol spoken by RunProtectDirsCLI.
	ProtectDirsProtocol = "linger-win-private-v1"

	maxProtectDirsInputBytes = 1 << 20
)

type protectDirsRequest struct {
	Paths []string `json:"paths"`
}

type protectDirsInitFailure struct {
	Code  string `json:"code"`
	Stage string `json:"stage,omitempty"`
}

type protectDirsResponse struct {
	Protocol string `json:"protocol"`
	OK       bool   `json:"ok"`
	Failure  any    `json:"failure,omitempty"`
}

func decodeProtectDirsRequest(stdin io.Reader) (protectDirsRequest, bool) {
	raw, err := io.ReadAll(io.LimitReader(stdin, maxProtectDirsInputBytes+1))
	if err != nil || len(raw) > maxProtectDirsInputBytes {
		return protectDirsRequest{}, false
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	var req protectDirsRequest
	if err := decoder.Decode(&req); err != nil {
		return protectDirsRequest{}, false
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return protectDirsRequest{}, false
	}
	if len(req.Paths) == 0 {
		return protectDirsRequest{}, false
	}
	return req, true
}

func writeProtectDirsResponse(stdout io.Writer, resp protectDirsResponse) error {
	encoder := json.NewEncoder(stdout)
	encoder.SetEscapeHTML(false)
	return encoder.Encode(resp)
}

// RunProtectDirsCLI reads a bounded JSON list of directory paths from stdin,
// applies Windows owner-only directory protection on Windows, and writes a
// structured JSON result to stdout.
func RunProtectDirsCLI(stdin io.Reader, stdout io.Writer) (bool, error) {
	req, valid := decodeProtectDirsRequest(stdin)
	if !valid {
		err := writeProtectDirsResponse(stdout, protectDirsResponse{
			Protocol: ProtectDirsProtocol,
			OK:       false,
			Failure:  protectDirsInitFailure{Code: "UNCHECKED", Stage: "init"},
		})
		return false, err
	}
	if failure := protectDirsForCLI(req.Paths); failure != nil {
		err := writeProtectDirsResponse(stdout, protectDirsResponse{
			Protocol: ProtectDirsProtocol,
			OK:       false,
			Failure:  failure,
		})
		return false, err
	}
	if err := writeProtectDirsResponse(stdout, protectDirsResponse{
		Protocol: ProtectDirsProtocol,
		OK:       true,
	}); err != nil {
		return false, err
	}
	return true, nil
}
