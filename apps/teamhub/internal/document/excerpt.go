package document

import (
	"bytes"
	"path"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/text"
	"golang.org/x/net/html"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/htmltext"
)

const (
	// ExcerptMaxReadBytes bounds how many bytes of a published text file are
	// inspected when deriving a short preview snippet.
	ExcerptMaxReadBytes = 4096
	// ExcerptMaxRunes bounds the stored excerpt length so every card keeps a
	// compact two-line preview and stays within the 240-char database check.
	ExcerptMaxRunes = 160
)

var (
	markdownLinkPattern  = regexp.MustCompile(`!?\[([^\]]*)\]\([^)]*\)`)
	orderedListPattern   = regexp.MustCompile(`^\d+[.)]\s+`)
	excerptableExtension = map[string]bool{
		".c": true, ".cc": true, ".cfg": true, ".conf": true, ".cpp": true,
		".css": true, ".csv": true, ".go": true, ".h": true, ".hpp": true,
		".htm": true, ".html": true, ".ini": true, ".java": true, ".js": true,
		".json": true, ".jsx": true, ".kt": true, ".log": true, ".markdown": true,
		".md": true, ".mdx": true, ".mjs": true, ".py": true, ".rb": true,
		".rs": true, ".sh": true, ".sql": true, ".swift": true, ".toml": true,
		".ts": true, ".tsx": true, ".tsv": true, ".txt": true, ".xml": true,
		".yaml": true, ".yml": true,
	}
)

// IsExcerptableText reports whether mediaType or filename represents UTF-8 text
// worth reading a bounded prefix from for folder card previews.
func IsExcerptableText(mediaType, filename string) bool {
	baseType := strings.ToLower(strings.TrimSpace(strings.SplitN(mediaType, ";", 2)[0]))
	if strings.HasPrefix(baseType, "text/") {
		return true
	}
	switch baseType {
	case "application/json", "application/ld+json", "application/xml",
		"application/yaml", "application/x-yaml", "application/toml",
		"application/javascript", "application/typescript", "application/sql":
		return true
	}
	return excerptableExtension[strings.ToLower(path.Ext(filename))]
}

// ExtractTextExcerpt builds a single-line plain-text summary (at most
// ExcerptMaxRunes runes) from a bounded prefix of a text or Markdown file.
// Binary payloads or non-text media types return an empty string.
func ExtractTextExcerpt(mediaType, filename string, prefix []byte) string {
	if len(prefix) == 0 || !IsExcerptableText(mediaType, filename) {
		return ""
	}
	if len(prefix) > ExcerptMaxReadBytes {
		prefix = prefix[:ExcerptMaxReadBytes]
	}
	if bytes.IndexByte(prefix, 0) >= 0 {
		return ""
	}
	// Trim trailing incomplete UTF-8 sequence caused by LimitReader cutoffs.
	prefix = trimIncompleteUTF8Tail(prefix)
	if !utf8.Valid(prefix) {
		return ""
	}
	text := strings.TrimPrefix(string(prefix), "\uFEFF")
	text = strings.ReplaceAll(text, "\r\n", "\n")
	text = strings.ReplaceAll(text, "\r", "\n")
	text = stripYAMLFrontmatter(text)

	ext := strings.ToLower(path.Ext(filename))
	isHTML := ext == ".html" || ext == ".htm" || strings.HasPrefix(strings.ToLower(mediaType), "text/html")
	if isHTML {
		return SanitizeExcerpt(htmlExcerptText(text))
	}
	stem := normalizeCompareToken(strings.TrimSuffix(path.Base(filename), path.Ext(filename)))

	var parts []string
	totalRunes := 0
	for line := range strings.SplitSeq(withoutFencedCode(text), "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || isRuleLine(trimmed) {
			continue
		}
		cleaned := cleanMarkdownLine(trimmed)
		if cleaned == "" {
			continue
		}
		// Skip a leading heading that merely repeats the filename stem.
		if len(parts) == 0 && strings.HasPrefix(trimmed, "#") && normalizeCompareToken(cleaned) == stem {
			continue
		}
		parts = append(parts, cleaned)
		totalRunes += utf8.RuneCountInString(cleaned) + 1
		if totalRunes > ExcerptMaxRunes+32 {
			break
		}
	}
	return SanitizeExcerpt(strings.Join(parts, " "))
}

// SanitizeExcerpt collapses whitespace, strips control runes, and truncates to
// ExcerptMaxRunes with a trailing ellipsis.
func SanitizeExcerpt(raw string) string {
	if raw == "" || !utf8.ValidString(raw) {
		return ""
	}
	var b strings.Builder
	lastSpace := true
	for _, r := range raw {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			if !lastSpace {
				b.WriteByte(' ')
				lastSpace = true
			}
			continue
		}
		b.WriteRune(r)
		lastSpace = false
	}
	collapsed := strings.TrimSpace(b.String())
	if utf8.RuneCountInString(collapsed) <= ExcerptMaxRunes {
		return collapsed
	}
	runes := []rune(collapsed)
	return strings.TrimRightFunc(string(runes[:ExcerptMaxRunes-1]), unicode.IsSpace) + "\u2026"
}

// Let the Document parser decide which lines belong to fenced code. List
// markers and block quotes change where indentation starts, and an unclosed
// fence can end with its container before the end of the preview.
func withoutFencedCode(raw string) string {
	if !strings.Contains(raw, "```") && !strings.Contains(raw, "~~~") {
		return raw
	}
	root := markdown.Parser().Parse(text.NewReader([]byte(raw)))
	var out strings.Builder
	next := 0
	// Keep original lines for the existing heading, list and inline cleanup.
	// Multiple table cells can point into the same source line.
	emitLine := func(pos int) {
		if pos < next {
			return
		}
		start := strings.LastIndexByte(raw[:pos], '\n') + 1
		line, _, _ := strings.Cut(raw[start:], "\n")
		out.WriteString(line)
		out.WriteByte('\n')
		next = start + len(line) + 1
	}
	_ = ast.Walk(root, func(n ast.Node, entering bool) (ast.WalkStatus, error) {
		if !entering || n.Type() != ast.TypeBlock || n.Kind() == ast.KindFencedCodeBlock {
			return ast.WalkContinue, nil
		}
		for i := 0; i < n.Lines().Len(); i++ {
			emitLine(n.Lines().At(i).Start)
		}
		// Goldmark stores the closing line separately, including any trailing prose.
		if block, ok := n.(*ast.HTMLBlock); ok && block.HasClosure() {
			emitLine(block.ClosureLine.Start)
		}
		return ast.WalkContinue, nil
	})
	return out.String()
}

func htmlExcerptText(text string) string {
	// Parse only the bounded preview prefix. Text nodes already have entities decoded.
	doc, err := html.Parse(strings.NewReader(text))
	if err != nil {
		return ""
	}
	var out strings.Builder
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		if n.Type == html.TextNode {
			out.WriteString(n.Data)
			return
		}
		if n.Type != html.ElementNode && n.Type != html.DocumentNode {
			return
		}
		if htmltext.Hidden(n) {
			return
		}
		switch n.Data {
		// Fallback elements can expose raw markup as a single text node.
		case "head", "script", "style", "template", "noscript", "iframe", "noembed", "noframes", "title":
			return
		case "p", "div", "br", "hr", "li", "ul", "ol", "dl", "dt", "dd", "table", "td", "th", "tr", "caption",
			"h1", "h2", "h3", "h4", "h5", "h6", "section", "article", "main", "header", "footer", "blockquote", "pre",
			"address", "aside", "figure", "figcaption", "nav", "details", "summary", "form", "fieldset", "legend":
			out.WriteByte(' ')
			defer out.WriteByte(' ')
		}
		for child := n.FirstChild; child != nil; child = child.NextSibling {
			walk(child)
		}
	}
	walk(doc)
	return out.String()
}

func trimIncompleteUTF8Tail(data []byte) []byte {
	for i := 1; i <= 3 && len(data)-i >= 0; i++ {
		tail := data[len(data)-i:]
		if utf8.Valid(tail) {
			return data
		}
		if utf8.RuneStart(tail[0]) && !utf8.FullRune(tail) {
			return data[:len(data)-i]
		}
	}
	return data
}

func stripYAMLFrontmatter(text string) string {
	if !strings.HasPrefix(text, "---\n") {
		return text
	}
	rest := text[4:]
	idx := strings.Index(rest, "\n---\n")
	if idx < 0 {
		if strings.HasSuffix(rest, "\n---") {
			return ""
		}
		return text
	}
	return rest[idx+5:]
}

func isRuleLine(trimmed string) bool {
	if len(trimmed) < 3 {
		return false
	}
	for _, r := range trimmed {
		if r != '-' && r != '*' && r != '_' && r != '=' && r != ' ' {
			return false
		}
	}
	return true
}

func cleanMarkdownLine(line string) string {
	s := strings.TrimLeft(line, "#> \t")
	if strings.HasPrefix(s, "- [ ] ") || strings.HasPrefix(s, "- [x] ") || strings.HasPrefix(s, "- [X] ") {
		s = s[6:]
	} else if strings.HasPrefix(s, "- ") || strings.HasPrefix(s, "* ") || strings.HasPrefix(s, "+ ") {
		s = s[2:]
	} else {
		s = orderedListPattern.ReplaceAllString(s, "")
	}
	s = markdownLinkPattern.ReplaceAllString(s, "$1")
	s = strings.NewReplacer("**", "", "__", "", "~~", "", "`", "").Replace(s)
	return strings.TrimSpace(s)
}

func normalizeCompareToken(s string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(s) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			b.WriteRune(r)
		}
	}
	return b.String()
}
