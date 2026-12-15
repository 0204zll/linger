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
	for _, path := range []string{filepath.Join(dir, "playground"), task, other} {
		if err := os.MkdirAll(path, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	link := filepath.Join(dir, "playground", "task")
	if err := createTestDirectoryLink(task, link); err != nil {
		t.Fatal(err)
	}
	t.Run("relative link inside task", func(t *testing.T) {
		dest := filepath.FromSlash("../../context-views/other/workspace/new.json")
		if err := os.Symlink(dest, filepath.Join(task, "pending")); err != nil {
			if runtime.GOOS == "windows" {
				t.Skipf("file symlink unavailable: %v", err)
			}
			t.Fatal(err)
		}
		if !OtherContextView(dir, filepath.Join(link, "pending")) {
			t.Error("resolved a relative link against the logical task path")
		}
	})
	// A writer that cleans first reaches playground/alias. Resolving the
	// task link first would reach the ordinary task-workspaces/alias.
	if err := createTestDirectoryLink(other, filepath.Join(dir, "playground", "alias")); err != nil {
		t.Fatal(err)
	}
	mixed := link + filepath.FromSlash("/../alias/new.json")
	if !OtherContextView(dir, mixed) {
		t.Error("missed alias after cleaning the task path")
	}
	// Keep the original order of the link and parent components.
	parent := link + string(filepath.Separator) + filepath.FromSlash("../../context-views/other/workspace")
	if !inContextDir(dir, parent) {
		t.Fatal("test must reach physical resolution")
	}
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
	if err := createTestDirectoryLink(other, filepath.Join(dir, "alias")); err != nil {
		t.Fatal(err)
	}
	raw := dir + filepath.FromSlash("/missing-dir/../alias/new.txt")
	if !OtherContextView(dir, raw) {
		t.Error("missed link after missing component")
	}
	if OtherContextView(dir, dir+filepath.FromSlash("/missing-dir/../new.txt")) {
		t.Error("rejected ordinary local file")
	}
	external := filepath.Join(filepath.Dir(views), "loop")
	if err := os.Symlink("loop", external); err == nil && OtherContextView(dir, external) {
		t.Error("classified an unrelated external cycle as a managed view")
	} else if err != nil && runtime.GOOS != "windows" {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, dest string
		deny       bool
	}{
		{"absolute", filepath.Join(other, "missing"), true},
		{"relative", filepath.FromSlash("../../other/workspace/missing"), true},
		{"chain", "relative", true},
		{"pending", filepath.FromSlash("missing-dir/../alias/new.txt"), true},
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
