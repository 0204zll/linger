package mobilegateway

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"slices"
	"sync"
	"testing"
	"time"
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

func TestClassifyDirectAddresses(t *testing.T) {
	t.Parallel()

	lan, tailscale := classifyDirectAddresses([]string{
		"ws://192.168.1.20:39081",
		"ws://10.0.0.5:39081",
		"ws://192.168.1.20:39082",
		"ws://100.88.12.34:39081",
		"ws://100.64.0.1:39081",
		"ws://100.127.255.254:39081",
		"ws://100.63.255.255:39081",
		"ws://100.128.0.0:39081",
		"ws://8.8.8.8:39081",
		"ws://[fd7a:115c:a1e0::1]:39081",
		"not a url",
	})

	wantLAN := []string{"192.168.1.20", "10.0.0.5"}
	wantTailscale := []string{"100.88.12.34", "100.64.0.1", "100.127.255.254"}
	if !slices.Equal(lan, wantLAN) {
		t.Fatalf("lan = %v, want %v", lan, wantLAN)
	}
	if !slices.Equal(tailscale, wantTailscale) {
		t.Fatalf("tailscale = %v, want %v", tailscale, wantTailscale)
	}

	emptyLAN, emptyTailscale := classifyDirectAddresses(nil)
	if emptyLAN == nil || len(emptyLAN) != 0 || emptyTailscale == nil || len(emptyTailscale) != 0 {
		t.Fatalf("classifyDirectAddresses(nil) = (%#v, %#v), want non-nil empty slices", emptyLAN, emptyTailscale)
	}
}

func TestCheckRelayDialAddressEnforcesPublicOnly(t *testing.T) {
	t.Parallel()

	for _, addr := range []string{
		"127.0.0.1:7787",
		"[::1]:7787",
		"10.0.0.8:7787",
		"192.168.1.20:7787",
		"100.64.0.1:7787",
		"[::ffff:100.101.2.3]:7787",
	} {
		if err := checkRelayDialAddress(addr, true); !errors.Is(err, errRelayAddress) {
			t.Errorf("checkRelayDialAddress(%q, true) = %v, want errRelayAddress", addr, err)
		}
		if err := checkRelayDialAddress(addr, false); err != nil {
			t.Errorf("checkRelayDialAddress(%q, false) = %v, want nil", addr, err)
		}
	}
	for _, addr := range []string{"169.254.169.254:80", "0.0.0.0:7787", "224.0.0.1:7787"} {
		if err := checkRelayDialAddress(addr, false); !errors.Is(err, errRelayAddress) {
			t.Errorf("checkRelayDialAddress(%q, false) = %v, want errRelayAddress", addr, err)
		}
		if err := checkRelayDialAddress(addr, true); !errors.Is(err, errRelayAddress) {
			t.Errorf("checkRelayDialAddress(%q, true) = %v, want errRelayAddress", addr, err)
		}
	}
	if err := checkRelayDialAddress("120.26.232.218:7787", true); err != nil {
		t.Errorf("public address rejected: %v", err)
	}
}

func TestGatewaySetRelaysConcurrentWithShutdown(t *testing.T) {
	t.Parallel()

	key, err := NewStaticKey(make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	gw := New(Config{Key: key, ComputerName: "Test"}, http.NotFoundHandler(), nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ctx, cancel := context.WithCancel(context.Background())

	var runDone sync.WaitGroup
	runDone.Add(1)
	go func() {
		defer runDone.Done()
		gw.Run(ctx)
	}()

	stopWriters := make(chan struct{})
	var writers sync.WaitGroup
	writers.Add(1)
	go func() {
		defer writers.Done()
		for i := 0; ; i++ {
			select {
			case <-stopWriters:
				return
			default:
				if i%2 == 0 {
					gw.SetRelays([]Relay{{ID: "r1", URL: "ws://127.0.0.1:1", Label: "Closed"}})
				} else {
					gw.SetRelays(nil)
				}
			}
		}
	}()

	time.Sleep(15 * time.Millisecond)
	cancel()
	runDone.Wait()
	close(stopWriters)
	writers.Wait()
}
