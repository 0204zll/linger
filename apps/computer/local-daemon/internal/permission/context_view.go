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
	workspace = filepath.Clean(finalpath.TrimExtendedPrefix(filepath.FromSlash(workspace)))
	target = finalpath.TrimExtendedPrefix(filepath.FromSlash(target))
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
	return resolved == "" || (inContextDir(resolvedViews, resolved) && !inContextDir(resolvedWorkspace, resolved))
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

// An empty result means the link chain could not be verified.
func resolveWriteTarget(target string) string {
	prefix := target
	for links := 0; links < 40; {
		info, err := os.Lstat(prefix)
		if err != nil {
			// Split without cleaning. After a Task link, ".." belongs to the
			// destination, even when the final file does not exist yet.
			parent, _ := filepath.Split(prefix)
			if len(parent) <= len(filepath.VolumeName(prefix))+1 {
				return target
			}
			prefix = parent[:len(parent)-1]
			continue
		}
		if resolved, err := finalpath.Resolve(prefix); err == nil {
			return filepath.Join(resolved, target[len(prefix):])
		}
		// A dangling link still redirects a write that creates its target.
		if info.Mode()&os.ModeSymlink == 0 {
			return ""
		}
		dest, err := os.Readlink(prefix)
		if err != nil {
			return ""
		}
		dest = finalpath.TrimExtendedPrefix(dest)
		if !filepath.IsAbs(dest) {
			parent, _ := filepath.Split(prefix)
			dest = parent + dest
		}
		target = dest + target[len(prefix):]
		prefix = target
		links++
	}
	return ""
}
