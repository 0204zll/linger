//go:build !unix

package localtools

func processMissing(int) bool {
	return false
}
