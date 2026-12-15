package permission

import (
	"os"
	"path/filepath"
	"runtime"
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
	// Native writers may clean the argument before opening it. A parent
	// component after a link has different meanings in those two orders.
	outside := func(path string) bool {
		resolved := resolveWriteTarget(path)
		if resolved == "" {
			// Keep unresolved links in managed views closed. An unrelated
			// external loop belongs to the native writer's error handling.
			return inContextDir(views, path) || inContextDir(resolvedViews, path)
		}
		return inContextDir(resolvedViews, resolved) && !inContextDir(resolvedWorkspace, resolved)
	}
	clean := filepath.Clean(target)
	return outside(target) || (clean != target && outside(clean))
}

// ResolveWorkspaceDir returns the physical working directory when it exists
// inside the given workspace. An empty result forbids a relative rewrite.
func ResolveWorkspaceDir(workspace, dir string) string {
	workspace = finalpath.TrimExtendedPrefix(filepath.FromSlash(workspace))
	dir = finalpath.TrimExtendedPrefix(filepath.FromSlash(dir))
	if !filepath.IsAbs(workspace) || !filepath.IsAbs(dir) {
		return ""
	}
	root, err := finalpath.Resolve(workspace)
	if err != nil {
		return ""
	}
	resolved, err := finalpath.Resolve(dir)
	if err != nil || !inContextDir(root, resolved) {
		return ""
	}
	if info, err := os.Stat(resolved); err != nil || !info.IsDir() {
		return ""
	}
	return resolved
}

func inContextDir(root, target string) bool {
	if lexicallyWithin(root, target) {
		return true
	}
	// macOS may preserve the caller's case. Windows link targets can use
	// 8.3 names even when the handle reports the long name. Confirm aliases
	// by directory identity without following the final link itself.
	left, err := os.Lstat(root)
	if err != nil {
		return false
	}
	for dir := filepath.Clean(target); ; dir = filepath.Dir(dir) {
		if runtime.GOOS == "windows" || strings.EqualFold(root, dir) {
			if right, err := os.Lstat(dir); err == nil && os.SameFile(left, right) {
				return true
			}
		}
		if filepath.Dir(dir) == dir {
			return false
		}
	}
}

// Walk in filesystem order, including through a missing component followed by
// "..". A relative link starts at its physical parent, even inside a junction.
func resolveWriteTarget(target string) string {
	const sep = string(filepath.Separator)
	volume := filepath.VolumeName(target)
	dir, rest := volume+sep, target[len(volume):]
	links := 0
	for rest != "" {
		var part string
		part, rest, _ = strings.Cut(rest, sep)
		switch part {
		case "", ".":
			continue
		case "..":
			dir = filepath.Dir(dir)
			continue
		}
		next := filepath.Join(dir, part)
		info, err := os.Lstat(next)
		if err != nil || info.Mode()&(os.ModeSymlink|os.ModeIrregular) == 0 {
			if os.IsNotExist(err) && !strings.Contains(rest, "..") {
				return filepath.Join(next, rest)
			}
			dir = next
			continue
		}
		dest, err := os.Readlink(next)
		if err != nil {
			// A Windows reparse point need not be a name surrogate.
			if info.Mode()&os.ModeSymlink == 0 {
				dir = next
				continue
			}
			return ""
		}
		links++
		if links > 40 {
			return ""
		}
		dest = finalpath.TrimExtendedPrefix(filepath.FromSlash(dest))
		if filepath.IsAbs(dest) {
			volume = filepath.VolumeName(dest)
			dir, dest = volume+sep, dest[len(volume):]
		} else if filepath.VolumeName(dest) != "" {
			// A drive-relative target depends on a per-drive working directory.
			return ""
		} else if strings.HasPrefix(dest, sep) {
			// A root-relative Windows target keeps the link's volume.
			dir = volume + sep
		}
		rest = dest + sep + rest
	}
	return dir
}
