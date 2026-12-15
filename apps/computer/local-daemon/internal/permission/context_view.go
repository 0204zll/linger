package permission

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/finalpath"
)

// OtherContextView reports writes inside the managed views tree but outside the
// running workspace. External paths still follow ordinary permission review.
func OtherContextView(workspace, target string) bool {
	workspace = filepath.Clean(workspace)
	views := filepath.Dir(filepath.Dir(workspace))
	if filepath.Base(workspace) != "workspace" || filepath.Base(views) != "context-views" || !filepath.IsAbs(target) {
		return false
	}
	// Check the spelling even when a sibling is missing or links elsewhere.
	if inContextDir(views, target) && !inContextDir(workspace, target) {
		return true
	}
	// Shared Task links may legitimately resolve outside the managed tree.
	resolvedViews, err := finalpath.Resolve(views)
	if err != nil {
		return false
	}
	resolvedWorkspace, err := finalpath.Resolve(workspace)
	if err != nil {
		return false
	}
	resolved := resolveWriteTarget(target)
	return inContextDir(resolvedViews, resolved) && !inContextDir(resolvedWorkspace, resolved)
}

func inContextDir(root, target string) bool {
	if lexicallyWithin(root, target) {
		return true
	}
	// EvalSymlinks preserves the caller's case on macOS. Confirm aliases
	// against the actual volume without folding distinct directories.
	for dir := filepath.Clean(target); ; dir = filepath.Dir(dir) {
		if strings.EqualFold(root, dir) {
			left, err := os.Lstat(root)
			right, otherErr := os.Lstat(dir)
			return err == nil && otherErr == nil && os.SameFile(left, right)
		}
		if filepath.Dir(dir) == dir {
			return false
		}
	}
}

func resolveWriteTarget(target string) string {
	// Split without cleaning. A parent component after a Task link refers
	// to the link destination's parent, even when the new leaf is missing.
	for prefix := target; ; {
		if _, err := os.Lstat(prefix); err == nil {
			if resolved, err := finalpath.Resolve(prefix); err == nil {
				return filepath.Join(resolved, target[len(prefix):])
			}
		}
		parent, _ := filepath.Split(prefix)
		if len(parent) <= len(filepath.VolumeName(prefix))+1 {
			return target
		}
		prefix = parent[:len(parent)-1]
	}
}
