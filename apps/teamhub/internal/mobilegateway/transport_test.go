package mobilegateway

import (
	"net"
	"slices"
	"testing"
)

func TestDirectURLsFromAddrs(t *testing.T) {
	t.Parallel()

	toIPNet := func(cidr string) net.Addr {
		t.Helper()
		ip, network, err := net.ParseCIDR(cidr)
		if err != nil {
			t.Fatalf("parse cidr %q: %v", cidr, err)
		}
		return &net.IPNet{IP: ip, Mask: network.Mask}
	}

	addrs := []net.Addr{
		toIPNet("127.0.0.1/8"),
		toIPNet("169.254.10.2/16"),
		toIPNet("100.63.255.255/32"),
		toIPNet("100.128.0.0/32"),
		toIPNet("100.88.12.34/32"),
		toIPNet("100.64.0.1/10"),
		toIPNet("100.127.255.254/10"),
		toIPNet("192.168.1.20/24"),
		toIPNet("10.0.0.5/8"),
		toIPNet("192.168.1.20/24"),
		toIPNet("8.8.8.8/32"),
		toIPNet("fd7a:115c:a1e0::1/128"),
		&net.TCPAddr{IP: net.ParseIP("192.168.1.99"), Port: 80},
	}

	got := directURLsFromAddrs(addrs, 39081)
	want := []string{
		"ws://192.168.1.20:39081",
		"ws://10.0.0.5:39081",
		"ws://100.88.12.34:39081",
		"ws://100.64.0.1:39081",
		"ws://100.127.255.254:39081",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("directURLsFromAddrs() = %v, want %v", got, want)
	}

	if empty := directURLsFromAddrs(nil, 39081); empty == nil || len(empty) != 0 {
		t.Fatalf("directURLsFromAddrs(nil) = %#v, want non-nil empty slice", empty)
	}
}
