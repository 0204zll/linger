package netguard

import (
	"errors"
	"net/netip"
	"testing"
)

func TestClassifyHostBlocksMetadataAndDisallowedIPs(t *testing.T) {
	for _, tc := range []struct {
		host        string
		wantPrivate bool
		wantErr     error
	}{
		{host: "", wantErr: ErrEmptyHost},
		{host: "metadata.google.internal", wantErr: ErrMetadataHost},
		{host: "metadata.goog.", wantErr: ErrMetadataHost},
		{host: "instance-data.ec2.internal", wantErr: ErrMetadataHost},
		{host: "169.254.169.254", wantErr: ErrDisallowedIP},
		{host: "100.100.100.200", wantErr: ErrDisallowedIP},
		{host: "fd00:ec2::254", wantErr: ErrDisallowedIP},
		{host: "0.0.0.0", wantErr: ErrDisallowedIP},
		{host: "255.255.255.255", wantErr: ErrDisallowedIP},
		{host: "fe80::1", wantErr: ErrDisallowedIP},
		{host: "127.0.0.1", wantPrivate: true},
		{host: "::1", wantPrivate: true},
		{host: "100.88.1.5", wantPrivate: true},
		{host: "fd12:3456:789a::1", wantPrivate: true},
		{host: "mac-studio.local", wantPrivate: true},
		{host: "api.anthropic.com", wantPrivate: false},
		{host: "2001:db8::1", wantPrivate: false},
	} {
		private, err := ClassifyHost(tc.host)
		if !errors.Is(err, tc.wantErr) {
			t.Fatalf("ClassifyHost(%q) err = %v, want %v", tc.host, err, tc.wantErr)
		}
		if err == nil && private != tc.wantPrivate {
			t.Fatalf("ClassifyHost(%q) private = %v, want %v", tc.host, private, tc.wantPrivate)
		}
	}
}

func TestFilterDialAddrsHandlesDualStackAndPlainHTTP(t *testing.T) {
	allowed, err := FilterDialAddrs([]netip.Addr{
		netip.MustParseAddr("fe80::1"),
		netip.MustParseAddr("192.168.1.42"),
	}, true)
	if err != nil || len(allowed) != 1 || allowed[0] != netip.MustParseAddr("192.168.1.42") {
		t.Fatalf("dual-stack .local = (%v, %v), want [192.168.1.42]", allowed, err)
	}
	if _, err := FilterDialAddrs([]netip.Addr{netip.MustParseAddr("93.184.216.34")}, true); !errors.Is(err, ErrPlainHTTPPublic) {
		t.Fatalf("public IP with requirePrivate = %v, want ErrPlainHTTPPublic", err)
	}
	if _, err := FilterDialAddrs([]netip.Addr{netip.MustParseAddr("100.100.100.200")}, false); !errors.Is(err, ErrDisallowedIP) {
		t.Fatalf("Alibaba IMDS = %v, want ErrDisallowedIP", err)
	}
}

func TestPreferIPv4OrdersIPv4AheadOfIPv6PreservingOrder(t *testing.T) {
	input := []netip.Addr{
		netip.MustParseAddr("::1"),
		netip.MustParseAddr("2001:db8::1"),
		netip.MustParseAddr("127.0.0.1"),
		netip.MustParseAddr("10.0.0.2"),
	}
	got := preferIPv4(input)
	want := []netip.Addr{
		netip.MustParseAddr("127.0.0.1"),
		netip.MustParseAddr("10.0.0.2"),
		netip.MustParseAddr("::1"),
		netip.MustParseAddr("2001:db8::1"),
	}
	if len(got) != len(want) {
		t.Fatalf("preferIPv4 len = %d, want %d", len(got), len(want))
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("preferIPv4[%d] = %s, want %s (all=%v)", i, got[i], want[i], got)
		}
	}
}
