//go:build windows

package privatefs

func protectDirsForCLI(paths []string) any {
	for _, p := range paths {
		if failure := ValidateOrRepair(p, "directory", true); failure != nil {
			return failure
		}
	}
	return nil
}
