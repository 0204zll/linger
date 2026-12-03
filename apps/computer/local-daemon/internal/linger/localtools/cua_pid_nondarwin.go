//go:build !darwin

package localtools

func darwinPIDStart(int) (string, bool) {
	return "", false
}
