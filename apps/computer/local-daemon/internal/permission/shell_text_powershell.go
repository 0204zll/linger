package permission

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

// PowerShellHeredocMessage refuses a PowerShell command that passes a POSIX
// heredoc to teamhub.
const PowerShellHeredocMessage = "Not run: PowerShell does not support POSIX heredocs (<<'EOF'). Pipe a PowerShell single-quoted here-string instead (@' on its own line, the text, then '@ at column 0 | teamhub ... --file -)."

// PowerShellDollarMessage refuses a PowerShell command whose double quotes,
// double-quoted here-strings, or bare words would expand a numeric dollar
// amount or leave a stray backslash before $ in teamhub text.
const PowerShellDollarMessage = "Not run: PowerShell would rewrite this teamhub command's text before teamhub reads it. " +
	"In double quotes, double-quoted here-strings (@\"...\"@), or bare words, PowerShell expands $<digits> (such as $6 in \"$6.4M\") to empty, " +
	"and backslash is not an escape character (so \"\\$28,080\" arrives as \"\\,080\"). " +
	"Use single quotes ('ARR is $6.4M') for short literal text, or pass multi-line text on stdin with a single-quoted here-string:\n" +
	"@'\nThe quote is $180/store.\n'@ | teamhub message send --file -\n" +
	"Or write a UTF-8 file with the write tool and pass its path."

// PowerShell51QuotesMessage refuses a Windows PowerShell 5.1 command that
// passes embedded double quotes in native teamhub arguments.
const PowerShell51QuotesMessage = "Not run: Windows PowerShell 5.1 strips embedded double quotes from native command arguments, corrupting inline JSON and quoted text. Assigning JSON to a PowerShell variable (such as $q or @args) and passing it to an inline flag is corrupted the same way. Pass JSON or quoted text via the command's --*-file - flag using a PowerShell single-quoted here-string (@' on its own line, the content, then '@ at column 0 | teamhub ... --questions-file - / --message-file - / --file -), or write a UTF-8 file with the write tool (do not use PowerShell '>' or Set-Content without -Encoding utf8) and pass its path."

var (
	psPosixHeredocPattern    = regexp.MustCompile("^<<-?[ \t]*['\"]?[A-Za-z_][A-Za-z0-9_]*['\"]?")
	psVarNamePattern         = regexp.MustCompile(`^\$[A-Za-z_][A-Za-z0-9_:]*$`)
	psVarAssignTokenPattern  = regexp.MustCompile(`^\$[A-Za-z_][A-Za-z0-9_:]*=$`)
	psVarAssignPrefixPattern = regexp.MustCompile(`^\$[A-Za-z_][A-Za-z0-9_:]*=`)
	psEnvAssignPattern       = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*=`)
	psPrefixKeywords         = map[string]bool{
		"if": true, "then": true, "else": true, "elif": true,
		"do": true, "while": true, "until": true, "!": true,
		"time": true, "exec": true, "nohup": true,
	}
)

type psTokenKind uint8

const (
	psTokenBare psTokenKind = iota
	psTokenQuoted
)

type psToken struct {
	text                      string
	kind                      psTokenKind
	doubleQuoteSpans          int
	hasBackslashQuoteBoundary bool
	hasEscapedBareQuote       bool
}

type psDoubleQuote struct {
	text            string
	hasEscapedQuote bool
}

type psSegment struct {
	pipelineID         int
	tokens             []psToken
	singleQuotes       []string
	doubleQuotes       []psDoubleQuote
	hasCorruptedDollar bool
}

// PowerShellTextProblem reports a refusal reason when a PowerShell command
// passes a POSIX heredoc to teamhub, would expand numeric dollar amounts or
// bash-escaped \$ in double quotes / double-quoted here-strings / bare words
// fed to teamhub (on all PowerShell versions), or when powerShell51 is true,
// passes embedded double quotes in native teamhub arguments that Windows
// PowerShell 5.1 strips before teamhub reads them. Clean commands return "".
func PowerShellTextProblem(command string, powerShell51 bool) string {
	if !strings.Contains(strings.ToLower(command), "teamhub") ||
		(!strings.Contains(command, "<<") && !strings.Contains(command, "$") && (!powerShell51 || !strings.Contains(command, `"`))) {
		return ""
	}
	segments, hasUnquotedHeredoc := scanPowerShellSegments(command)
	var teamHubSegments []psSegment
	teamHubPipelines := map[int]bool{}
	for _, segment := range segments {
		if hasPowerShellTeamHubInvocation(segment.tokens) {
			teamHubSegments = append(teamHubSegments, segment)
			teamHubPipelines[segment.pipelineID] = true
		}
	}
	if len(teamHubSegments) == 0 {
		return ""
	}
	if hasUnquotedHeredoc {
		return PowerShellHeredocMessage
	}
	for _, segment := range segments {
		if teamHubPipelines[segment.pipelineID] && segment.hasCorruptedDollar {
			return PowerShellDollarMessage
		}
	}
	if !powerShell51 {
		return ""
	}
	for _, segment := range teamHubSegments {
		for _, text := range segment.singleQuotes {
			if strings.Contains(text, `"`) {
				return PowerShell51QuotesMessage
			}
		}
		for _, item := range segment.doubleQuotes {
			if item.hasEscapedQuote {
				return PowerShell51QuotesMessage
			}
		}
		for _, token := range segment.tokens {
			if token.doubleQuoteSpans > 1 || token.hasBackslashQuoteBoundary || token.hasEscapedBareQuote {
				return PowerShell51QuotesMessage
			}
		}
	}
	return ""
}

func isPowerShellTeamHubWord(word string) bool {
	trimmed := strings.TrimRight(word, `/\`)
	if trimmed == "" {
		return false
	}
	if idx := strings.LastIndexAny(trimmed, `/\`); idx >= 0 {
		trimmed = trimmed[idx+1:]
	}
	return isBarePowerShellTeamHub(trimmed)
}

func isPSBoundaryByte(b byte) bool {
	return b == ' ' || b == '\t' || b == '\r' || b == '\n' || strings.IndexByte(";|&)+,}", b) >= 0
}

func skipPSHereString(script string, start int) (int, bool) {
	if start+2 > len(script) || script[start] != '@' || (script[start+1] != '\'' && script[start+1] != '"') {
		return -1, false
	}
	doubleQuoted := script[start+1] == '"'
	closing := string([]byte{script[start+1], '@'})
	pos := start + 2
	for pos < len(script) && (script[pos] == ' ' || script[pos] == '\t' || script[pos] == '\r') {
		pos++
	}
	if pos >= len(script) || script[pos] != '\n' {
		return -1, false
	}
	pos++
	bodyStart := pos
	for pos < len(script) {
		if strings.HasPrefix(script[pos:], closing) {
			body := script[bodyStart:pos]
			return pos + 2, doubleQuoted && hasPowerShellCorruptedDollar(body)
		}
		nl := strings.IndexByte(script[pos:], '\n')
		if nl < 0 {
			body := script[bodyStart:]
			return len(script), doubleQuoted && hasPowerShellCorruptedDollar(body)
		}
		pos += nl + 1
	}
	return len(script), doubleQuoted && hasPowerShellCorruptedDollar(script[bodyStart:])
}

func isASCIIByteDigit(b byte) bool {
	return b >= '0' && b <= '9'
}

func isPSDollarFollowByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_' || b == '{' || b == '('
}

// isPowerShellCorruptedDollarAt reports whether s[i] (which must be '$') is an
// unescaped numeric dollar expansion (such as $6 in "$6.4M") or a bash-escaped
// \$ sequence that PowerShell does not treat as an escape.
func isPowerShellCorruptedDollarAt(s string, i int) bool {
	if i+1 >= len(s) {
		return false
	}
	next := s[i+1]
	if isASCIIByteDigit(next) {
		return true
	}
	if i > 0 && s[i-1] == '\\' && (i < 2 || s[i-2] != ':') && isPSDollarFollowByte(next) {
		return true
	}
	return false
}

// hasPowerShellCorruptedDollar scans the body of a double-quoted PowerShell
// string or double-quoted here-string, respecting backtick escapes and $(...)
// subexpressions.
func hasPowerShellCorruptedDollar(body string) bool {
	for i := 0; i < len(body); i++ {
		if body[i] == '`' && i+1 < len(body) {
			_, size := utf8.DecodeRuneInString(body[i+1:])
			i += size
			continue
		}
		if strings.HasPrefix(body[i:], "$(") {
			if isPowerShellCorruptedDollarAt(body, i) {
				return true
			}
			i = skipPSSubexpression(body, i) - 1
			continue
		}
		if body[i] == '$' && isPowerShellCorruptedDollarAt(body, i) {
			return true
		}
	}
	return false
}

func skipPSSubexpression(script string, start int) int {
	i := start + 2
	depth := 1
	for i < len(script) && depth > 0 {
		ch := script[i]
		if ch == '\'' {
			i++
			for i < len(script) {
				if script[i] == '\'' {
					if i+1 < len(script) && script[i+1] == '\'' {
						i += 2
						continue
					}
					i++
					break
				}
				i++
			}
			continue
		}
		if ch == '"' {
			i++
			for i < len(script) {
				if script[i] == '`' && i+1 < len(script) {
					_, size := utf8.DecodeRuneInString(script[i+1:])
					i += 1 + size
					continue
				}
				if strings.HasPrefix(script[i:], "$(") {
					i = skipPSSubexpression(script, i)
					continue
				}
				if script[i] == '"' {
					if i+1 < len(script) && script[i+1] == '"' {
						i += 2
						continue
					}
					i++
					break
				}
				i++
			}
			continue
		}
		if ch == '`' && i+1 < len(script) {
			_, size := utf8.DecodeRuneInString(script[i+1:])
			i += 1 + size
			continue
		}
		switch ch {
		case '(':
			depth++
		case ')':
			depth--
		}
		i++
	}
	return i
}

func scanPowerShellSegments(script string) ([]psSegment, bool) {
	var segments []psSegment
	hasUnquotedHeredoc := false
	pipelineID := 0
	current := psSegment{pipelineID: pipelineID}
	var tokenText strings.Builder
	tokenKind := psTokenBare
	tokenDoubleQuoteSpans := 0
	tokenHasBackslashQuoteBoundary := false
	tokenHasEscapedBareQuote := false
	inToken := false
	afterPipe := false
	scriptBlockDepth := 0
	literalBraceDepth := 0

	flushToken := func() {
		if !inToken {
			return
		}
		current.tokens = append(current.tokens, psToken{
			text:                      tokenText.String(),
			kind:                      tokenKind,
			doubleQuoteSpans:          tokenDoubleQuoteSpans,
			hasBackslashQuoteBoundary: tokenHasBackslashQuoteBoundary,
			hasEscapedBareQuote:       tokenHasEscapedBareQuote,
		})
		tokenText.Reset()
		tokenKind = psTokenBare
		tokenDoubleQuoteSpans = 0
		tokenHasBackslashQuoteBoundary = false
		tokenHasEscapedBareQuote = false
		inToken = false
	}
	pushBareToken := func(text string) {
		flushToken()
		current.tokens = append(current.tokens, psToken{
			text: text,
			kind: psTokenBare,
		})
	}
	flushSegment := func(endPipeline bool) {
		flushToken()
		literalBraceDepth = 0
		if len(current.tokens) > 0 || len(current.singleQuotes) > 0 || len(current.doubleQuotes) > 0 || current.hasCorruptedDollar {
			segments = append(segments, current)
		}
		if endPipeline {
			pipelineID++
		}
		current = psSegment{pipelineID: pipelineID}
	}

	for i := 0; i < len(script); i++ {
		ch := script[i]
		if ch == ' ' || ch == '\t' || ch == '\r' {
			flushToken()
			continue
		}
		if (!inToken || strings.HasSuffix(tokenText.String(), "=") || strings.HasSuffix(tokenText.String(), ",")) &&
			(strings.HasPrefix(script[i:], "@'") || strings.HasPrefix(script[i:], `@"`)) {
			if end, corruptedDollar := skipPSHereString(script, i); end >= 0 {
				flushToken()
				afterPipe = false
				if corruptedDollar {
					current.hasCorruptedDollar = true
				}
				i = end - 1
				continue
			}
		}
		if ch == '#' && !inToken {
			nl := strings.IndexByte(script[i:], '\n')
			if nl < 0 {
				break
			}
			i += nl - 1
			continue
		}
		if ch == '`' {
			if strings.HasPrefix(script[i+1:], "\r\n") {
				flushToken()
				i += 2
				continue
			}
			if i+1 < len(script) && script[i+1] == '\n' {
				flushToken()
				i++
				continue
			}
			if i+1 < len(script) {
				r, size := utf8.DecodeRuneInString(script[i+1:])
				if r == '"' {
					tokenHasEscapedBareQuote = true
				}
				tokenText.WriteRune(r)
				inToken = true
				afterPipe = false
				i += size
				continue
			}
		}
		if ch == '\n' {
			// PowerShell allows a newline directly after a pipe operator to
			// continue the same pipeline on the next line.
			flushSegment(!afterPipe)
			continue
		}
		if ch == ';' || ch == '|' {
			if ch == '|' && i+1 < len(script) && (script[i+1] == '|' || script[i+1] == '&') {
				endPipeline := script[i+1] == '|'
				flushSegment(endPipeline)
				afterPipe = !endPipeline
				i++
			} else {
				flushSegment(ch == ';')
				afterPipe = ch == '|'
			}
			continue
		}
		afterPipe = false
		if ch == '{' {
			if !inToken && !hasPowerShellTeamHubInvocation(current.tokens) {
				flushSegment(true)
				scriptBlockDepth++
				continue
			}
			literalBraceDepth++
			tokenText.WriteByte(ch)
			inToken = true
			continue
		}
		if ch == '}' {
			if literalBraceDepth > 0 {
				literalBraceDepth--
				tokenText.WriteByte(ch)
				inToken = true
				continue
			}
			if scriptBlockDepth > 0 {
				scriptBlockDepth--
				flushSegment(true)
				continue
			}
			tokenText.WriteByte(ch)
			inToken = true
			continue
		}
		if strings.HasPrefix(script[i:], "$(") {
			if isPowerShellCorruptedDollarAt(script, i) {
				current.hasCorruptedDollar = true
			}
			pushBareToken("$(")
			i++
			continue
		}
		if ch == '(' || ch == ')' || ch == '+' {
			pushBareToken(string(ch))
			continue
		}
		if ch == '=' && inToken && tokenKind == psTokenBare && psVarNamePattern.MatchString(tokenText.String()) {
			tokenText.WriteByte('=')
			flushToken()
			continue
		}
		if ch == '&' {
			if i+1 < len(script) && script[i+1] == '&' {
				flushSegment(true)
				i++
				continue
			}
			// In PowerShell, bare '&' is the call operator (for example & teamhub ...).
			pushBareToken("&")
			continue
		}
		if strings.HasPrefix(script[i:], "<<") && !strings.HasPrefix(script[i:], "<<<") {
			flushToken()
			if loc := psPosixHeredocPattern.FindStringIndex(script[i:]); loc != nil {
				hasUnquotedHeredoc = true
				i += loc[1] - 1
				continue
			}
			i++
			continue
		}
		if ch == '\'' {
			var inner strings.Builder
			i++
			for i < len(script) {
				if script[i] == '\'' {
					if i+1 < len(script) && script[i+1] == '\'' {
						inner.WriteByte('\'')
						i += 2
						continue
					}
					break
				}
				inner.WriteByte(script[i])
				i++
			}
			innerText := inner.String()
			current.singleQuotes = append(current.singleQuotes, innerText)
			tokenText.WriteString(innerText)
			if !inToken {
				tokenKind = psTokenQuoted
			}
			inToken = true
			continue
		}
		if ch == '"' {
			if inToken && strings.HasSuffix(tokenText.String(), `\`) {
				tokenHasBackslashQuoteBoundary = true
			}
			var inner strings.Builder
			hasEscapedQuote := false
			hasCorruptedDollar := false
			i++
			for i < len(script) {
				if script[i] == '`' && i+1 < len(script) {
					r, size := utf8.DecodeRuneInString(script[i+1:])
					if r == '"' {
						hasEscapedQuote = true
					}
					inner.WriteRune(r)
					i += 1 + size
					continue
				}
				if strings.HasPrefix(script[i:], "$(") {
					if isPowerShellCorruptedDollarAt(script, i) {
						hasCorruptedDollar = true
					}
					subEnd := skipPSSubexpression(script, i)
					inner.WriteString(script[i:subEnd])
					i = subEnd
					continue
				}
				if script[i] == '$' && isPowerShellCorruptedDollarAt(script, i) {
					hasCorruptedDollar = true
				}
				if script[i] == '"' {
					if i+1 < len(script) && script[i+1] == '"' {
						hasEscapedQuote = true
						inner.WriteByte('"')
						i += 2
						continue
					}
					break
				}
				inner.WriteByte(script[i])
				i++
			}
			innerText := inner.String()
			current.doubleQuotes = append(current.doubleQuotes, psDoubleQuote{
				text:            innerText,
				hasEscapedQuote: hasEscapedQuote,
			})
			if hasCorruptedDollar {
				current.hasCorruptedDollar = true
			}
			tokenDoubleQuoteSpans++
			if i < len(script) && script[i] == '"' &&
				strings.HasSuffix(innerText, `\`) &&
				i+1 < len(script) && !isPSBoundaryByte(script[i+1]) {
				tokenHasBackslashQuoteBoundary = true
			}
			tokenText.WriteString(innerText)
			if !inToken {
				tokenKind = psTokenQuoted
			}
			inToken = true
			continue
		}
		if ch == '$' && isPowerShellCorruptedDollarAt(script, i) {
			current.hasCorruptedDollar = true
		}
		tokenText.WriteByte(ch)
		inToken = true
	}
	flushSegment(true)
	return segments, hasUnquotedHeredoc
}

func hasPowerShellTeamHubInvocation(tokens []psToken) bool {
	i := 0
	sawCallOperator := false
	for i < len(tokens) {
		token := tokens[i]
		if token.kind == psTokenBare {
			if token.text == "&" || token.text == "." {
				sawCallOperator = true
				i++
				continue
			}
			if token.text == "(" || token.text == "$(" ||
				psPrefixKeywords[token.text] ||
				psEnvAssignPattern.MatchString(token.text) ||
				psVarAssignTokenPattern.MatchString(token.text) {
				i++
				continue
			}
			if psVarNamePattern.MatchString(token.text) &&
				i+1 < len(tokens) && tokens[i+1].kind == psTokenBare && tokens[i+1].text == "=" {
				i += 2
				continue
			}
		}
		break
	}
	if i >= len(tokens) {
		return false
	}
	target := tokens[i]
	if target.kind != psTokenBare && !sawCallOperator {
		return false
	}
	candidate := psVarAssignPrefixPattern.ReplaceAllString(target.text, "")
	candidate = strings.TrimPrefix(candidate, "$(")
	candidate = strings.TrimPrefix(candidate, "(")
	return isPowerShellTeamHubWord(candidate)
}
