package permission

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestOtherContextViewFollowsDirectoryLinks(t *testing.T) {
	root := t.TempDir()
	views := filepath.Join(root, "context-views")
	dir := filepath.Join(views, "current", "workspace")
	playground := filepath.Join(dir, "playground")
	sibling := filepath.Join(views, "other", "workspace")
	task := filepath.Join(root, "task-workspaces", "task")
	for _, path := range []string{playground, sibling, task} {
		if err := os.MkdirAll(path, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		name, target string
		other        bool
	}{
		{"shared-task", task, false},
		{"sibling", sibling, true},
		{"current", dir, false},
	} {
		link := filepath.Join(playground, tc.name)
		if err := createTestDirectoryLink(tc.target, link); err != nil {
			t.Fatal(err)
		}
		if got := OtherContextView(dir, filepath.Join(link, "new", "args.json")); got != tc.other {
			t.Errorf("link %s: other view = %t, want %t", tc.name, got, tc.other)
		}
	}
}

func TestContextViewWorkspaceBoundary(t *testing.T) {
	root := t.TempDir()
	views := filepath.Join(root, "context-views")
	dir := filepath.Join(views, "ab12", "workspace")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	wrong := filepath.Join(views, "other", "workspace", "new.json")
	for _, tc := range []struct {
		name, workspace, target string
		reject                  bool
	}{
		{"trailing separator", dir + string(filepath.Separator), wrong, true},
		{"missing workspace", dir, filepath.Join(filepath.Dir(dir), "new.json"), true},
		{"external", dir, filepath.Join(root, "external", "new.json"), false},
		{"current", dir, filepath.Join(dir, "new.json"), false},
	} {
		if got := OtherContextView(tc.workspace, tc.target); got != tc.reject {
			t.Errorf("%s: reject = %t, want %t", tc.name, got, tc.reject)
		}
	}
	// Compare against the actual volume, including case-sensitive macOS volumes.
	alias := filepath.Join(root, "Context-Views")
	_, err := os.Stat(alias)
	folded := err == nil
	if got := OtherContextView(dir, filepath.Join(alias, "other", "workspace", "new.json")); got != folded {
		t.Errorf("case variant of views root: reject = %t, want %t", got, folded)
	}
	if got := OtherContextView(dir, filepath.Join(views, "AB12", "workspace", "new.json")); got == folded {
		t.Errorf("case variant of workspace: reject = %t, want %t", got, !folded)
	}
}

func TestContextViewMissingLeafAfterTaskLinkParent(t *testing.T) {
	root := t.TempDir()
	views := filepath.Join(root, "context-views")
	dir := filepath.Join(views, "current", "workspace")
	task := filepath.Join(root, "task-workspaces", "task")
	other := filepath.Join(views, "other", "workspace")
	for _, path := range []string{dir, task, other} {
		if err := os.MkdirAll(path, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	link := filepath.Join(dir, "task")
	if err := createTestDirectoryLink(task, link); err != nil {
		t.Fatal(err)
	}
	// Keep the original order of the link and parent components.
	parent := link + string(filepath.Separator) + filepath.FromSlash("../../context-views/other/workspace")
	actual, err := os.Stat(parent)
	if err != nil && runtime.GOOS == "windows" {
		t.Skip("Windows resolves parent components before opening a junction")
	}
	expected, statErr := os.Stat(other)
	if err != nil || statErr != nil || !os.SameFile(actual, expected) {
		t.Fatalf("unexpected parent: %v, %v", err, statErr)
	}
	if !OtherContextView(dir, parent+string(filepath.Separator)+"new.json") {
		t.Fatal("allowed a missing file under another workspace")
	}
}

func TestContextWriteThroughMissingFileLinks(t *testing.T) {
	views := filepath.Join(t.TempDir(), "context-views")
	dir := filepath.Join(views, "current", "workspace")
	other := filepath.Join(views, "other", "workspace")
	for _, path := range []string{dir, other} {
		if err := os.MkdirAll(path, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		name, dest string
		deny       bool
	}{
		{"absolute", filepath.Join(other, "missing"), true},
		{"relative", filepath.FromSlash("../../other/workspace/missing"), true},
		{"chain", "relative", true},
		{"inside", "missing", false},
		{"loop", "loop", true},
	} {
		link := filepath.Join(dir, tc.name)
		if err := os.Symlink(tc.dest, link); err != nil {
			if runtime.GOOS == "windows" {
				t.Skipf("file symlink unavailable: %v", err)
			}
			t.Fatal(err)
		}
		if got := OtherContextView(dir, link); got != tc.deny {
			t.Errorf("%s: deny = %v, want %v", tc.name, got, tc.deny)
		}
	}
}
