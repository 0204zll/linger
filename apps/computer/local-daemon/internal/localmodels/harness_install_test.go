package localmodels

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

func testPythonExecutable(t *testing.T) string {
	t.Helper()
	for _, name := range []string{"python3", "python"} {
		if path, err := exec.LookPath(name); err == nil {
			return path
		}
	}
	t.Skip("python interpreter not available in PATH")
	return ""
}

func writeFakeHarnessModule(t *testing.T, body string) string {
	t.Helper()
	moduleDir := t.TempDir()
	pkgDir := filepath.Join(moduleDir, "localmodels")
	if err := os.MkdirAll(pkgDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkgDir, "__init__.py"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkgDir, "__main__.py"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return moduleDir
}

func TestToolInstallHarnessStreamsByteProgressAndReturnsExecutable(t *testing.T) {
	python := testPythonExecutable(t)
	root := t.TempDir()
	harnessRoot := filepath.Join(root, "harness")
	stateDir := filepath.Join(root, "localmodels", "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}

	fakeExecutable := filepath.Join(harnessRoot, "tools", "antigravity", "1.5.20", "agy")
	moduleDir := writeFakeHarnessModule(t, `import json, sys, pathlib
args = sys.argv[1:]
if args[:2] == ["harness", "plan"]:
    runtime = args[args.index("--runtime") + 1]
    out = pathlib.Path(args[args.index("--out") + 1])
    doc = {
        "schema": "localmodels.harness-plan/v1",
        "id": "a" * 64,
        "runtime": runtime,
    }
    out.write_text(json.dumps(doc), encoding="utf-8")
    print(json.dumps(doc))
    sys.exit(0)
if args[:2] == ["harness", "apply"]:
    plan = json.loads(pathlib.Path(args[2]).read_text(encoding="utf-8"))
    approve = args[args.index("--approve") + 1]
    assert approve == plan["id"]
    print(json.dumps({"kind": "progress", "unit": "bytes", "completed": 512, "total": 1024}), flush=True)
    print(json.dumps({"kind": "progress", "unit": "bytes", "completed": 1024, "total": 1024}), flush=True)
    exe = pathlib.Path(r"""`+fakeExecutable+`""")
    exe.parent.mkdir(parents=True, exist_ok=True)
    exe.write_text("#!/bin/sh\n", encoding="utf-8")
    print(json.dumps({
        "schema": "localmodels.harness-status/v1",
        "runtimes": [{"runtime": plan["runtime"], "installed": True, "executable": str(exe)}],
    }), flush=True)
    sys.exit(0)
sys.exit(2)
`)

	tool := Tool{
		Python:          python,
		ModuleDirectory: moduleDir,
		StateDirectory:  stateDir,
	}
	var progressEvents []HarnessProgress
	exe, err := tool.InstallHarness(
		context.Background(),
		map[string]string{"PATH": os.Getenv("PATH")},
		harnessRoot,
		"antigravity",
		"",
		func(p HarnessProgress) {
			progressEvents = append(progressEvents, p)
		},
	)
	if err != nil {
		t.Fatalf("InstallHarness err=%v", err)
	}
	if exe != fakeExecutable {
		t.Fatalf("executable = %q, want %q", exe, fakeExecutable)
	}
	if len(progressEvents) != 2 || progressEvents[0].Completed != 512 || progressEvents[1].Total != 1024 {
		t.Fatalf("progressEvents = %+v, want two byte progress updates", progressEvents)
	}
}

func TestToolInstallHarnessDetectsLockContention(t *testing.T) {
	python := testPythonExecutable(t)
	root := t.TempDir()
	harnessRoot := filepath.Join(root, "harness")
	if err := privatefs.EnsureDir(harnessRoot); err != nil {
		t.Fatal(err)
	}
	lockFile, acquired, err := privatefs.AcquireLock(filepath.Join(harnessRoot, ".install.lock"))
	if err != nil || !acquired {
		t.Fatalf("acquire test lock: acquired=%v err=%v", acquired, err)
	}
	defer privatefs.ReleaseLock(lockFile)

	tool := Tool{
		Python:          python,
		ModuleDirectory: t.TempDir(),
		StateDirectory:  filepath.Join(root, "localmodels", "state"),
	}
	_, err = tool.InstallHarness(context.Background(), nil, harnessRoot, "codex", "", nil)
	var harnessErr *HarnessError
	if !errors.As(err, &harnessErr) || harnessErr.Code != "RUNTIME_SETUP_BUSY" {
		t.Fatalf("expected RUNTIME_SETUP_BUSY, got %v", err)
	}
}

func TestToolInstallHarnessDetectsUnsupportedRuntimeInOlderKit(t *testing.T) {
	python := testPythonExecutable(t)
	root := t.TempDir()
	harnessRoot := filepath.Join(root, "harness")
	moduleDir := writeFakeHarnessModule(t, `import sys
sys.stderr.write("error: argument --runtime: invalid choice: 'antigravity' (choose from 'codex', 'claude', 'pi')\n")
sys.exit(2)
`)
	tool := Tool{
		Python:          python,
		ModuleDirectory: moduleDir,
		StateDirectory:  filepath.Join(root, "localmodels", "state"),
	}
	_, err := tool.InstallHarness(context.Background(), nil, harnessRoot, "antigravity", "", nil)
	var harnessErr *HarnessError
	if !errors.As(err, &harnessErr) || !harnessErr.UnsupportedRuntime || !strings.Contains(harnessErr.Message, "antigravity") {
		t.Fatalf("expected UnsupportedRuntime HarnessError, got %v", err)
	}
}

func TestToolPinnedRuntimeVersionsAndUpdateHarnessRewritesReusePlan(t *testing.T) {
	python := testPythonExecutable(t)
	root := t.TempDir()
	harnessRoot := filepath.Join(root, "user-\u6d4b\u8bd5", "harness")
	moduleDir := writeFakeHarnessModule(t, `import hashlib, json, pathlib, sys
args = sys.argv[1:]
sub = args[1] if len(args) > 1 else ""
def plan_id(plan):
    body = {k: v for k, v in plan.items() if k != "id"}
    return hashlib.sha256(json.dumps(body, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

if sub == "plan":
    out_path = pathlib.Path(args[args.index("--out") + 1])
    root_dir = args[args.index("--root") + 1]
    plan = {
        "schema": "localmodels.harness-plan/v1",
        "runtime": "codex",
        "root": root_dir,
        "platform": "darwin-arm64",
        "version": "0.180.0",
        "artifacts": [{"url": "https://example.invalid/codex.tgz?a=1&b=2", "maxBytes": 268435456, "executable": "codex"}],
        "lockDigest": "b" * 64,
        "action": "reuse",
        "command": ["/usr/local/bin/codex"],
        "existingVersion": "0.171.0",
        "bootstrap": [],
        "nodeArtifact": None,
        "launcherArtifact": None,
    }
    plan["id"] = plan_id(plan)
    out_path.write_text(json.dumps(plan), encoding="utf-8")
    print(json.dumps({"plan": plan}))
    sys.exit(0)
if sub == "apply":
    plan_path = pathlib.Path(args[2])
    approve = args[args.index("--approve") + 1]
    plan = json.loads(plan_path.read_text(encoding="utf-8"))
    if plan["action"] != "install" or plan["command"] != []:
        sys.stderr.write(f"expected rewritten install plan, got action={plan['action']} command={plan['command']}\n")
        sys.exit(1)
    expected_id = plan_id(plan)
    if approve != expected_id or plan["id"] != expected_id:
        sys.stderr.write(f"approval mismatch: approve={approve} expected={expected_id}\n")
        sys.exit(1)
    print(json.dumps({"kind": "progress", "unit": "bytes", "completed": 256, "total": 512}), flush=True)
    print(json.dumps({
        "schema": "localmodels.harness-status/v1",
        "runtimes": [{"runtime": plan["runtime"], "installed": True, "executable": "/managed/codex/0.180.0/codex"}],
    }), flush=True)
    sys.exit(0)
sys.exit(1)
`)
	lockPath := filepath.Join(moduleDir, "localmodels", "runtime-lock.json")
	if err := os.WriteFile(lockPath, []byte(`{"schema":"localmodels.runtime-lock/v1","versions":{"codex":"0.180.0","claude":"2.1.330","antigravity":"1.5.20"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	tool := Tool{
		Python:          python,
		ModuleDirectory: moduleDir,
		StateDirectory:  filepath.Join(root, "localmodels", "state"),
	}
	versions := tool.PinnedRuntimeVersions()
	if versions["codex"] != "0.180.0" || versions["claude"] != "2.1.330" || versions["antigravity"] != "1.5.20" {
		t.Fatalf("PinnedRuntimeVersions = %#v", versions)
	}

	var sawProgress bool
	exe, err := tool.UpdateHarness(context.Background(), nil, harnessRoot, "codex", "", func(progress HarnessProgress) {
		if progress.Completed == 256 && progress.Total == 512 {
			sawProgress = true
		}
	})
	if err != nil {
		t.Fatalf("UpdateHarness failed: %v", err)
	}
	if exe != "/managed/codex/0.180.0/codex" || !sawProgress {
		t.Fatalf("exe=%q sawProgress=%v", exe, sawProgress)
	}
}
