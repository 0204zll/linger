//go:build windows

package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"golang.org/x/sys/windows"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

// The managed command launches this test binary through the real CLI entry.
func TestMain(m *testing.M) {
	if len(os.Args) >= 2 && os.Args[1] == "antigravity-hook" {
		if len(os.Args) != 3 {
			os.Exit(2)
		}
		main()
		return
	}
	os.Exit(m.Run())
}

func TestWindowsAntigravityFileCommand(t *testing.T) {
	ep, err := native.AntigravitySharedHookEndpoint()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = native.CloseAntigravitySharedHookEndpoint() })
	t.Cleanup(ep.Register("test", "", func(_ context.Context, req native.AntigravityHookRequest) native.AntigravityHookResponse {
		return native.AntigravityHookResponse{Decision: "allow", Overwrite: map[string]string{"Path": req.ToolCall.Name}}
	}))
	data, err := os.ReadFile(filepath.Join(ep.Dir(), ".agents", "hooks.json"))
	if err != nil {
		t.Fatal(err)
	}
	var config map[string]struct {
		PreToolUse []struct {
			Matcher string
			Hooks   []struct{ Command string }
		}
	}
	if err := json.Unmarshal(data, &config); err != nil {
		t.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	install := filepath.Join(t.TempDir(), "Test installation")
	if err := workspace.CreateDirectoryLink(filepath.Dir(exe), install); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(install, filepath.Base(exe))
	for _, matcher := range config["linger-steer"].PreToolUse {
		if matcher.Matcher != "write_file" {
			continue
		}
		line := strings.Replace(matcher.Hooks[0].Command, exe, alias, 1)
		if !strings.Contains(line, alias) {
			t.Fatal("expected a path containing spaces")
		}
		for _, args := range []string{`/d /c ` + line, `/d /s /c "` + line + `"`} {
			cmd := exec.CommandContext(t.Context(), "cmd.exe")
			cmd.SysProcAttr = &syscall.SysProcAttr{CmdLine: "cmd.exe " + args}
			cmd.Stdin = strings.NewReader(`{"conversationId":"test","toolCall":{"name":"write_file","args":{"Path":"local"}}}`)
			out, err := cmd.Output()
			var resp native.AntigravityHookResponse
			if err != nil || json.Unmarshal(out, &resp) != nil || resp.Overwrite["Path"] != "write_file" {
				t.Fatalf("file hook did not reach the registered handler: %v, %q", err, out)
			}
		}
		return
	}
	t.Fatal("missing write_file matcher")
}

func TestWindowsAntigravityWorkspaceJunctions(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "context-views", "current", "workspace")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Run("short views path", func(t *testing.T) {
		views := filepath.Join(root, "context-views")
		name, err := syscall.UTF16PtrFromString(views)
		if err != nil {
			t.Fatal(err)
		}
		buf := make([]uint16, syscall.MAX_LONG_PATH)
		n, err := syscall.GetShortPathName(name, &buf[0], uint32(len(buf)))
		if err != nil || n >= uint32(len(buf)) {
			t.Fatalf("short path length %d: %v", n, err)
		}
		short := syscall.UTF16ToString(buf[:n])
		if strings.EqualFold(views, short) {
			t.Skip("short names unavailable on this volume")
		}
		if permission.ResolveWorkspaceDir(filepath.Join(short, "current", "workspace"), dir) == "" {
			t.Error("rejected a long cwd under a short workspace name")
		}
		if !permission.OtherContextView(dir, filepath.Join(short, "other", "workspace", "new.json")) {
			t.Error("missed sibling under the short views name")
		}
		if permission.OtherContextView(dir, filepath.Join(short, "current", "workspace", "new.json")) {
			t.Error("rejected the current workspace under its short name")
		}
	})
	other := filepath.Join(root, "context-views", "other", "workspace")
	for _, target := range []string{other, filepath.Join(root, "task")} {
		link := filepath.Join(dir, filepath.Base(target))
		if err := workspace.CreateDirectoryLink(target, link); err != nil {
			t.Fatal(err)
		}
		for _, path := range []string{link, `\\?\` + link, `\\.\` + link} {
			if permission.OtherContextView(dir, filepath.Join(path, "new.json")) != (target == other) {
				t.Errorf("unexpected result through dangling junction %q", path)
			}
		}
		if err := os.MkdirAll(target, 0o700); err != nil {
			t.Fatal(err)
		}
		if permission.OtherContextView(dir, filepath.Join(link, "new.json")) != (target == other) {
			t.Errorf("unexpected result through existing junction %q", link)
		}
	}
	t.Run("root-relative file link", func(t *testing.T) {
		link := filepath.Join(dir, "root-relative")
		dest := strings.TrimPrefix(filepath.Join(other, "new.json"), filepath.VolumeName(other))
		if err := os.Symlink(dest, link); err != nil {
			if errors.Is(err, windows.ERROR_PRIVILEGE_NOT_HELD) {
				t.Skipf("file symlink unavailable: %v", err)
			}
			t.Fatal(err)
		}
		if !permission.OtherContextView(dir, link) {
			t.Fatal("missed sibling relative to the volume root")
		}
	})
	t.Run("relative file link in task", func(t *testing.T) {
		if err := os.Symlink(`..\context-views\other\workspace\new.json`, filepath.Join(root, "task", "pending")); err != nil {
			t.Skipf("file symlink unavailable: %v", err)
		}
		if !permission.OtherContextView(dir, filepath.Join(dir, "task", "pending")) {
			t.Fatal("relative target must resolve from the physical task directory")
		}
	})
}
