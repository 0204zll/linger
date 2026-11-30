package voicelive

import (
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"
)

func TestRecentHistoryPreservesUnansweredAndConsecutiveMessages(t *testing.T) {
	newest := []HistoryMessage{{Role: "user", Text: "Not answered yet"}, {Role: "user", Text: "One more thing"}, {Role: "assistant", Text: "Opening line"}}
	want := []HistoryMessage{newest[2], newest[1], newest[0]}
	if got := recentHistory(newest); !reflect.DeepEqual(got, want) {
		t.Fatalf("history=%#v", got)
	}
}
func TestRecentHistoryKeepsTwentyMessages(t *testing.T) {
	var newest []HistoryMessage
	for i := 0; i < 30; i++ {
		newest = append(newest, HistoryMessage{Role: "user", Text: strings.Repeat("x", i+1)})
	}
	got := recentHistory(newest)
	if len(got) != 20 || len(got[0].Text) != 20 || got[19].Text != "x" {
		t.Fatalf("history=%#v", got)
	}
}

func TestToolCatalogMatchesContract(t *testing.T) {
	namePattern := regexp.MustCompile(`^[a-z][a-z0-9_]{0,63}$`)
	// The most a session is served: every tool, the browser and the app tools.
	served := slices.Concat(Tools, []Tool{BrowserTool}, AppTools)
	if len(Tools) == 0 || len(served) > 64 {
		t.Fatalf("tool catalog size %d", len(served))
	}
	seen := map[string]bool{}
	for _, tool := range served {
		if !namePattern.MatchString(tool.Name) || seen[tool.Name] || tool.Description == "" || len(tool.Description) > 2000 {
			t.Fatalf("invalid tool %q", tool.Name)
		}
		seen[tool.Name] = true
		if _, err := json.Marshal(tool.Parameters); err != nil || tool.Parameters["type"] != "object" {
			t.Fatalf("tool %q parameters are not a JSON Schema object", tool.Name)
		}
	}
	writes := []string{ToolSendMessage, ToolDeletePocketNote, ToolSendSlack, ToolDecideApproval}
	directTools := []string{ToolCreateRoom, ToolAddRoomMembers, ToolCreateAgent, ToolAppendPocketNote, ToolCreateRoutine, ToolHandOffToRoom}
	for _, tool := range served {
		required := tool.Parameters["required"].([]string)
		if slices.Contains(writes, tool.Name) {
			if !strings.Contains(strings.Join(required, ","), "confirmed") {
				t.Fatalf("write tool %q must require confirmed", tool.Name)
			}
		}
		if slices.Contains(directTools, tool.Name) {
			if slices.Contains(required, "confirmed") {
				t.Fatalf("direct tool %q must not require confirmed", tool.Name)
			}
		}
	}
	for _, name := range append(writes, directTools...) {
		if !seen[name] {
			t.Fatalf("tool %q is missing", name)
		}
	}
}

func TestDecodeArgumentsAcceptsEmptyAndRejectsMalformed(t *testing.T) {
	var args SendMessageArguments
	if err := DecodeArguments("", &args); err != nil || args.Confirmed {
		t.Fatalf("empty arguments: %v %+v", err, args)
	}
	if err := DecodeArguments(`{"text":"hi","confirmed":true}`, &args); err != nil || !args.Confirmed || args.Text != "hi" {
		t.Fatalf("arguments: %v %+v", err, args)
	}
	if err := DecodeArguments(`{"text":`, &args); !errors.Is(err, ErrInvalid) {
		t.Fatalf("malformed arguments error=%v", err)
	}
	if !strings.HasPrefix(NeedsConfirmation("x"), `{"next":"Ask the user this now`) || !strings.Contains(NeedsConfirmation("x"), `"status":"needs_confirmation","summary":"x"}`) ||
		ErrorOutput("unknown_tool") != `{"error":"unknown_tool"}` {
		t.Fatal("unexpected tool output encoding")
	}
}

func TestAppendPocketNoteToolRunsDirectly(t *testing.T) {
	for _, tool := range Tools {
		if tool.Name != ToolAppendPocketNote {
			continue
		}
		required, _ := tool.Parameters["required"].([]string)
		if strings.Join(required, ",") != "text" {
			t.Fatalf("required = %v", required)
		}
		var args AppendPocketNoteArguments
		if err := DecodeArguments(`{"text":"Dinner at West Lake","time":"8 pm tonight","confirmed":true}`, &args); err != nil || args.Text != "Dinner at West Lake" || args.Time != "8 pm tonight" {
			t.Fatalf("args = %+v, err = %v", args, err)
		}
		return
	}
	t.Fatal("append_pocket_note is not offered")
}

func TestConfirmedAcceptsStringBooleans(t *testing.T) {
	for raw, want := range map[string]bool{
		`{"text":"a","confirmed":"True"}`: true, `{"text":"a","confirmed":"true"}`: true,
		`{"text":"a","confirmed":true}`: true, `{"text":"a","confirmed":"False"}`: false, `{"text":"a"}`: false,
	} {
		var routine RoutineArguments
		var send SendMessageArguments
		if DecodeArguments(raw, &routine) != nil || DecodeArguments(raw, &send) != nil || bool(routine.Confirmed) != want || bool(send.Confirmed) != want {
			t.Fatalf("%s: routine=%v send=%v want %v", raw, routine.Confirmed, send.Confirmed, want)
		}
	}
}

func TestRecallMemoryToolIsARead(t *testing.T) {
	for _, tool := range Tools {
		if tool.Name != ToolRecallMemory {
			continue
		}
		if required := tool.Parameters["required"].([]string); !reflect.DeepEqual(required, []string{"query"}) {
			t.Fatalf("recall_memory required = %v", required)
		}
		return
	}
	t.Fatal("recall_memory is missing")
}

func TestCompactRecallKeepsFourBulletsSourcesAndOpenableRoom(t *testing.T) {
	var response RecallMemoryResponse
	raw := `{"status":"grounded","facts":[
		{"text":"We set the Q3 budget cap at 500k","mentionedAt":"2026-09-01T02:00:00Z","evidenceId":"raw_a"},
		{"text":"We set the Q3 budget cap at 500k","mentionedAt":"2026-09-01T02:00:00Z","evidenceId":"raw_a"},
		{"text":"I will align with finance","mentionedAt":"2026-09-01T02:00:00Z","evidenceId":"raw_a"},
		{"text":"Give the breakdown by next Monday","mentionedAt":"2026-09-01T02:00:00Z","evidenceId":"raw_a"},
		{"text":"A fourth fact must not crowd out the source","mentionedAt":"2026-09-01T02:00:00Z","evidenceId":"raw_a"}],
	"items":[
		{"title":"Budget group","content":"` + strings.Repeat("x", 400) + `","timeHint":"2026-09-01","roomId":"room-budget"},
		{"title":"Someone else's group","snippet":"Must not give a room_id","timeHint":"2026-08-30","roomId":"room-hidden"},
		{"title":"Notes document","snippet":"Notes"},
		{"title":"Fourth","snippet":"x"}]}`
	if err := json.Unmarshal([]byte(raw), &response); err != nil {
		t.Fatal(err)
	}
	result := CompactRecall(RecallEvidence{Raw: response}, func(roomID string) (string, bool) {
		return "Budget group", roomID == "room-budget"
	})
	bullets := result["bullets"].([]string)
	if len(bullets) != 4 || bullets[0] != "We set the Q3 budget cap at 500k" || bullets[1] != "I will align with finance" ||
		bullets[2] != "Give the breakdown by next Monday" || len([]rune(bullets[3])) != recallBulletRunes {
		t.Fatalf("bullets = %#v", bullets)
	}
	sources := result["sources"].([]map[string]string)
	if len(sources) != 3 || sources[0]["room_id"] != "room-budget" || sources[0]["date"] != "2026-09-01" ||
		sources[1]["room_id"] != "" || sources[2]["title"] != "Notes document" {
		t.Fatalf("sources = %#v", sources)
	}
	if result["status"] != "found" || result["openable_room_id"] != "room-budget" || result["openable_room"] != "Budget group" {
		t.Fatalf("result = %#v", result)
	}
	empty := CompactRecall(RecallEvidence{}, nil)
	if empty["status"] != "empty" || empty["openable_room_id"] != nil {
		t.Fatalf("empty = %#v", empty)
	}
}

func TestSpokenRecallTextDropsMarkupAndTimestamps(t *testing.T) {
	got := spokenRecallText("## 2026-08-25T02:03:59.000Z · Ray Zhao can you hear me? Mia Chen 00:37:01.710\\ right, **plan** cost.<br>OK")
	if got != "Ray Zhao can you hear me? Mia Chen right, plan cost. OK" {
		t.Fatalf("got %q", got)
	}
}

func TestNamedPeopleFindsDirectoryNamesInTheQuery(t *testing.T) {
	directory := []string{"Ray Zhao", "Mia Chen", "Alice", "B", "Max Wang", "Mia Chen"}
	if got := NamedPeople("What did Mia Chen and Max Wang say", directory); !reflect.DeepEqual(got, []string{"Mia Chen", "Max Wang"}) {
		t.Fatalf("got %v", got)
	}
	if got := NamedPeople("What did Bo say", directory); len(got) != 0 {
		t.Fatalf("got %v", got)
	}
}

func TestCompactRecallPrefersEvidenceNamingThePerson(t *testing.T) {
	var evidence RecallEvidence
	// A published Wiki page is one more indexed source beside the Room text.
	if err := json.Unmarshal([]byte(`{"items":[
		{"title":"GTM document","snippet":"ICP inference benchmark"},
		{"title":"Hardware discussion group","snippet":"Ray Zhao: hold on, nudge him again.","timeHint":"2026-08-25","roomId":"room-hw"}],
	"summaries":[
		{"title":"2026-08-25 Shisuo and Jieli hardware discussion","content":"Action Items: Ray Zhao follow up on the Jieli quote","timeHint":"2026-08-25"}]}`), &evidence.Raw); err != nil {
		t.Fatal(err)
	}
	evidence.Entities = []string{"Ray Zhao"}
	if !RecallMentions(evidence) {
		t.Fatal("expected a mention")
	}
	result := CompactRecall(evidence, func(string) (string, bool) { return "Hardware discussion group", true })
	bullets := result["bullets"].([]string)
	// Originals come first; the summary that also names the person follows.
	if result["status"] != "found" || len(bullets) != 2 || !strings.Contains(bullets[0], "nudge him again") ||
		!strings.Contains(bullets[1], "follow up on the Jieli quote") || strings.Contains(strings.Join(bullets, ""), "ICP") {
		t.Fatalf("result = %#v", result)
	}
	sources := result["sources"].([]map[string]string)
	if sources[0]["date"] != "2026-08-25" || result["openable_room_id"] != "room-hw" {
		t.Fatalf("sources = %#v result = %#v", sources, result)
	}

	evidence.Entities = []string{"Max Wang"}
	weak := CompactRecall(evidence, nil)
	if weak["status"] != "weak" || len(weak["bullets"].([]string)) != 2 || weak["note"] == nil {
		t.Fatalf("weak = %#v", weak)
	}
}

func TestQueryVariantsJoinsSpokenNames(t *testing.T) {
	for query, want := range map[string]string{
		"level 8":           "level 8|level8|lev8",
		"Level eight files": "Level eight files|Level8 files|Lev8 files",
		"Q3 budget":         "Q3 budget",
	} {
		if got := strings.Join(QueryVariants(query), "|"); got != want {
			t.Fatalf("%q variants=%q want %q", query, got, want)
		}
	}
}

func TestCreateRoomToolRunsDirectlyWithOptionalMembers(t *testing.T) {
	for _, tool := range Tools {
		if tool.Name != ToolCreateRoom {
			continue
		}
		required, _ := tool.Parameters["required"].([]string)
		if strings.Join(required, ",") != "name" {
			t.Fatalf("required = %v", required)
		}
		properties := tool.Parameters["properties"].(map[string]any)
		members := properties["members"].(map[string]any)
		if members["type"] != "array" || members["maxItems"] != MaxRoomMembers {
			t.Fatalf("members schema = %v", members)
		}
		var args CreateRoomArguments
		if err := DecodeArguments(`{"name":"Launch group","members":["bob","Codex"]}`, &args); err != nil ||
			args.Name != "Launch group" || len(args.Members) != 2 {
			t.Fatalf("args = %+v, err = %v", args, err)
		}
		return
	}
	t.Fatal("create_room is not offered")
}

func TestMatchMembersResolvesSpokenNames(t *testing.T) {
	directory := []DirectoryActor{
		{ID: "a-self", Name: "Alice", Kind: "human"},
		{ID: "a-bob", Name: "Bob Li", Kind: "human"},
		{ID: "a-bobby", Name: "Bobby", Kind: "human"},
		{ID: "a-zhang", Name: "Zhang San", Kind: "human"},
		{ID: "a-codex", Name: "Codex", Kind: "agent"},
	}
	got := MatchMembers([]string{"Zhang San", "codex", " bob li ", "Zhang San", "alice"}, directory, "a-self")
	if got.Problem != nil || strings.Join(got.IDs, ",") != "a-zhang,a-codex,a-bob" || strings.Join(got.Names, ",") != "Zhang San,Codex,Bob Li" {
		t.Fatalf("match = %+v", got)
	}
	if got := MatchMembers([]string{"bob"}, directory, "a-self"); got.Problem["error"] != "member_ambiguous" ||
		strings.Join(got.Problem["candidates"].([]string), ",") != "Bob Li,Bobby" {
		t.Fatalf("ambiguous = %+v", got.Problem)
	}
	if got := MatchMembers([]string{"Wang Wu"}, directory, "a-self"); got.Problem["error"] != "member_not_found" || got.Problem["name"] != "Wang Wu" {
		t.Fatalf("missing = %+v", got.Problem)
	}
	if got := MatchMembers([]string{"Bobby"}, directory, "a-self"); got.Problem != nil || strings.Join(got.IDs, ",") != "a-bobby" {
		t.Fatalf("exact name should win over containing names: %+v", got)
	}
}

func TestInstructionsNameTheRoomAndNeverRefuseBackgroundWork(t *testing.T) {
	text := Instructions("Ann's Another Me", "Weekly r\u00e9sum\u00e9", UserMemory{})
	for _, want := range []string{"Ann's Another Me", "room \"Weekly r\u00e9sum\u00e9\"", "Never say you cannot do something that background work can do", "check another available source silently", "Never fill the gap with what happens to be on the screen"} {
		if !strings.Contains(text, want) {
			t.Fatalf("instructions miss %q", want)
		}
	}
}

// Bare status words ("Sent.") made the live voice sound cold; the persona
// keeps replies short without teaching them, as Voice Runtime's tone rule does.
func TestInstructionsKeepRepliesWarmNotBare(t *testing.T) {
	text := Instructions("A", "R", UserMemory{})
	for _, want := range []string{"Short is never bare", "React first", "first-person pronoun of the user's language"} {
		if !strings.Contains(text, want) {
			t.Fatalf("the persona misses %q", want)
		}
	}
	if strings.Contains(text, "with I as its subject") {
		t.Fatal("the persona must not instruct literal English \"I\" as subject")
	}
	for _, bare := range []string{"→ “Sent.”", "is a whole answer", "No reason, no remark", "without forcing a pronoun"} {
		if strings.Contains(text, bare) {
			t.Fatalf("the persona teaches bare replies: %q", bare)
		}
	}
}

func TestInstructionsCarryTheUsersMemory(t *testing.T) {
	if strings.Contains(Instructions("A", "R", UserMemory{}), "About the User") {
		t.Fatal("no memory, no section")
	}
	text := Instructions("A", "R", UserMemory{Name: "Zh\u00e8ng", Markdown: "- Leads product at Linger\n" + strings.Repeat("\U0001F332", 2000)})
	for _, want := range []string{"## About the User", "Name: Zh\u00e8ng", "Leads product at Linger"} {
		if !strings.Contains(text, want) {
			t.Fatalf("instructions miss %q", want)
		}
	}
	if strings.Count(text, "\U0001F332") != 2000 {
		t.Fatal("the whole memory.md is given, as ordinary Agent runs get it")
	}
}

func TestKnownAddressesKeepOwnFirstAndTenRecentOthers(t *testing.T) {
	own := []string{"bo@example.com", "BO@example.com", "# Bo\n- Reach me at bo.work@example.org (work).\n- mailto:nobody is not an address"}
	sent := []string{"amy@example.com, bo@example.com", "", "Amy@Example.com; not-an-address"}
	for i := 0; i < 12; i++ {
		sent = append(sent, fmt.Sprintf("p%d@example.net", i))
	}
	mine, recent := KnownAddresses(own, sent)
	if strings.Join(mine, ",") != "bo@example.com,bo.work@example.org" {
		t.Fatalf("own=%v", mine)
	}
	// The user's own address and a repeat in another case are not recipients,
	// and only the ten newest distinct ones are kept.
	if len(recent) != 10 || recent[0] != "amy@example.com" || recent[9] != "p8@example.net" {
		t.Fatalf("recent=%v", recent)
	}
}

func TestInstructionsListTheAddressesTheUserUses(t *testing.T) {
	text := Instructions("A", "R", UserMemory{OwnAddresses: []string{"bo@example.com"}, SentTo: []string{"amy@example.com"}})
	for _, want := range []string{"## About the User", "Their own email addresses: bo@example.com", "recently sent email to from here, newest first: amy@example.com"} {
		if !strings.Contains(text, want) {
			t.Fatalf("instructions miss %q", want)
		}
	}
	if strings.Contains(Instructions("A", "R", UserMemory{Name: "Bo"}), "email addresses") {
		t.Fatal("no addresses, no address lines")
	}
}

func TestInstructionsTreatPreCallHistoryAsSilentContext(t *testing.T) {
	text := Instructions("A", "R", UserMemory{Name: "Bo"})
	for _, want := range []string{
		"Earlier Room history from before this call is silent background context only",
		"never summarize, recap, or bring up earlier messages on your own",
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("instructions miss %q", want)
		}
	}
}
