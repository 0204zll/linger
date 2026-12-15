package permission

import "path/filepath"

// OtherContextView reports a target in the managed views tree outside the
// running Context's view. External paths still follow ordinary permission review.
func OtherContextView(workspace, target string) bool {
	view := filepath.Dir(workspace)
	views := filepath.Dir(view)
	if filepath.Base(workspace) != "workspace" || filepath.Base(views) != "context-views" || target == "" {
		return false
	}
	if !filepath.IsAbs(target) {
		target = filepath.Join(workspace, target)
	}
	// Check the spelling even when a sibling is missing or links elsewhere.
	// Also catch aliases into a sibling through an existing parent directory.
	return lexicallyWithin(views, target) && !lexicallyWithin(view, target) ||
		withinWorkspace(views, target) && !withinWorkspace(view, target)
}
