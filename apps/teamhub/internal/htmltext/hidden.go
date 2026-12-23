// Package htmltext shares visibility rules for plain-text HTML extraction.
package htmltext

import (
	"regexp"
	"strings"

	"golang.org/x/net/html"
)

// A semicolon inside a CSS comment or quoted value is not a declaration boundary.
// Only comments and escaped line breaks can continue across CSS lines.
var styleLiteral = regexp.MustCompile(`(?s:/\*.*?(?:\*/|$))|"(?:\\(?s:\r\n|.)|[^"\\\r\n\f])*(?:"|[\r\n\f]|$)|'(?:\\(?s:\r\n|.)|[^'\\\r\n\f])*(?:'|[\r\n\f]|$)`)

// Hidden reports explicit hiding on an element without evaluating stylesheets.
func Hidden(node *html.Node) bool {
	for _, attr := range node.Attr {
		if attr.Key == "hidden" || (attr.Key == "style" && hidesText(attr.Val)) {
			return true
		}
	}
	return false
}

func hidesText(style string) bool {
	style = styleLiteral.ReplaceAllStringFunc(style, func(token string) string {
		if token[0] == '/' {
			// Separate tokens so no/**/ne cannot become the keyword none.
			return " "
		}
		return `""`
	})
	for declaration := range strings.SplitSeq(strings.ToLower(style), ";") {
		name, value, ok := strings.Cut(declaration, ":")
		if !ok {
			continue
		}
		name = strings.TrimSpace(name)
		if plain, priority, found := strings.Cut(value, "!"); found && strings.TrimSpace(priority) == "important" {
			value = plain
		}
		value = strings.TrimSpace(value)
		if (name == "display" && value == "none") || (name == "visibility" && value == "hidden") || (name == "mso-hide" && value == "all") {
			return true
		}
	}
	return false
}
