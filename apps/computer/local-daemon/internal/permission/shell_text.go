package permission

import (
	"encoding/json"
	"fmt"
	"io"
	"path"
	"runtime"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

// ShellTextMessage refuses a TeamHub command whose text the shell would
// rewrite before the CLI reads it.
const ShellTextMessage = "Not run: the shell would change this teamhub command's text before teamhub reads it. " +
	"In double quotes, an unquoted heredoc, or a bare word, $1 to $9 become empty, so \"$180\" arrives as \"80\", " +
	"and text in backticks runs as a command. Pass the text on stdin through the command's --file - " +
	"(or --requirement-file -, --message-file -, --prompt-file -) with a quoted heredoc, which keeps every character:\n" +
	"teamhub message send --file - <<'EOF'\nThe quote is $180/store; run `npm test` first.\nEOF\n" +
	"Put a short value such as a title in single quotes instead."

// WindowsGitBashRootFindMessage refuses a Windows Git Bash find invocation
// that targets / or /proc, which traverses MSYS2 /proc/registry and can hang.
const WindowsGitBashRootFindMessage = "Searching / or /proc with find in Windows Git Bash traverses MSYS2 /proc/registry and can hang. Use find . or search an explicit workspace subdirectory."

// ShellTextRewritten reports whether a POSIX shell command runs teamhub with
// text the shell rewrites before teamhub reads it: a positional parameter,
// such as the $1 of "$180", or a backquoted command, in an argument, a
// heredoc or here-string of the command, or in a pipeline stage that feeds
// it. An Agent's shell has no positional parameters and means backquoted
// text as Markdown, so either is a mistake there. Inside a function the
// parameters are its arguments, so functions are not checked. A command the
// parser cannot read is not judged.
func ShellTextRewritten(command string) bool {
	if !strings.Contains(strings.ToLower(command), "teamhub") || !strings.ContainsAny(command, "$`") {
		return false
	}
	file, err := syntax.NewParser(syntax.Variant(syntax.LangBash)).Parse(strings.NewReader(command), "")
	if err != nil {
		return false
	}
	rewritten := false
	syntax.Walk(file, func(node syntax.Node) bool {
		switch node := node.(type) {
		case *syntax.FuncDecl:
			return false
		case *syntax.BinaryCmd:
			if node.Op == syntax.Pipe || node.Op == syntax.PipeAll {
				stages := pipelineStages(node, nil)
				for _, stage := range stages {
					if runsTeamHub(stage) {
						for _, each := range stages {
							rewritten = rewritten || stageRewritten(each)
						}
						break
					}
				}
			}
		case *syntax.Stmt:
			rewritten = rewritten || runsTeamHub(node) && stageRewritten(node)
		}
		return !rewritten
	})
	return rewritten
}

// pipelineStages lists the statements of a pipeline in order.
func pipelineStages(command *syntax.BinaryCmd, stages []*syntax.Stmt) []*syntax.Stmt {
	for _, side := range []*syntax.Stmt{command.X, command.Y} {
		if inner, ok := side.Cmd.(*syntax.BinaryCmd); ok && (inner.Op == syntax.Pipe || inner.Op == syntax.PipeAll) {
			stages = pipelineStages(inner, stages)
		} else {
			stages = append(stages, side)
		}
	}
	return stages
}

func runsTeamHub(stmt *syntax.Stmt) bool {
	call, ok := stmt.Cmd.(*syntax.CallExpr)
	if !ok || len(call.Args) == 0 {
		return false
	}
	base := path.Base(strings.ReplaceAll(call.Args[0].Lit(), `\`, "/"))
	return isBarePowerShellTeamHub(base)
}

// stageRewritten reports a rewrite in a simple command's arguments or in the
// heredocs and here-strings that feed it.
func stageRewritten(stmt *syntax.Stmt) bool {
	call, ok := stmt.Cmd.(*syntax.CallExpr)
	if !ok {
		return false
	}
	nodes := make([]syntax.Node, 0, len(call.Args)+len(stmt.Redirs))
	for _, arg := range call.Args[1:] {
		nodes = append(nodes, arg)
	}
	for _, redirect := range stmt.Redirs {
		if redirect.Hdoc != nil {
			nodes = append(nodes, redirect.Hdoc)
		} else if redirect.Op == syntax.WordHdoc {
			nodes = append(nodes, redirect.Word)
		}
	}
	rewritten := false
	for _, node := range nodes {
		syntax.Walk(node, func(node syntax.Node) bool {
			switch node := node.(type) {
			case *syntax.ParamExp:
				rewritten = rewritten || node.Param != nil && positional(node.Param.Value)
			case *syntax.CmdSubst:
				rewritten = rewritten || node.Backquotes
			}
			return !rewritten
		})
	}
	return rewritten
}

func positional(name string) bool {
	return name != "" && strings.Trim(name, "0123456789") == ""
}

// WindowsGitBashRootFind reports whether a Bash command invokes find (or
// find.exe) with a literal starting path that resolves to / or /proc (such as
// /, //, \ , /., /.., /proc, or ///proc/registry). In Windows Git Bash (MSYS2),
// those searches descend into MSYS2's virtual /proc/registry filesystem and can
// hang indefinitely. Words containing parameter or command substitutions (such
// as $(pwd)/ or "$PWD"/proc) are not treated as literal root paths. A command
// the parser cannot read is not judged.
func WindowsGitBashRootFind(command string) bool {
	if !strings.Contains(strings.ToLower(command), "find") || !strings.ContainsAny(command, `/\`) {
		return false
	}
	normalized := strings.ReplaceAll(command, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	file, err := syntax.NewParser(syntax.Variant(syntax.LangBash)).Parse(strings.NewReader(normalized), "")
	if err != nil {
		return false
	}
	found := false
	syntax.Walk(file, func(node syntax.Node) bool {
		if call, ok := node.(*syntax.CallExpr); ok && isRootFindCall(call) {
			found = true
		}
		return !found
	})
	return found
}

func isRootFindCall(call *syntax.CallExpr) bool {
	if call == nil || len(call.Args) == 0 {
		return false
	}
	args := call.Args
	i := 0
	for i < len(args) {
		word, ok := literalBashWord(args[i])
		if !ok {
			return false
		}
		switch word {
		case "command":
			i++
			for i < len(args) {
				opt, ok := literalBashWord(args[i])
				if !ok {
					return false
				}
				if opt == "--" {
					i++
					break
				}
				if !strings.HasPrefix(opt, "-") || opt == "-" {
					break
				}
				// command -v / -V queries a command instead of running it.
				if strings.ContainsAny(opt[1:], "vV") {
					return false
				}
				i++
			}
		case "exec":
			i++
			for i < len(args) {
				opt, ok := literalBashWord(args[i])
				if !ok {
					return false
				}
				if opt == "--" {
					i++
					break
				}
				if !strings.HasPrefix(opt, "-") || opt == "-" {
					break
				}
				flags := opt[1:]
				if idx := strings.IndexByte(flags, 'a'); idx >= 0 {
					if idx == len(flags)-1 {
						i += 2
					} else {
						i++
					}
					continue
				}
				i++
			}
		case "nohup":
			i++
			if i < len(args) {
				if opt, ok := literalBashWord(args[i]); ok && opt == "--" {
					i++
				}
			}
		case "env":
			i++
			for i < len(args) {
				opt, ok := literalBashWord(args[i])
				if !ok {
					if hasEnvOptionValuePrefix(opt) {
						i++
						continue
					}
					break
				}
				if opt == "--" {
					i++
					break
				}
				if opt == "-" {
					i++
					continue
				}
				if strings.HasPrefix(opt, "--") {
					switch opt {
					case "--unset", "--chdir", "--argv0", "--split-string":
						i += 2
					default:
						i++
					}
					continue
				}
				if strings.HasPrefix(opt, "-") && len(opt) > 1 {
					flags := opt[1:]
					consumedNext := false
					for idx := 0; idx < len(flags); idx++ {
						switch flags[idx] {
						case 'u', 'C', 'S', 'P', 'a':
							if idx == len(flags)-1 {
								consumedNext = true
							}
							idx = len(flags)
						}
					}
					if consumedNext {
						i += 2
					} else {
						i++
					}
					continue
				}
				break
			}
			for i < len(args) && isEnvAssignArg(args[i]) {
				i++
			}
		default:
			goto checkFind
		}
	}
checkFind:
	if i >= len(args) {
		return false
	}
	prog, ok := literalBashWord(args[i])
	if !ok || !isFindProgram(prog) {
		return false
	}
	i++
	for i < len(args) {
		opt, ok := literalBashWord(args[i])
		if !ok {
			break
		}
		if opt == "-D" {
			i += 2
		} else if isFindPrePathOption(opt) {
			i++
		} else {
			break
		}
	}
	if i < len(args) {
		if opt, ok := literalBashWord(args[i]); ok && opt == "--" {
			i++
		}
	}
	for ; i < len(args); i++ {
		arg, ok := literalBashWord(args[i])
		if !ok {
			continue
		}
		if strings.HasPrefix(arg, "-") || arg == "!" || arg == "(" || arg == "," {
			break
		}
		if isWindowsGitBashRootFindPath(arg) {
			return true
		}
	}
	return false
}

func isFindProgram(word string) bool {
	if word == "" || strings.HasSuffix(word, "/") || strings.HasSuffix(word, `\`) {
		return false
	}
	base := path.Base(strings.ReplaceAll(word, `\`, "/"))
	return strings.EqualFold(base, "find") || strings.EqualFold(base, "find.exe")
}

func isFindPrePathOption(opt string) bool {
	switch opt {
	case "-H", "-L", "-P", "-O0", "-O1", "-O2", "-O3":
		return true
	}
	return len(opt) > 2 && strings.HasPrefix(opt, "-D")
}

func isWindowsGitBashRootFindPath(raw string) bool {
	if raw == "" {
		return false
	}
	slashed := strings.ReplaceAll(raw, `\`, "/")
	if !strings.HasPrefix(slashed, "/") {
		return false
	}
	cleaned := path.Clean(slashed)
	return cleaned == "/" || cleaned == "/proc" || strings.HasPrefix(cleaned, "/proc/")
}

func hasEnvOptionValuePrefix(prefix string) bool {
	for _, flag := range []string{"--unset=", "--chdir=", "--argv0=", "--split-string="} {
		if strings.HasPrefix(prefix, flag) {
			return true
		}
	}
	return len(prefix) >= 2 && prefix[0] == '-' && prefix[1] != '-' && strings.ContainsAny(prefix[1:], "uCSPa")
}

func isEnvAssignArg(word *syntax.Word) bool {
	prefix, _ := literalBashWord(word)
	eq := strings.IndexByte(prefix, '=')
	if eq <= 0 {
		return false
	}
	name := prefix[:eq]
	for idx := 0; idx < len(name); idx++ {
		c := name[idx]
		isLetter := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_'
		isDigit := c >= '0' && c <= '9'
		if idx == 0 && !isLetter || idx > 0 && !isLetter && !isDigit {
			return false
		}
	}
	return true
}

// literalBashWord evaluates word to its static string value and reports
// whether the entire word is literal. When word contains a dynamic expansion
// (such as $VAR, $(...), or backticks), it returns the static literal prefix
// before that expansion and false.
func literalBashWord(word *syntax.Word) (string, bool) {
	if word == nil {
		return "", false
	}
	var b strings.Builder
	for _, part := range word.Parts {
		switch p := part.(type) {
		case *syntax.Lit:
			writeUnescapedBashLit(&b, p.Value, false)
		case *syntax.SglQuoted:
			if p.Dollar {
				return b.String(), false
			}
			b.WriteString(p.Value)
		case *syntax.DblQuoted:
			for _, inner := range p.Parts {
				lit, ok := inner.(*syntax.Lit)
				if !ok {
					return b.String(), false
				}
				writeUnescapedBashLit(&b, lit.Value, true)
			}
		default:
			return b.String(), false
		}
	}
	return b.String(), true
}

func writeUnescapedBashLit(b *strings.Builder, s string, doubleQuoted bool) {
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+1 < len(s) {
			next := s[i+1]
			if next == '\n' {
				i++
				continue
			}
			if !doubleQuoted || strings.IndexByte("\"$`\\", next) >= 0 {
				b.WriteByte(next)
				i++
				continue
			}
		}
		b.WriteByte(s[i])
	}
}

// ShellTextHook is the shell-text-hook command, Codex's PreToolUse hook for
// shell commands and the check behind the Pi extension for both POSIX bash and
// Windows PowerShell calls. It reads the hook input on stdin and refuses a
// corrupted TeamHub command (or, on Windows, a Git Bash root/proc find) by
// exiting 2 with the reason on stderr. Any other input passes.
func ShellTextHook(stdin io.Reader, stderr io.Writer) int {
	return shellTextHookForOS(runtime.GOOS, stdin, stderr)
}

func shellTextHookForOS(goos string, stdin io.Reader, stderr io.Writer) int {
	var input struct {
		ToolName     string `json:"tool_name"`
		PowerShell51 bool   `json:"powershell_51"`
		ToolInput    struct {
			Command string `json:"command"`
		} `json:"tool_input"`
	}
	if json.NewDecoder(io.LimitReader(stdin, maxHookEventBytes)).Decode(&input) != nil {
		return 0
	}
	if strings.EqualFold(input.ToolName, "powershell") {
		if msg := PowerShellTextProblem(input.ToolInput.Command, input.PowerShell51); msg != "" {
			_, _ = fmt.Fprintln(stderr, msg)
			return 2
		}
		return 0
	}
	if goos == "windows" && (input.ToolName == "" || strings.EqualFold(input.ToolName, "bash")) && WindowsGitBashRootFind(input.ToolInput.Command) {
		_, _ = fmt.Fprintln(stderr, WindowsGitBashRootFindMessage)
		return 2
	}
	if ShellTextRewritten(input.ToolInput.Command) {
		_, _ = fmt.Fprintln(stderr, ShellTextMessage)
		return 2
	}
	return 0
}

// ShellTextHookTimeout is Codex's limit, in seconds, for one shell-text-hook
// run. Codex runs the shell command when the hook times out.
const ShellTextHookTimeout = 10

// CodexShellTextHooks is the Codex PreToolUse configuration that runs the
// Daemon's own executable as shell-text-hook for every shell command.
func CodexShellTextHooks(daemonExecutable string) []any {
	return []any{map[string]any{"matcher": "^Bash$", "hooks": []any{map[string]any{
		"type":    "command",
		"command": shellQuote(daemonExecutable) + " shell-text-hook",
		"timeout": ShellTextHookTimeout,
	}}}}
}
