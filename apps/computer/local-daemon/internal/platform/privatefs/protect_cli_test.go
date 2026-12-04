package privatefs

import (
	"bytes"
	"encoding/json"
	"runtime"
	"strings"
	"testing"
)

type protectDirsTestResponse struct {
	Protocol string `json:"protocol"`
	OK       bool   `json:"ok"`
	Failure  *struct {
		Code     string `json:"code"`
		Stage    string `json:"stage"`
		Ancestor string `json:"ancestor"`
	} `json:"failure"`
}

func decodeProtectDirsTestResponse(t *testing.T, raw []byte) protectDirsTestResponse {
	t.Helper()
	var resp protectDirsTestResponse
	if err := json.Unmarshal(raw, &resp); err != nil {
		t.Fatalf("decode response %q: %v", string(raw), err)
	}
	return resp
}

func TestRunProtectDirsCLIValidRequest(t *testing.T) {
	dirA := t.TempDir()
	dirB := t.TempDir()
	payload, err := json.Marshal(map[string][]string{"paths": {dirA, dirB}})
	if err != nil {
		t.Fatal(err)
	}

	var stdout bytes.Buffer
	ok, err := RunProtectDirsCLI(bytes.NewReader(payload), &stdout)
	if err != nil {
		t.Fatalf("RunProtectDirsCLI returned error: %v", err)
	}
	if !ok {
		t.Fatalf("RunProtectDirsCLI ok = false, stdout = %s", stdout.String())
	}
	resp := decodeProtectDirsTestResponse(t, stdout.Bytes())
	if resp.Protocol != ProtectDirsProtocol || !resp.OK || resp.Failure != nil {
		t.Fatalf("unexpected response: %+v", resp)
	}
}

func TestRunProtectDirsCLIRejectsMalformedInput(t *testing.T) {
	oversized := `{"paths":["` + strings.Repeat("a", maxProtectDirsInputBytes) + `"]}`
	for _, tc := range []struct {
		name  string
		input string
	}{
		{"empty input", ""},
		{"invalid json", "{not-json"},
		{"missing paths", `{}`},
		{"empty paths", `{"paths":[]}`},
		{"unknown field", `{"paths":["C:\\temp"],"extra":1}`},
		{"trailing token", `{"paths":["C:\\temp"]} {}`},
		{"oversized input", oversized},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var stdout bytes.Buffer
			ok, err := RunProtectDirsCLI(strings.NewReader(tc.input), &stdout)
			if err != nil {
				t.Fatalf("RunProtectDirsCLI returned error: %v", err)
			}
			if ok {
				t.Fatalf("RunProtectDirsCLI ok = true, want false (stdout = %s)", stdout.String())
			}
			resp := decodeProtectDirsTestResponse(t, stdout.Bytes())
			if resp.Protocol != ProtectDirsProtocol || resp.OK || resp.Failure == nil || resp.Failure.Code != "UNCHECKED" || resp.Failure.Stage != "init" {
				t.Fatalf("unexpected response: %+v", resp)
			}
		})
	}
}

func TestRunProtectDirsCLIRejectsUnsafeWindowsPath(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows-only ValidateOrRepair failure test")
	}
	var stdout bytes.Buffer
	ok, err := RunProtectDirsCLI(strings.NewReader(`{"paths":["\\\\server\\share\\private"]}`), &stdout)
	if err != nil {
		t.Fatalf("RunProtectDirsCLI returned error: %v", err)
	}
	if ok {
		t.Fatalf("RunProtectDirsCLI ok = true, want false")
	}
	resp := decodeProtectDirsTestResponse(t, stdout.Bytes())
	if resp.Protocol != ProtectDirsProtocol || resp.OK || resp.Failure == nil || resp.Failure.Code != "UNSAFE_TYPE" {
		t.Fatalf("unexpected response: %+v", resp)
	}
}
