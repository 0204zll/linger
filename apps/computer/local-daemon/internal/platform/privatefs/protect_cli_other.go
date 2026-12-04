//go:build !windows

package privatefs

func protectDirsForCLI(_ []string) any {
	return nil
}
