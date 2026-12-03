package account

import (
	"errors"
	"strings"
	"testing"
)

func TestValidateLoginEmail(t *testing.T) {
	for _, tc := range []struct {
		name  string
		input string
		want  string
		err   error
	}{
		{"normalizes case and spaces", "  Alice.Lin@Example.COM ", "alice.lin@example.com", nil},
		{"subdomain and plus tag", "yunhe+work@sub.company.io", "yunhe+work@sub.company.io", nil},
		{"empty", "", "", ErrInvalidEmail},
		{"missing at", "not-an-email", "", ErrInvalidEmail},
		{"missing tld dot", "alice@localhost", "", ErrInvalidEmail},
		{"leading dot domain", "alice@.example.com", "", ErrInvalidEmail},
		{"trailing dot domain", "alice@example.com.", "", ErrInvalidEmail},
		{"consecutive dots domain", "alice@example..com", "", ErrInvalidEmail},
		{"quoted space in local part", `"alice lin"@example.com`, "", ErrInvalidEmail},
		{"local part too long", strings.Repeat("a", maxEmailLocalPart+1) + "@example.com", "", ErrInvalidEmail},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := ValidateLoginEmail(tc.input)
			if !errors.Is(err, tc.err) {
				t.Fatalf("ValidateLoginEmail(%q) err=%v want=%v", tc.input, err, tc.err)
			}
			if got != tc.want {
				t.Fatalf("ValidateLoginEmail(%q)=%q want=%q", tc.input, got, tc.want)
			}
		})
	}
}
