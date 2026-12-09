package native

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

// MinimumVersions is the product compatibility policy per Runtime kind. Each
// minimum is the first release with every capability the Daemon uses, so no
// adapter branches on a Runtime's version. The localmodels kit that installs
// the managed Runtimes reuses one only at or above its own baseline, which
// must not sit below these.
var MinimumVersions = map[string]string{
	// The first release that echoes a steer's clientUserMessageId; it also
	// has direct tool calls, the PermissionRequest and PreToolUse hooks,
	// agents.enabled, --disable goals, tool_output_token_limit and
	// thread_unload_delay_secs.
	"codex": "0.166.0",
	// The first release with the permission-review control protocol.
	"claude": "2.1.282",
	"pi":     "1.2.0",
	// The first release whose ACP server was verified to offer model and
	// thinking-level options and the system prompt append.
	"antigravity": "1.5.12",
}

var (
	errNoVersion       = errors.New("Runtime did not report a recognizable version")
	errVersionOverflow = errors.New("Runtime version component exceeds numeric range")
)

// VersionTooOldError is shown to users as RUNTIME_INCOMPATIBLE.
type VersionTooOldError struct {
	Runtime  string
	Found    string
	Required string
}

func (e *VersionTooOldError) Error() string {
	return fmt.Sprintf("%s version %s is below minimum %s", e.Runtime, e.Found, e.Required)
}

type versionNumber [3]uint64

func (v versionNumber) less(other versionNumber) bool {
	for i := range v {
		if v[i] != other[i] {
			return v[i] < other[i]
		}
	}
	return false
}

// versionToken finds the first X.Y.Z in text. A "v" right before it belongs
// to the token; anything after the third part does not.
func versionToken(text string) (string, versionNumber, error) {
	i := 0
	for i < len(text) {
		if !isDigit(text[i]) {
			i++
			continue
		}
		start := i
		var number versionNumber
		matched := true
		for part := 0; part < 3; part++ {
			if part > 0 {
				if i >= len(text) || text[i] != '.' || i+1 >= len(text) || !isDigit(text[i+1]) {
					matched = false
					break
				}
				i++
			}
			digitsStart := i
			for i < len(text) && isDigit(text[i]) {
				i++
			}
			value, err := strconv.ParseUint(text[digitsStart:i], 10, 64)
			if err != nil {
				return "", versionNumber{}, errVersionOverflow
			}
			number[part] = value
		}
		if !matched {
			continue
		}
		if start > 0 && text[start-1] == 'v' {
			start--
		}
		return text[start:i], number, nil
	}
	return "", versionNumber{}, errNoVersion
}

func isDigit(c byte) bool { return c >= '0' && c <= '9' }

// versionAtLeast reports whether observed carries a version at or above
// minimum. An unrecognizable observed version is never at least anything.
func versionAtLeast(observed, minimum string) bool {
	_, have, err := versionToken(observed)
	if err != nil {
		return false
	}
	_, want, err := versionToken(minimum)
	return err == nil && !have.less(want)
}

// CompareVersions compares the first recognizable X.Y.Z version in left and
// right, including SemVer 2.0 pre-release identifiers (e.g. -alpha.14 >
// -alpha.2, and any pre-release precedes the same release number). ok is false
// when either input carries no recognizable version.
func CompareVersions(left, right string) (int, bool) {
	leftToken, leftNum, err := versionToken(left)
	if err != nil {
		return 0, false
	}
	rightToken, rightNum, err := versionToken(right)
	if err != nil {
		return 0, false
	}
	if leftNum.less(rightNum) {
		return -1, true
	}
	if rightNum.less(leftNum) {
		return 1, true
	}
	leftPre := prereleaseSuffix(left, leftToken)
	rightPre := prereleaseSuffix(right, rightToken)
	if leftPre == "" && rightPre == "" {
		return 0, true
	}
	if leftPre != "" && rightPre == "" {
		return -1, true
	}
	if leftPre == "" && rightPre != "" {
		return 1, true
	}
	return comparePrerelease(leftPre, rightPre), true
}

func prereleaseSuffix(raw, token string) string {
	idx := strings.Index(raw, token)
	if idx < 0 {
		return ""
	}
	rest := raw[idx+len(token):]
	if !strings.HasPrefix(rest, "-") {
		return ""
	}
	rest = rest[1:]
	end := 0
	for end < len(rest) {
		c := rest[end]
		if (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '.' || c == '-' {
			end++
			continue
		}
		break
	}
	return rest[:end]
}

func comparePrerelease(left, right string) int {
	leftParts := strings.Split(left, ".")
	rightParts := strings.Split(right, ".")
	limit := min(len(leftParts), len(rightParts))
	for i := 0; i < limit; i++ {
		l, r := leftParts[i], rightParts[i]
		if l == r {
			continue
		}
		lNum, lErr := strconv.ParseUint(l, 10, 64)
		rNum, rErr := strconv.ParseUint(r, 10, 64)
		switch {
		case lErr == nil && rErr == nil:
			if lNum < rNum {
				return -1
			}
			return 1
		case lErr == nil:
			return -1
		case rErr == nil:
			return 1
		default:
			return strings.Compare(l, r)
		}
	}
	if len(leftParts) < len(rightParts) {
		return -1
	}
	if len(leftParts) > len(rightParts) {
		return 1
	}
	return 0
}

// VersionNewer reports whether candidate carries a strictly higher recognizable
// version than current.
func VersionNewer(candidate, current string) bool {
	cmp, ok := CompareVersions(candidate, current)
	return ok && cmp > 0
}

// RequireVersion enforces MinimumVersions. A parse failure is returned as
// is and is never reported as too old.
func RequireVersion(kind, observed string) error {
	minimum, ok := MinimumVersions[kind]
	if !ok {
		return nil
	}
	token, have, err := versionToken(observed)
	if err != nil {
		return err
	}
	_, want, err := versionToken(minimum)
	if err != nil {
		return err
	}
	// A pre-release precedes its release, so 0.166.0-alpha.2 may lack what
	// the 0.166.0 minimum stands for.
	rest := observed[strings.Index(observed, token)+len(token):]
	if have.less(want) || (have == want && strings.HasPrefix(rest, "-")) {
		return &VersionTooOldError{Runtime: kind, Found: observed, Required: minimum}
	}
	return nil
}

var versionProbePipeBudget = 2 * time.Second

// versionProbeBudget bounds one ProbeVersion call; tests lower it.
var versionProbeBudget = 10 * time.Second

// ProbeVersion runs the CLI with --version and returns the first stdout line
// that carries a recognizable version, trimmed. Every process it started is
// gone when it returns.
func ProbeVersion(ctx context.Context, inv Invocation) (string, error) {
	probeCtx, cancel := context.WithTimeout(ctx, versionProbeBudget)
	defer cancel()
	cmd := ownedCommand(probeCtx, inv, "--version")
	cmd.WaitDelay = versionProbePipeBudget
	stdout, err := runOutput(probeCtx, cmd)
	version, recognized := versionLine(string(stdout))
	if err != nil {
		// A descendant that keeps the pipe open after a complete answer only
		// delays the run; the answer itself stands.
		if errors.Is(err, exec.ErrWaitDelay) && recognized && probeCtx.Err() == nil {
			return version, nil
		}
		return "", fmt.Errorf("Runtime version probe failed: %w", ExplainExecError(err))
	}
	if version == "" {
		return "", errors.New("Runtime version probe returned no output")
	}
	return version, nil
}

// versionLine picks the first line with a recognizable version, or the
// whole trimmed output when none has one.
func versionLine(output string) (string, bool) {
	for line := range strings.SplitSeq(output, "\n") {
		if _, _, err := versionToken(line); err == nil {
			return strings.TrimSpace(line), true
		}
	}
	return strings.TrimSpace(output), false
}
