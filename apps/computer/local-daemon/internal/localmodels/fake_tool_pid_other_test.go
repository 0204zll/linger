//go:build !unix

package localmodels

func fakePIDAliveFallback(int) (alive, known bool) {
	return false, false
}
