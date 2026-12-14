//go:build !unix

package app

func privateTakeoverSocket(string) bool { return false }
