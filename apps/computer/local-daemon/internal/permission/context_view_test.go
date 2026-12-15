package permission

import (
	"os"
	"path/filepath"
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
