package composio

import (
	"errors"
	"net/url"
)

// ValidateBaseURL rejects a Composio-compatible origin the client cannot
// join its endpoints onto: it must be an absolute http or https URL without
// credentials, query, or fragment. Empty is the Composio API and is valid.
func ValidateBaseURL(raw string) error {
	if raw == "" {
		return nil
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return errors.New("a Composio base URL must be an absolute http or https URL without credentials, query, or fragment")
	}
	return nil
}
