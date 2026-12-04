//go:build !windows

package localmodels

func isTransientFileReadError(error) bool {
	return false
}
