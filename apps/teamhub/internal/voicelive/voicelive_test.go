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
		ErrorOutput("unknown_tool") != `{"error":"unknown_tool"}` ||
		ErrorDetailOutput("invalid_date", "Use YYYY-MM-DD.") != `{"detail":"Use YYYY-MM-DD.","error":"invalid_date"}` {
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

func TestCompactRecallKeepsStructuredChannelsAndOpenableRoom(t *testing.T) {
	var response RecallMemoryResponse
	raw := `{"status":"grounded","facts":[
		{"text":"We set the Q3 budget cap at 500k","mentionedAt":"2026-09-01T02:00:00Z","evidenceId":"raw_a"},
		{"text":"We set the Q3 budget cap at 500k","mentionedAt":"2026-09-01T02:00:00Z","evidenceId":"raw_a"},
		{"text":"I will align with finance","mentionedAt":"2026-09-01T02:00:00Z","evidenceId":"raw_a"},
		{"text":"Give the breakdown by next Monday","mentionedAt":"2026-09-01T02:00:00Z","evidenceId":"raw_a"},
		{"text":"A fourth fact stays past the fact cap","mentionedAt":"2026-09-01T02:00:00Z","evidenceId":"raw_a"}],
	"items":[
		{"kind":"room","title":"Budget group","content":"` + strings.Repeat("x", 400) + `","timeHint":"2026-09-01","roomId":"room-budget"},
		{"kind":"room","title":"Someone else's group","snippet":"Must not give a room_id","timeHint":"2026-08-30","roomId":"room-hidden"},
		{"kind":"my_pages","title":"Notes document","snippet":"Notes"},
		{"kind":"room","title":"Fourth","snippet":"x"}],
	"summaries":[
		{"kind":"wiki","title":"Q3 Budget","content":"## Overview\n\nApproved cap is 500k with finance sign-off.","timeHint":"2026-09-01"}]}`
	if err := json.Unmarshal([]byte(raw), &response); err != nil {
		t.Fatal(err)
	}
	result := CompactRecall(RecallEvidence{Raw: response}, func(roomID string) (string, bool) {
		return "Budget group", roomID == "room-budget"
	})
	summaries := result["summaries"].([]RecallSummary)
	if len(summaries) != 1 || summaries[0].Kind != "wiki" || summaries[0].Title != "Q3 Budget" ||
		!strings.Contains(summaries[0].Text, "Approved cap is 500k") {
		t.Fatalf("summaries = %#v", summaries)
	}
	facts := result["facts"].([]RecallFact)
	if len(facts) != 3 || facts[0].Text != "We set the Q3 budget cap at 500k" || facts[0].Date != "2026-09-01" ||
		facts[1].Text != "I will align with finance" || facts[2].Text != "Give the breakdown by next Monday" {
		t.Fatalf("facts = %#v", facts)
	}
	originals := result["originals"].([]RecallOriginal)
	if len(originals) != 3 || originals[0].RoomID != "room-budget" || originals[0].Room != "Budget group" ||
		originals[0].Date != "2026-09-01" || len([]rune(originals[0].Text)) != recallOriginalRunes ||
		originals[1].RoomID != "" || originals[2].Title != "Notes document" {
		t.Fatalf("originals = %#v", originals)
	}
	if result["status"] != "found" || result["openable_room_id"] != "room-budget" || result["openable_room"] != "Budget group" {
		t.Fatalf("result = %#v", result)
	}
	empty := CompactRecall(RecallEvidence{}, nil)
	if empty["status"] != "empty" || empty["openable_room_id"] != nil || empty["summaries"] != nil || empty["facts"] != nil || empty["originals"] != nil {
		t.Fatalf("empty = %#v", empty)
	}
}

func TestCompactRecallNeverStarvesWikiSummaryBehindFactsAndOriginals(t *testing.T) {
	var response RecallMemoryResponse
	raw := `{"status":"partial","facts":[
		{"text":"Sent digest email to White","mentionedAt":"2026-12-08T06:27:47Z"},
		{"text":"Invited White to Saturday party","mentionedAt":"2026-12-06T00:00:00Z"},
		{"text":"Invited White to dinner","mentionedAt":"2026-12-04T00:00:00Z"},
		{"text":"White approved PR #1231","mentionedAt":"2026-12-07T12:58:02Z"}],
	"items":[
		{"kind":"room","title":"2026-11-30 Chat","content":"Intro chat about SimplexAI","timeHint":"2026-11-30","roomId":"room-main"},
		{"kind":"room","title":"2026-12-07 Chat","content":"White approved the pull request","timeHint":"2026-12-07","roomId":"room-main"}],
	"summaries":[
		{"kind":"period_summary","title":"Weekly Report 1","content":"Busy week with demos","timeHint":"2026-12-07"},
		{"kind":"period_summary","title":"Weekly Report 2","content":"Follow-ups from Friday","timeHint":"2026-12-06"},
		{"kind":"wiki","title":"White","content":"## Basic Info\n\nWhite is Bo's close friend.\n\n- Email: white@example.com","timeHint":"2026-12-08"}]}`
	if err := json.Unmarshal([]byte(raw), &response); err != nil {
		t.Fatal(err)
	}
	result := CompactRecall(RecallEvidence{Raw: response}, func(string) (string, bool) { return "Chat", true })
	summaries := result["summaries"].([]RecallSummary)
	if len(summaries) != 2 || summaries[0].Title != "Weekly Report 1" || summaries[1].Kind != "wiki" ||
		summaries[1].Title != "White" || !strings.Contains(summaries[1].Text, "close friend") {
		t.Fatalf("summaries = %#v", summaries)
	}
	if len(result["facts"].([]RecallFact)) != 3 || len(result["originals"].([]RecallOriginal)) != 2 {
		t.Fatalf("result = %#v", result)
	}
}

func TestCompactRecallKeepsLongTitleWikiPagesWithSharedPrefix(t *testing.T) {
	prefix := strings.Repeat("Q4 Architecture Design Review ", 3) // 90 chars > 60
	raw := RecallMemoryResponse{
		Status: "grounded",
		Summaries: []RecallEntry{
			{Kind: "wiki", Title: prefix + "Storage Engine", Content: "Storage engine uses append-only segments.", TimeHint: "2026-12-01"},
			{Kind: "wiki", Title: prefix + "Query Planner", Content: "Query planner optimizes predicate pushdown.", TimeHint: "2026-12-02"},
		},
	}
	result := CompactRecall(RecallEvidence{Raw: raw}, nil)
	summaries := result["summaries"].([]RecallSummary)
	if len(summaries) != 2 {
		t.Fatalf("expected both long-title wiki pages retained, got %#v", summaries)
	}
	if !strings.Contains(summaries[0].Text, "Storage engine") || !strings.Contains(summaries[1].Text, "Query planner") {
		t.Fatalf("unexpected summaries: %#v", summaries)
	}

	// Distinct evidenceId values also keep entries distinct even with identical titles/snippets.
	withIDs := RecallMemoryResponse{
		Status: "grounded",
		Summaries: []RecallEntry{
			{EvidenceID: "wiki:1", Kind: "wiki", Title: prefix, Content: "Shared intro text"},
			{EvidenceID: "wiki:2", Kind: "wiki", Title: prefix, Content: "Shared intro text"},
			{EvidenceID: "wiki:1", Kind: "wiki", Title: prefix, Content: "Shared intro text"},
		},
	}
	resWithIDs := CompactRecall(RecallEvidence{Raw: withIDs}, nil)
	if got := resWithIDs["summaries"].([]RecallSummary); len(got) != 2 {
		t.Fatalf("expected 2 unique evidenceId summaries, got %#v", got)
	}
}

func TestCompactRecallKeepsDistinctFactsWithSharedLongPrefix(t *testing.T) {
	prefix := "During the Q4 architecture review meeting with engineering, we agreed to "
	if len([]rune(prefix)) <= 40 {
		t.Fatalf("test prefix must exceed 40 runes, got %d", len([]rune(prefix)))
	}
	var raw RecallMemoryResponse
	payload := `{"status":"grounded","facts":[
		{"text":"` + prefix + `ship the storage engine first","mentionedAt":"2026-12-01T10:00:00Z","evidenceId":"raw_arch"},
		{"text":"` + prefix + `defer the query planner to Q1","mentionedAt":"2026-12-01T10:00:00Z","evidenceId":"raw_arch"},
		{"text":"` + prefix + `ship the storage engine first","mentionedAt":"2026-12-01T10:00:00Z","evidenceId":"raw_arch"}
	]}`
	if err := json.Unmarshal([]byte(payload), &raw); err != nil {
		t.Fatal(err)
	}
	result := CompactRecall(RecallEvidence{Raw: raw}, nil)
	facts := result["facts"].([]RecallFact)
	if len(facts) != 2 {
		t.Fatalf("expected both distinct shared-prefix facts retained and exact duplicate dropped, got %#v", facts)
	}
	if !strings.HasSuffix(facts[0].Text, "ship the storage engine first") ||
		!strings.HasSuffix(facts[1].Text, "defer the query planner to Q1") {
		t.Fatalf("unexpected facts: %#v", facts)
	}
}

func TestSpokenRecallTextDropsMarkupAndTimestamps(t *testing.T) {
	got := spokenRecallText("## 2026-08-25T02:03:59.000Z · Ray Zhao can you hear me? Mia Chen 00:37:01.710\\ right, **plan** cost.<br>OK")
	if got != "Ray Zhao can you hear me? Mia Chen right, plan cost. OK" {
		t.Fatalf("got %q", got)
	}
}

func TestNamedPeopleFindsDirectoryNamesInTheQuery(t *testing.T) {
	directory := []string{"Ray Zhao", "Mia Chen", "Alice", "Alice Johnson", "Christopher", "B", "Max Wang", "Mia Chen", "Bo", "Li", "AI", "Art", "\u30a2\u30ea\u30b9"}
	if got := NamedPeople("What did mia chen and Max Wang say", directory); !reflect.DeepEqual(got, []string{"Mia Chen", "Max Wang"}) {
		t.Fatalf("got %v", got)
	}
	if got := NamedPeople("What did Alice Johnson and Christopher decide?", directory); !reflect.DeepEqual(got, []string{"Alice Johnson", "Christopher", "Alice"}) {
		t.Fatalf("expected full English names longer than 8 chars retained longest-first, got %v", got)
	}
	if got := NamedPeople("Tell me about onboarding, list the email items for this quarter", directory); len(got) != 0 {
		t.Fatalf("short Latin names must not match inside words, got %v", got)
	}
	if got := NamedPeople("What about Bo's onboarding plan?", directory); !reflect.DeepEqual(got, []string{"Bo"}) {
		t.Fatalf("expected standalone Bo after non-matching substring, got %v", got)
	}
	if got := NamedPeople("\u3055\u3093Bo\u306f\u30a2\u30ea\u30b9\u3068\u8a71\u3057\u305f", directory); !reflect.DeepEqual(got, []string{"\u30a2\u30ea\u30b9", "Bo"}) {
		t.Fatalf("expected unspaced script and adjacent Latin name match, got %v", got)
	}
}

func TestRecallMentionsRespectsWordBoundariesForShortLatinNames(t *testing.T) {
	var raw RecallMemoryResponse
	if err := json.Unmarshal([]byte(`{"facts":[{"text":"Talked about onboarding and email list for the quarter"}]}`), &raw); err != nil {
		t.Fatal(err)
	}
	if RecallMentions(RecallEvidence{Entities: []string{"Bo", "Li", "AI", "Art"}, Raw: raw}) {
		t.Fatal("short Latin names must not match substrings inside words in recall evidence")
	}
	if err := json.Unmarshal([]byte(`{"facts":[{"text":"Talked about Bo's onboarding list"}]}`), &raw); err != nil {
		t.Fatal(err)
	}
	if !RecallMentions(RecallEvidence{Entities: []string{"Bo"}, Raw: raw}) {
		t.Fatal("expected standalone Bo mention after non-matching substring")
	}
}

func TestCompactRecallPrefersEvidenceNamingThePerson(t *testing.T) {
	var evidence RecallEvidence
	// A published Wiki page is one more indexed source beside the Room text.
	if err := json.Unmarshal([]byte(`{"items":[
		{"kind":"my_pages","title":"GTM document","snippet":"ICP inference benchmark"},
		{"kind":"room","title":"Hardware discussion group","snippet":"Ray Zhao: hold on, nudge him again.","timeHint":"2026-08-25","roomId":"room-hw"}],
	"summaries":[
		{"kind":"wiki","title":"2026-08-25 Shisuo and Jieli hardware discussion","content":"Action Items: ray zhao follow up on the Jieli quote","timeHint":"2026-08-25"}]}`), &evidence.Raw); err != nil {
		t.Fatal(err)
	}
	evidence.Entities = []string{"Ray Zhao"}
	if !RecallMentions(evidence) {
		t.Fatal("expected a mention")
	}
	result := CompactRecall(evidence, func(string) (string, bool) { return "Hardware discussion group", true })
	originals := result["originals"].([]RecallOriginal)
	summaries := result["summaries"].([]RecallSummary)
	if result["status"] != "found" || len(originals) != 1 || !strings.Contains(originals[0].Text, "nudge him again") ||
		len(summaries) != 1 || !strings.Contains(summaries[0].Text, "follow up on the Jieli quote") ||
		originals[0].Date != "2026-08-25" || result["openable_room_id"] != "room-hw" {
		t.Fatalf("result = %#v", result)
	}

	evidence.Entities = []string{"Max Wang"}
	weak := CompactRecall(evidence, nil)
	weakOriginals, _ := weak["originals"].([]RecallOriginal)
	weakSummaries, _ := weak["summaries"].([]RecallSummary)
	if weak["status"] != "weak" || len(weakOriginals)+len(weakSummaries) != 2 || weak["note"] == nil {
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

func TestInstructionsScopeCallbacksToCurrentCallAndSearchMessagesAllowsRecentRead(t *testing.T) {
	text := Instructions("A", "R", UserMemory{Name: "Bo"})
	if !strings.Contains(text, "a callback to something said earlier in this call") {
		t.Fatalf("instructions should scope callbacks to current call: %q", text)
	}
	if strings.Contains(text, "Earlier Room history from before this call is silent background context only") {
		t.Fatal("pre-call Room history is no longer preloaded; instructions should not carry the recap workaround")
	}
	var found bool
	for _, tool := range Tools {
		if tool.Name != ToolSearchMessages {
			continue
		}
		found = true
		required, _ := tool.Parameters["required"].([]string)
		if len(required) != 0 {
			t.Fatalf("search_messages required=%v want empty so callers can read recent Room messages", required)
		}
		if !strings.Contains(tool.Description, "from before this call in this Room") {
			t.Fatalf("search_messages description=%q", tool.Description)
		}
	}
	if !found {
		t.Fatal("missing search_messages tool")
	}
}

func TestCascadedInstructionsPreferDirectLookupsOverStartTask(t *testing.T) {
	text := CascadedInstructions("Linger", "Private", UserMemory{Name: "Bo"})
	for _, want := range []string{
		"Cascaded Speech Pipeline Constraints",
		"calm, steady, and understated",
		"Avoid exclamation marks",
		"personal lookups (memory, Wiki, reminders, follow-ups, meetings, notes, mail, calendar, Slack, documents) directly using the matching read tools",
		"reserve start_task for long external web research",
		"## Tool Routing & Confirmation",
		"recall_memory",
		"hand_off_to_room",
		"create_routine",
		"send_email_canvas",
		"page_action",
		"confirmed: true",
		"computer_browser",
		"commits: true",
		"outcome_unknown",
		"mail_app_required",
		"choose_account",
		"app_not_connected",
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("cascaded instructions miss %q", want)
		}
	}
	for _, avoid := range []string{"a little playful and cheeky", "Be playful, also on plain tasks", "Oof, long one"} {
		if strings.Contains(text, avoid) {
			t.Fatalf("cascaded instructions should not carry overly expressive tone prompt %q", avoid)
		}
	}
}

func TestLiveEngineFromSpeechConfig(t *testing.T) {
	for _, tc := range []struct {
		name string
		raw  string
		want string
	}{
		{"empty defaults to xai", "", "xai"},
		{"malformed defaults to xai", "{bad json", "xai"},
		{"explicit xai", `{"provider":"local","live_engine":"xai"}`, "xai"},
		{"explicit cascaded", `{"provider":"local","live_engine":"cascaded"}`, "cascaded"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := liveEngineFromSpeechConfig([]byte(tc.raw)); got != tc.want {
				t.Fatalf("liveEngineFromSpeechConfig(%q) = %q, want %q", tc.raw, got, tc.want)
			}
		})
	}
}
