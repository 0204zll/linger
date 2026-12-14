package provider

import (
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

// commandBase returns the filename of a POSIX or Windows command path.
func commandBase(word string) string {
	word = strings.TrimRight(word, `/\`)
	if slash := strings.LastIndexAny(word, `/\`); slash >= 0 {
		return word[slash+1:]
	}
	return word
}

// isTeamHubProgram reports whether word invokes the TeamHub CLI on POSIX or Windows.
func isTeamHubProgram(word string) bool {
	base := commandBase(word)
	return strings.EqualFold(base, "teamhub") ||
		strings.EqualFold(base, "teamhub.cmd") ||
		strings.EqualFold(base, "teamhub.exe")
}

// scriptStepsFor names the steps of a shell script for the Room status line,
// the same for every Runtime's shell tool: each command of its lists, a
// pipeline by its first stage, without navigation, output shaping, or the
// commands that only supply an argument. Unrecognized commands are left out.
func scriptStepsFor(script string, powerShell bool) []step {
	commands := simpleCommandsFor(script, powerShell)
	if waitsForReplies(commands) {
		return []step{{kind: native.ActivityMessageRead, id: "wait_replies", text: "Waiting for replies"}}
	}
	var steps []step
	for _, command := range commands {
		teamhub := isTeamHubProgram(command.words[0])
		if command.nested || command.filter && !teamhub {
			continue
		}
		if next, ok := commandStep(command); ok {
			steps = appendStep(steps, next)
		}
	}
	return steps
}

// waitsForReplies is reading messages after a sleep, as Agents poll for the
// replies of the members they asked.
func waitsForReplies(commands []shellCommand) bool {
	slept := slices.ContainsFunc(commands, func(command shellCommand) bool {
		return filepath.Base(command.words[0]) == "sleep"
	})
	return slept && slices.ContainsFunc(commands, func(command shellCommand) bool {
		if !isTeamHubProgram(command.words[0]) {
			return false
		}
		path := teamhubPath(command.words[1:])
		return len(path) > 1 && path[0] == "message" && !messageSends[path[1]]
	})
}

// scaffolding commands move around, print, or shape output; they are never
// what a script is for.
var scaffolding = map[string]bool{
	"cd": true, "pushd": true, "popd": true, "echo": true, "printf": true, "export": true, "unset": true,
	"set": true, "source": true, ".": true, "true": true, "false": true, ":": true, "which": true,
	"command": true, "type": true, "hash": true, "wc": true, "sort": true, "uniq": true, "cut": true,
	"tr": true, "xargs": true, "pwd": true, "printenv": true, "test": true, "[": true,
	"[[": true, "local": true, "declare": true, "return": true, "exit": true, "mkdir": true, "sleep": true,
	"read": true, "shift": true, "trap": true, "wait": true, "clear": true, "basename": true,
	"dirname": true, "realpath": true, "readlink": true, "seq": true, "yes": true, "tee": true,
	"whoami": true, "done": true, "fi": true, "esac": true, "}": true,
	// Loop and function headers.
	"for": true, "select": true, "case": true, "function": true,
}

// wrappers run the command after their own options and assignments.
var wrappers = map[string]bool{"sudo": true, "nice": true, "timeout": true, "stdbuf": true, "caffeinate": true, "env": true}

// commandPhrases are the programs a fixed phrase describes.
var commandPhrases = func() map[string]step {
	phrases := map[string]step{}
	for _, group := range []struct {
		step     step
		programs []string
	}{
		{step{kind: native.ActivityCommand, id: "run_script", text: "Running a script"}, []string{"python", "python3", "node", "deno", "ruby", "perl", "php", "Rscript", "tsx", "ts-node"}},
		{step{kind: native.ActivityCommand, id: "run_tests", text: "Running tests"}, []string{"pytest", "vitest", "jest", "mocha", "playwright", "phpunit"}},
		{step{kind: native.ActivityCommand, id: "check_code", text: "Checking code"}, []string{"tsc", "eslint", "prettier", "ruff", "black", "mypy", "pyright", "gofmt", "golangci-lint", "shellcheck"}},
		{step{kind: native.ActivityCommand, id: "install_deps", text: "Installing dependencies"}, []string{"pip", "pip3", "brew", "apt", "apt-get", "conda"}},
		{step{kind: native.ActivityCommand, id: "manage_containers", text: "Managing containers"}, []string{"docker", "docker-compose", "podman", "kubectl", "helm"}},
		{step{kind: native.ActivityCommand, id: "query_database", text: "Querying a database"}, []string{"psql", "mysql", "sqlite3", "redis-cli", "mongosh", "duckdb"}},
		{step{kind: native.ActivityCommand, id: "work_on_server", text: "Working on a server"}, []string{"ssh"}},
		{step{kind: native.ActivityCommand, id: "copy_files", text: "Copying files"}, []string{"scp", "rsync"}},
		{step{kind: native.ActivityFileChange, id: "organize_files", text: "Organizing files"}, []string{"cp", "mv", "rm", "rmdir", "ln", "touch", "chmod", "chown"}},
		{step{kind: native.ActivityCommand, id: "convert_files", text: "Converting files"}, []string{"pandoc", "soffice", "libreoffice", "iconv", "pdftotext", "textutil", "markitdown"}},
		{step{kind: native.ActivityCommand, id: "process_media", text: "Processing media"}, []string{"ffmpeg", "ffprobe", "convert", "magick", "sips", "exiftool"}},
		{step{kind: native.ActivityCommand, id: "process_data", text: "Processing data"}, []string{"jq", "yq", "awk", "gawk"}},
		{step{kind: native.ActivityCommand, id: "archive_files", text: "Archiving files"}, []string{"tar", "zip", "gzip", "7z"}},
		{step{kind: native.ActivityCommand, id: "unpack_files", text: "Unpacking files"}, []string{"unzip", "gunzip"}},
		{step{kind: native.ActivityCommand, id: "use_lark", text: "Using Lark"}, []string{"lark-cli"}},
		{step{kind: native.ActivityCommand, id: "use_github", text: "Using GitHub"}, []string{"gh"}},
		{step{kind: native.ActivityCommand, id: "use_gitlab", text: "Using GitLab"}, []string{"glab"}},
		{step{kind: native.ActivityCommand, id: "use_aws", text: "Using AWS"}, []string{"aws"}},
		{step{kind: native.ActivityCommand, id: "use_gcloud", text: "Using Google Cloud"}, []string{"gcloud"}},
		{step{kind: native.ActivityCommand, id: "check_time", text: "Checking the time"}, []string{"date", "cal"}},
		{step{kind: native.ActivityCommand, id: "open_file", text: "Opening a file"}, []string{"open", "xdg-open"}},
		{step{kind: native.ActivitySearch, id: "search_web", text: "Searching the web"}, []string{"lev8"}},
	} {
		for _, program := range group.programs {
			phrases[program] = group.step
		}
	}
	return phrases
}()

// commandStep names one simple command by its program, falling back on
// what its arguments look like.
func commandStep(command shellCommand) (step, bool) {
	words := command.words
	for len(words) > 1 && wrappers[filepath.Base(words[0])] {
		words = words[1:]
		for len(words) > 1 && (strings.HasPrefix(words[0], "-") || numeric(words[0]) || assignment.MatchString(words[0])) {
			words = words[1:]
		}
	}
	program, args := filepath.Base(words[0]), words[1:]
	if isTeamHubProgram(words[0]) {
		return teamhubStep(args), true
	}
	switch program {
	case "cat", "echo", "printf", "tee":
		// Output redirected into files writes them.
		written := slices.DeleteFunc(slices.Clone(command.writes), func(path string) bool { return strings.HasPrefix(path, "/dev/") })
		if program == "tee" {
			written = append(written, operands(args)...)
		}
		if len(written) > 0 {
			return writeStep(written), true
		}
	}
	if scaffolding[program] {
		return step{}, false
	}
	if phrase, ok := commandPhrases[program]; ok {
		return phrase, true
	}
	switch program {
	case "cat", "head", "tail", "less", "more", "bat", "nl":
		if files := operands(args); len(files) > 0 {
			return readStep(files), true
		}
		return step{}, false
	case "rg", "grep", "egrep", "fgrep", "ag", "ack":
		return searchStep(searchPattern(args)), true
	case "ls", "find", "tree", "fd", "du":
		folders := operands(args)
		if program == "find" && len(folders) > 1 {
			folders = folders[:1]
		}
		return listStep(folders), true
	case "curl", "wget", "http", "xh":
		return fetchStep(args...), true
	case "sed", "perl":
		if slices.ContainsFunc(args, func(arg string) bool { return strings.HasPrefix(arg, "-i") || strings.HasPrefix(arg, "-pi") }) {
			// The first operand is the expression.
			files := operands(args)
			return editStep(files[min(1, len(files)):]), true
		}
		if program == "sed" {
			return step{kind: native.ActivityCommand, id: "process_data", text: "Processing data"}, true
		}
		return step{kind: native.ActivityCommand, id: "run_script", text: "Running a script"}, true
	case "bash", "sh", "zsh":
		if len(operands(args)) > 0 {
			return step{kind: native.ActivityCommand, id: "run_script", text: "Running a script"}, true
		}
		return step{}, false
	case "git":
		return gitStep(args), true
	case "npm", "pnpm", "yarn", "bun", "npx", "pnpx", "bunx", "uv", "poetry", "go", "cargo", "make", "just":
		return toolchainStep(program, args), true
	}
	// An unknown program is described by what it is given.
	if sites := fetchStep(args...); len(sites.objects) > 0 {
		return sites, true
	}
	if strings.ContainsRune(words[0], '/') || strings.HasSuffix(program, ".sh") || strings.HasSuffix(program, ".py") {
		return step{kind: native.ActivityCommand, id: "run_script", text: "Running a script"}, true
	}
	return step{}, false
}

var gitPhrases = map[string]step{
	"status":   {kind: native.ActivityCommand, id: "git_check_changes", text: "Checking changes"},
	"diff":     {kind: native.ActivityCommand, id: "git_check_changes", text: "Checking changes"},
	"show":     {kind: native.ActivityCommand, id: "git_check_changes", text: "Checking changes"},
	"log":      {kind: native.ActivityCommand, id: "git_check_history", text: "Checking history"},
	"blame":    {kind: native.ActivityCommand, id: "git_check_history", text: "Checking history"},
	"add":      {kind: native.ActivityCommand, id: "git_commit", text: "Committing changes"},
	"commit":   {kind: native.ActivityCommand, id: "git_commit", text: "Committing changes"},
	"push":     {kind: native.ActivityCommand, id: "git_push", text: "Pushing changes"},
	"pull":     {kind: native.ActivityCommand, id: "git_pull", text: "Pulling changes"},
	"fetch":    {kind: native.ActivityCommand, id: "git_pull", text: "Pulling changes"},
	"clone":    {kind: native.ActivityCommand, id: "git_clone", text: "Cloning a repository"},
	"checkout": {kind: native.ActivityCommand, id: "git_switch_branch", text: "Switching branches"},
	"switch":   {kind: native.ActivityCommand, id: "git_switch_branch", text: "Switching branches"},
	"branch":   {kind: native.ActivityCommand, id: "git_check_branches", text: "Checking branches"},
	"merge":    {kind: native.ActivityCommand, id: "git_merge", text: "Merging changes"},
	"rebase":   {kind: native.ActivityCommand, id: "git_rebase", text: "Rebasing changes"},
	"stash":    {kind: native.ActivityCommand, id: "git_stash", text: "Stashing changes"},
}

func gitStep(args []string) step {
	for index := 0; index < len(args); index++ {
		if args[index] == "-C" || args[index] == "-c" {
			index++
			continue
		}
		if phrase, ok := gitPhrases[args[index]]; ok {
			return phrase
		}
		if !strings.HasPrefix(args[index], "-") {
			break
		}
	}
	return step{kind: native.ActivityCommand, id: "use_git", text: "Using git"}
}

// toolchainStep names a package manager or build tool run by what it does.
func toolchainStep(program string, args []string) step {
	for _, word := range operands(args) {
		word = strings.ToLower(word)
		switch {
		case strings.Contains(word, "test") || strings.Contains(word, "vitest") || strings.Contains(word, "jest") || strings.Contains(word, "playwright") || word == "e2e":
			return step{kind: native.ActivityCommand, id: "run_tests", text: "Running tests"}
		case word == "install" || word == "i" || word == "add" || word == "ci" || word == "sync" || word == "get" || word == "mod" || word == "remove" || word == "uninstall":
			return step{kind: native.ActivityCommand, id: "install_deps", text: "Installing dependencies"}
		case strings.Contains(word, "build"):
			return step{kind: native.ActivityCommand, id: "build_project", text: "Building the project"}
		case strings.Contains(word, "lint") || strings.Contains(word, "typecheck") || strings.Contains(word, "check") || strings.Contains(word, "vet") || strings.Contains(word, "fmt") || strings.Contains(word, "format") || strings.Contains(word, "clippy") || word == "tsc" || word == "eslint":
			return step{kind: native.ActivityCommand, id: "check_code", text: "Checking code"}
		case word == "dev" || word == "start" || word == "serve" || word == "preview":
			return step{kind: native.ActivityCommand, id: "start_app", text: "Starting the app"}
		}
	}
	if program == "make" || program == "just" {
		return step{kind: native.ActivityCommand, id: "build_project", text: "Building the project"}
	}
	return step{kind: native.ActivityCommand, id: "run_script", text: "Running a script"}
}

// searchPattern is what grep-like programs search for: the first operand,
// or the value of -e.
func searchPattern(args []string) string {
	valued := map[string]bool{"-g": true, "--glob": true, "-t": true, "--type": true, "-T": true, "--type-not": true, "-m": true, "--max-count": true, "-A": true, "-B": true, "-C": true, "--context": true, "-f": true, "--file": true, "-M": true, "--max-columns": true}
	for index := 0; index < len(args); index++ {
		switch arg := args[index]; {
		case arg == "-e" || arg == "--regexp":
			if index+1 < len(args) {
				return args[index+1]
			}
		case valued[arg]:
			index++
		case !strings.HasPrefix(arg, "-"):
			return arg
		}
	}
	return ""
}

// operands are the arguments that are neither options nor counts.
func operands(args []string) []string {
	var found []string
	for _, arg := range args {
		if arg != "" && !strings.HasPrefix(arg, "-") && !numeric(arg) {
			found = append(found, arg)
		}
	}
	return found
}

var number = regexp.MustCompile(`^[+-]?[0-9][0-9.]*[a-zA-Z]?$`)

func numeric(word string) bool { return number.MatchString(word) }

// commandWord is a TeamHub CLI command or subcommand name.
var commandWord = regexp.MustCompile(`^[a-z][a-z0-9-]*$`)

// messageSends post to the Room, which shows the message itself.
var messageSends = map[string]bool{"send": true, "direct": true, "emoji": true, "sequence": true, "card": true, "ask-user": true}

// createsTaskFor reports a script that is one `teamhub task create` call. Its
// receipt names the Task it created, which the Room links the step to.
func createsTaskFor(script string, powerShell bool) bool {
	commands := simpleCommandsFor(script, powerShell)
	if len(commands) != 1 || !isTeamHubProgram(commands[0].words[0]) {
		return false
	}
	path := teamhubPath(commands[0].words[1:])
	return len(path) >= 2 && path[0] == "task" && path[1] == "create"
}

// teamhubPath is the leading command words of a TeamHub CLI call, at most
// three, so an operand may follow the command.
func teamhubPath(args []string) []string {
	var path []string
	for _, arg := range args {
		if len(path) == 3 || !commandWord.MatchString(arg) {
			break
		}
		path = append(path, arg)
	}
	return path
}

// teamhubPhrases name TeamHub CLI commands; the longest matching prefix of a
// call's command words wins.
var teamhubPhrases = map[string]step{
	"message read":             {id: "teamhub_read_messages", text: "Reading messages"},
	"message search":           {id: "teamhub_search_messages", text: "Searching messages"},
	"docs list":                {id: "teamhub_list_docs", text: "Looking through documents"},
	"docs get":                 {id: "teamhub_read_doc", text: "Reading a document"},
	"docs create":              {id: "teamhub_create_doc", text: "Creating a document"},
	"docs update":              {id: "teamhub_edit_doc", text: "Editing a document"},
	"docs replace":             {id: "teamhub_edit_doc", text: "Editing a document"},
	"docs request":             {id: "teamhub_request_doc_access", text: "Requesting document access"},
	"docs comment get":         {id: "teamhub_read_comments", text: "Reading comments"},
	"docs comment reply":       {id: "teamhub_reply_comment", text: "Replying to a comment"},
	"docs comment replace":     {id: "teamhub_edit_comment", text: "Editing a comment"},
	"docs image put":           {id: "teamhub_add_doc_image", text: "Adding an image to a document"},
	"docs image get":           {id: "teamhub_view_doc_image", text: "Viewing a document image"},
	"agent list":               {id: "teamhub_list_agents", text: "Checking agents"},
	"agent get":                {id: "teamhub_get_agent", text: "Checking an agent"},
	"agent create":             {id: "teamhub_create_agent", text: "Creating an agent"},
	"agent update":             {id: "teamhub_update_agent", text: "Updating an agent"},
	"apps list":                {id: "teamhub_list_apps", text: "Checking connected apps"},
	"apps search":              {id: "teamhub_search_apps", text: "Searching apps"},
	"apps connect":             {id: "teamhub_connect_app", text: "Connecting an app"},
	"apps execute":             {id: "teamhub_use_app", text: "Using a connected app"},
	"apps auto-reminders list": {id: "teamhub_list_reminders", text: "Checking reminders"},
	"apps auto-reminders set":  {id: "teamhub_set_reminders", text: "Setting reminders"},
	"knowledge search":         {id: "teamhub_search_knowledge", text: "Searching knowledge"},
	"web search":               {id: "search_web", text: "Searching the web"},
	"web list":                 {id: "teamhub_list_web", text: "Checking web search"},
	"web connect":              {id: "teamhub_connect_web", text: "Asking for a search key"},
	"knowledge read":           {id: "teamhub_read_knowledge", text: "Reading knowledge"},
	"tracking-items list":      {id: "teamhub_list_tracking", text: "Checking tracking items"},
	"tracking-items add":       {id: "teamhub_add_tracking", text: "Adding a tracking item"},
	"tracking-items update":    {id: "teamhub_update_tracking", text: "Updating a tracking item"},
	"tracking-items done":      {id: "teamhub_close_tracking", text: "Closing a tracking item"},
	"profile skill publish":    {id: "teamhub_publish_skill", text: "Publishing a skill"},
	"room create":              {id: "teamhub_create_room", text: "Creating a room"},
	"room collaborate":         {id: "teamhub_write_protocol", text: "Writing the room protocol"},
	"room invite":              {id: "teamhub_invite_agent", text: "Inviting an agent"},
	"room members":             {id: "teamhub_check_members", text: "Checking room members"},
	"room protocol":            {id: "teamhub_read_protocol", text: "Reading the room protocol"},
	"task list":                {id: "teamhub_list_tasks", text: "Checking tasks"},
	"task members":             {id: "teamhub_check_task_members", text: "Checking task members"},
	"task create":              {id: "teamhub_create_task", text: "Assigning a task"},
	"task finish":              {id: "teamhub_finish_task", text: "Finishing a task"},
	"routine create":           {id: "teamhub_create_routine", text: "Scheduling a routine"},
	"routine list":             {id: "teamhub_list_routines", text: "Checking routines"},
	"routine pause":            {id: "teamhub_pause_routine", text: "Pausing a routine"},
	"routine enable":           {id: "teamhub_resume_routine", text: "Resuming a routine"},
	"routine run":              {id: "teamhub_run_routine", text: "Running a routine"},
	"routine delete":           {id: "teamhub_delete_routine", text: "Deleting a routine"},
}

// connectorApps are the Connectors the TeamHub CLI exposes as commands.
var connectorApps = map[string]string{
	"feishu-mail": "Feishu Mail", "figma": "Figma", "gcal": "Calendar", "gdrive": "Google Drive", "github": "GitHub", "gmail": "Gmail",
	"notion": "Notion", "outlook": "Outlook", "slack": "Slack",
}

// mediaCommands are the TeamHub CLI's generation commands and what they make.
var mediaCommands = map[string]struct{ noun, one string }{
	"image-gen": {"image", "an image"},
	"video-gen": {"video", "a video"},
}

var connectorWrites = map[string]bool{
	"append": true, "archive": true, "cancel": true, "create": true, "create-issue": true, "edit": true, "mkdir": true,
	"update": true, "upload": true,
}

// teamhubStep names a TeamHub CLI call. Sending a message is quiet: the
// Room shows the message.
func teamhubStep(args []string) step {
	path := teamhubPath(args)
	if len(path) == 0 || slices.ContainsFunc(args, isHelpFlag) {
		return step{kind: native.ActivityTool, id: "teamhub_check_commands", text: "Checking TeamHub commands"}
	}
	is := func(words ...string) bool {
		return len(path) >= len(words) && slices.Equal(path[:len(words)], words)
	}
	kind := native.ActivityTool
	switch {
	case len(path) > 1 && path[0] == "message" && messageSends[path[1]]:
		return step{kind: native.ActivityMessage, quiet: true}
	case path[0] == "message":
		kind = native.ActivityMessageRead
	case slices.Contains(path, "search"):
		kind = native.ActivitySearch
	case is("web", "open"):
		return fetchStep(webOpenURLs(args[2:])...)
	case is("knowledge", "wiki", "read"), is("knowledge", "raw", "read"), is("docs", "get"), is("docs", "comment", "get"), is("docs", "image", "get"):
		kind = native.ActivityRead
	case is("docs", "create"), is("docs", "update"), is("docs", "replace"), is("docs", "comment", "reply"), is("docs", "comment", "replace"), is("docs", "image", "put"):
		kind = native.ActivityFileChange
	case is("task", "create"):
		kind = native.ActivityDelegation
	}
	// An Agent's name is the one object kept, as grok-bot does.
	if name := strings.TrimSpace(flagValue(args, "--name")); name != "" && (is("agent", "create") || is("agent", "update")) {
		name = clip(redact.Text(name), 48)
		if path[1] == "update" {
			return step{kind: kind, id: "teamhub_update_agent", text: "Updating " + name, target: name}
		}
		return step{kind: kind, id: "teamhub_create_agent", text: "Creating " + name, target: name}
	}
	// A generation command starts a job, checks one, or reads model prices,
	// depending on its flags.
	if media, ok := mediaCommands[path[0]]; ok {
		switch {
		case slices.Contains(args, "--price"):
			return step{kind: kind, id: "media_check_models", text: "Checking " + media.noun + " models", target: media.noun}
		case flagValue(args, "--job") != "":
			return step{kind: kind, id: "media_check_job", text: "Checking on the " + media.noun, target: media.noun}
		}
		return step{kind: kind, id: "media_generate", text: "Generating " + media.one, target: media.noun}
	}
	for length := len(path); length > 0; length-- {
		if phrase, ok := teamhubPhrases[strings.Join(path[:length], " ")]; ok {
			phrase.kind = kind
			return phrase
		}
	}
	app, ok := connectorApps[path[0]]
	if !ok {
		return step{kind: kind, id: "teamhub_generic", text: "Using TeamHub"}
	}
	verbs := path[1:]
	action := step{kind: kind, id: "connector_check", text: "Checking " + app, target: app}
	switch {
	case slices.Contains(verbs, "search"):
		action.id, action.text = "connector_search", "Searching "+app
	case slices.ContainsFunc(verbs, func(verb string) bool {
		return verb == "send" || verb == "reply" || verb == "comment" || verb == "react"
	}):
		action.id, action.text = "connector_post", "Posting in "+app
	case slices.ContainsFunc(verbs, func(verb string) bool { return strings.HasSuffix(verb, "draft") }):
		action.id, action.text = "connector_draft", "Drafting in "+app
	case slices.ContainsFunc(verbs, func(verb string) bool { return connectorWrites[verb] }):
		action.id, action.text = "connector_update", "Updating "+app
	}
	return action
}

// shellCommand is one simple command of a script, for display only.
type shellCommand struct {
	words []string
	// writes are the files its output is redirected into.
	writes []string
	// filter marks a later stage of a pipeline, which shapes the output of
	// the stage before it.
	filter bool
	// nested marks a command inside a command substitution, which supplies
	// an argument to another command.
	nested bool
}

var (
	shellKeywords   = map[string]bool{"do": true, "then": true, "else": true, "elif": true, "if": true, "while": true, "until": true, "!": true, "{": true, "time": true, "exec": true, "nohup": true}
	assignment      = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*=`)
	heredocOperator = regexp.MustCompile(`^<<-?[ \t]*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?`)
)

// simpleCommandsFor splits a script into its simple commands, for display
// only. Lists, pipelines, subshells and substitutions separate commands;
// heredoc bodies, leading keywords such as `do`, and variable assignments are
// dropped, and redirections are kept apart from the words. An unclosed quote
// runs to the end.
func simpleCommandsFor(script string, powerShell bool) []shellCommand {
	var commands []shellCommand
	var current shellCommand
	var heredocs []string
	// groups holds the open parentheses; true marks a command substitution.
	var groups []bool
	var word strings.Builder
	inWord, dropWord, writeWord, backtick := false, false, false, false
	nested := func() bool { return backtick || slices.Contains(groups, true) }
	endWord := func() {
		if inWord && !dropWord {
			current.words = append(current.words, word.String())
		}
		if inWord && dropWord && writeWord {
			current.writes = append(current.writes, word.String())
		}
		if inWord {
			dropWord, writeWord = false, false
		}
		word.Reset()
		inWord = false
	}
	endCommand := func() {
		endWord()
		for len(current.words) > 0 && (shellKeywords[current.words[0]] || assignment.MatchString(current.words[0])) {
			current.words = current.words[1:]
		}
		if len(current.words) > 0 {
			commands = append(commands, current)
		}
		current = shellCommand{nested: nested()}
	}
	for index := 0; index < len(script); index++ {
		char := script[index]
		switch {
		case char == ' ' || char == '\t' || char == '\r':
			endWord()
		case (!inWord || strings.HasSuffix(word.String(), "=")) &&
			(strings.HasPrefix(script[index:], "@'") || strings.HasPrefix(script[index:], `@"`)):
			if after, ok := skipPowerShellHereString(script, index); ok {
				if inWord {
					word.Reset()
					inWord, dropWord, writeWord = false, false, false
				}
				index = after - 1
			} else {
				word.WriteByte(char)
				inWord = true
			}
		case char == '\n':
			endCommand()
			for _, delimiter := range heredocs {
				for index < len(script) {
					start := index + 1
					end := strings.IndexByte(script[start:], '\n')
					if end < 0 {
						end = len(script)
					} else {
						end += start
					}
					line := script[start:end]
					index = end
					if strings.TrimSpace(line) == delimiter {
						break
					}
				}
			}
			heredocs = nil
		case char == '\'' && powerShell:
			index++
			for ; index < len(script); index++ {
				if script[index] == '\'' {
					if index+1 < len(script) && script[index+1] == '\'' {
						word.WriteByte('\'')
						index++
						continue
					}
					break
				}
				word.WriteByte(script[index])
			}
			inWord = true
		case char == '\'':
			closing := strings.IndexByte(script[index+1:], '\'')
			if closing < 0 {
				closing = len(script) - index - 1
			}
			word.WriteString(script[index+1 : index+1+closing])
			inWord, index = true, index+1+closing
		case char == '"' && powerShell:
			index++
			for ; index < len(script) && script[index] != '"'; index++ {
				if script[index] == '`' && index+1 < len(script) {
					index++
				}
				word.WriteByte(script[index])
			}
			inWord = true
		case char == '"':
			index++
			for ; index < len(script) && script[index] != '"'; index++ {
				if script[index] == '\\' && index+1 < len(script) && strings.IndexByte("\"\\$`", script[index+1]) >= 0 {
					index++
				}
				word.WriteByte(script[index])
			}
			inWord = true
		case char == '`' && powerShell:
			switch {
			case strings.HasPrefix(script[index+1:], "\r\n"):
				index += 2
			case index+1 < len(script) && script[index+1] == '\n':
				index++
			case index+1 < len(script):
				index++
				word.WriteByte(script[index])
				inWord = true
			}
		case !powerShell && char == '\\' && index+1 < len(script):
			next := script[index+1]
			switch {
			case next == '\n':
				index++
			case strings.IndexByte(" \t'\"$`\\;<>|&()", next) >= 0:
				index++
				word.WriteByte(next)
				inWord = true
			default:
				word.WriteByte(char)
				inWord = true
			}
		case strings.HasPrefix(script[index:], "<<") && !strings.HasPrefix(script[index:], "<<<"):
			endWord()
			if match := heredocOperator.FindStringSubmatch(script[index:]); match != nil {
				heredocs = append(heredocs, match[1])
				index += len(match[0]) - 1
			} else {
				index++
			}
		case char == '<' || char == '>':
			// A redirection: drop the file descriptor before it and its
			// target, keeping the target of an output redirection.
			if inWord && strings.Trim(word.String(), "0123456789") == "" {
				word.Reset()
				inWord = false
			}
			endWord()
			output := char == '>'
			for index+1 < len(script) && strings.IndexByte("<>&", script[index+1]) >= 0 {
				index++
				output = output || script[index] == '>'
			}
			if script[index] == '&' && index+1 < len(script) && (script[index+1] == '-' || script[index+1] >= '0' && script[index+1] <= '9') {
				index++
			} else {
				dropWord, writeWord = true, output
			}
		case char == '|':
			endCommand()
			// A single bar pipes into the next command; || is a list.
			current.filter = (index+1 >= len(script) || script[index+1] != '|') && (index == 0 || script[index-1] != '|')
		case char == '&' && index > 0 && script[index-1] == '|':
			// |& pipes standard error too.
		case char == ';' || char == '&':
			endCommand()
		case strings.HasPrefix(script[index:], "$("):
			endCommand()
			groups = append(groups, true)
			current.nested = true
			index++
		case char == '(':
			endCommand()
			groups = append(groups, false)
		case char == ')':
			endCommand()
			if len(groups) > 0 {
				groups = groups[:len(groups)-1]
			}
			current.nested = nested()
		case char == '`':
			endCommand()
			backtick = !backtick
			current.nested = nested()
		default:
			word.WriteByte(char)
			inWord = true
		}
	}
	endCommand()
	return commands
}

// skipPowerShellHereString skips a PowerShell @'...'@ or @"..."@ here-string
// starting at start (when only horizontal whitespace and \r precede \n on the
// opening line) and returns the index immediately after the closing '@ or "@,
// or len(script) when unclosed.
func skipPowerShellHereString(script string, start int) (int, bool) {
	if start+2 > len(script) || script[start] != '@' || (script[start+1] != '\'' && script[start+1] != '"') {
		return 0, false
	}
	closing := string([]byte{script[start+1], '@'})
	pos := start + 2
	for pos < len(script) && (script[pos] == ' ' || script[pos] == '\t' || script[pos] == '\r') {
		pos++
	}
	if pos >= len(script) || script[pos] != '\n' {
		return 0, false
	}
	pos++
	for pos < len(script) {
		if strings.HasPrefix(script[pos:], closing) {
			return pos + 2, true
		}
		nl := strings.IndexByte(script[pos:], '\n')
		if nl < 0 {
			return len(script), true
		}
		pos += nl + 1
	}
	return len(script), true
}

// shellScript returns the script of `bash -lc '…'`, or the command itself.
func shellScript(command string) string {
	words, ok := splitCommand(strings.TrimSpace(command))
	if ok && len(words) == 3 && slices.Contains([]string{"bash", "sh", "zsh"}, filepath.Base(words[0])) && (words[1] == "-c" || words[1] == "-lc") {
		return words[2]
	}
	return command
}

// splitCommand splits one shell command into words for display only. It
// honors quotes and allows a trailing heredoc body; it rejects lists,
// pipelines, redirections, and substitutions outside quotes.
func splitCommand(command string) ([]string, bool) {
	var words []string
	var word strings.Builder
	inWord := false
	end := func() {
		if inWord {
			words = append(words, word.String())
			word.Reset()
			inWord = false
		}
	}
	for index := 0; index < len(command); index++ {
		char := command[index]
		switch {
		case char == ' ' || char == '\t':
			end()
		case char == '\n':
			// A newline ends the command; only a heredoc body may follow.
			end()
			return words, strings.TrimSpace(command[index:]) == ""
		case char == '\'':
			closing := strings.IndexByte(command[index+1:], '\'')
			if closing < 0 {
				return nil, false
			}
			word.WriteString(command[index+1 : index+1+closing])
			inWord, index = true, index+1+closing
		case char == '"':
			index++
			for ; index < len(command) && command[index] != '"'; index++ {
				if command[index] == '\\' && index+1 < len(command) {
					index++
				}
				word.WriteByte(command[index])
			}
			if index == len(command) {
				return nil, false
			}
			inWord = true
		case char == '\\' && index+1 < len(command):
			index++
			word.WriteByte(command[index])
			inWord = true
		case strings.HasPrefix(command[index:], "<<"):
			end()
			return words, true
		case strings.IndexByte(";|&<>`()", char) >= 0, strings.HasPrefix(command[index:], "$("):
			return nil, false
		default:
			word.WriteByte(char)
			inWord = true
		}
	}
	end()
	return words, true
}

func isHelpFlag(word string) bool {
	return word == "--help" || word == "-h" || word == "--schema"
}

func flagValue(words []string, flag string) string {
	for index, word := range words {
		if value, ok := strings.CutPrefix(word, flag+"="); ok {
			return value
		}
		if word == flag && index+1 < len(words) {
			return words[index+1]
		}
	}
	return ""
}

func webOpenURLs(args []string) []string {
	var urls []string
	for index := 0; index < len(args); index++ {
		arg := args[index]
		if arg == "--" {
			urls = append(urls, args[index+1:]...)
			break
		}
		if arg == "--backend" || arg == "--output" || arg == "-o" {
			index++
			continue
		}
		if strings.HasPrefix(arg, "-") {
			continue
		}
		urls = append(urls, arg)
	}
	return urls
}
