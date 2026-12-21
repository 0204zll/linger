package composio

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestNotionListsSharedResourcesAndRendersPageWithoutChildPages(t *testing.T) {
	var requests []proxyRequest
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		var proxy proxyRequest
		if err := json.NewDecoder(request.Body).Decode(&proxy); err != nil {
			t.Fatal(err)
		}
		requests = append(requests, proxy)
		var data json.RawMessage
		switch proxy.Endpoint {
		case "/v1/users/me":
			data = json.RawMessage(`{"object":"user","id":"bot-11111111-1111-1111-1111-111111111111","name":"Linger","type":"bot","bot":{"workspace_name":"Acme Labs"}}`)
		case "/v1/search":
			data = json.RawMessage(`{"object":"list","results":[
				{"object":"page","id":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","url":"https://www.notion.so/About-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","properties":{"title":{"type":"title","title":[{"plain_text":"About me"}]}}},
				{"object":"database","id":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb","url":"https://www.notion.so/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","title":[{"plain_text":"Projects"}]}
			],"has_more":false}`)
		case "/v1/blocks/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/children":
			data = json.RawMessage(`{"object":"list","results":[
				{"object":"block","id":"p1","type":"paragraph","has_children":false,"paragraph":{"rich_text":[{"plain_text":"I build agents."}]}},
				{"object":"block","id":"child1","type":"child_page","has_children":true,"child_page":{"title":"Secret child"}}
			],"has_more":false}`)
		default:
			t.Fatalf("unexpected endpoint %s", proxy.Endpoint)
		}
		_ = json.NewEncoder(response).Encode(proxyResponse{Status: http.StatusOK, Data: data})
	}))
	defer server.Close()

	client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
	if err != nil {
		t.Fatal(err)
	}
	identity, err := client.IdentifyNotion(context.Background(), "notion-account")
	if err != nil || identity.BotID != "bot-11111111-1111-1111-1111-111111111111" || identity.WorkspaceName != "Acme Labs" {
		t.Fatalf("identity=%+v err=%v", identity, err)
	}
	page, err := client.ListNotionResources(context.Background(), "notion-account", "", 50)
	if err != nil || len(page.Resources) != 2 || page.Resources[0].Kind != "notion_page" || page.Resources[1].Kind != "notion_database" {
		t.Fatalf("resources=%+v err=%v", page, err)
	}
	snapshot, err := client.GetNotionPage(context.Background(), "notion-account", page.Resources[0])
	if err != nil || snapshot.Title != "About me" || !strings.Contains(snapshot.Markdown, "I build agents.") || strings.Contains(snapshot.Markdown, "Secret child") {
		t.Fatalf("page=%+v err=%v", snapshot, err)
	}
	documents, err := RenderNotionDocumentsWithLimits(identity, []NotionSnapshot{snapshot}, DefaultAppImportLimits())
	if err != nil || len(documents) != 1 || !strings.Contains(string(documents[0].Markdown), "Provenance: notion_page") {
		t.Fatalf("documents=%+v err=%v", documents, err)
	}
	if !notionProxySendsVersion(requests, "/v1/search") || !notionProxySendsVersion(requests, "/v1/users/me") {
		t.Fatalf("Notion-Version missing: %+v", requests)
	}
}

func TestNotionRendersSelectedDatabaseRows(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		var proxy proxyRequest
		if err := json.NewDecoder(request.Body).Decode(&proxy); err != nil {
			t.Fatal(err)
		}
		var data json.RawMessage
		switch proxy.Endpoint {
		case "/v1/databases/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb/query":
			data = json.RawMessage(`{"results":[{"id":"row1","properties":{"Name":{"type":"title","title":[{"plain_text":"Linger"}]},"Role":{"type":"rich_text","rich_text":[{"plain_text":"Founder"}]}}}],"has_more":false}`)
		default:
			t.Fatalf("unexpected endpoint %s", proxy.Endpoint)
		}
		_ = json.NewEncoder(response).Encode(proxyResponse{Status: http.StatusOK, Data: data})
	}))
	defer server.Close()
	client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
	if err != nil {
		t.Fatal(err)
	}
	resource := NotionResource{ID: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", Title: "Projects", Kind: "notion_database", URL: "https://www.notion.so/projects"}
	snapshot, err := client.GetNotionDatabase(context.Background(), "notion-account", resource)
	if err != nil || !strings.Contains(snapshot.Markdown, "Linger") || !strings.Contains(snapshot.Markdown, "Founder") {
		t.Fatalf("database=%+v err=%v", snapshot, err)
	}
	documents, err := RenderNotionDocumentsWithLimits(NotionIdentity{BotID: "bot-1", WorkspaceName: "Acme"}, []NotionSnapshot{snapshot}, DefaultAppImportLimits())
	if err != nil || !strings.Contains(string(documents[0].Markdown), "Provenance: notion_database") {
		t.Fatalf("documents=%+v err=%v", documents, err)
	}
}

func notionProxySendsVersion(requests []proxyRequest, endpoint string) bool {
	for _, request := range requests {
		if request.Endpoint != endpoint {
			continue
		}
		for _, parameter := range request.Parameters {
			if parameter.Name == "Notion-Version" && parameter.Type == "header" && parameter.Value == "2022-06-28" {
				return true
			}
		}
	}
	return false
}

func TestNotionPagePreservesTodoCompletion(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(response).Encode(proxyResponse{Status: http.StatusOK, Data: json.RawMessage(`{"results":[
			{"id":"todo-1","type":"to_do","to_do":{"checked":true,"rich_text":[{"plain_text":"Completed"}]}},
			{"id":"todo-2","type":"to_do","to_do":{"checked":false,"rich_text":[{"plain_text":"Pending"}]}},
			{"id":"todo-3","type":"to_do","to_do":{"rich_text":[{"plain_text":"Default"}]}}
		],"has_more":false}`)})
	}))
	defer server.Close()

	client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := client.GetNotionPage(t.Context(), "notion-account", NotionResource{ID: "page-1", Kind: "notion_page"})
	if err != nil {
		t.Fatal(err)
	}
	want := "- [x] Completed\n- [ ] Pending\n- [ ] Default\n"
	if snapshot.Markdown != want {
		t.Fatalf("page Markdown = %q, want %q", snapshot.Markdown, want)
	}
}

func TestNotionDatabasePreservesNumberPrecision(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(response).Encode(proxyResponse{Status: http.StatusOK, Data: json.RawMessage(`{"results":[
			{"id":"small","properties":{"Value":{"type":"number","number":0.0000001}}},
			{"id":"precise","properties":{"Value":{"type":"number","number":1.23456789}}},
			{"id":"large","properties":{"Value":{"type":"number","number":9007199254740993}}},
			{"id":"exponent","properties":{"Value":{"type":"number","number":1.25e-7}}},
			{"id":"zero","properties":{"Value":{"type":"number","number":0}}},
			{"id":"empty","properties":{"Value":{"type":"number","number":null}}}
		],"has_more":false}`)})
	}))
	defer server.Close()

	client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := client.GetNotionDatabase(t.Context(), "notion-account", NotionResource{ID: "db-1", Kind: "notion_database"})
	if err != nil {
		t.Fatal(err)
	}
	want := "- Value: 0.0000001\n- Value: 1.23456789\n- Value: 9007199254740993\n- Value: 1.25e-7\n- Value: 0\n"
	if snapshot.Markdown != want {
		t.Fatalf("database Markdown = %q, want %q", snapshot.Markdown, want)
	}
}

func TestNotionPropertyOrderAndTitleSelectionAreStable(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(response).Encode(proxyResponse{Status: http.StatusOK, Data: json.RawMessage(`{"results":[{"id":"row","properties":{
			"Zulu":{"type":"checkbox","checkbox":false},
			"Alpha":{"type":"checkbox","checkbox":true},
			"Delta":{"type":"checkbox","checkbox":false},
			"Beta":{"type":"checkbox","checkbox":true}
		}}],"has_more":false}`)})
	}))
	defer server.Close()

	client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
	if err != nil {
		t.Fatal(err)
	}
	for range 32 {
		snapshot, err := client.GetNotionDatabase(t.Context(), "notion-account", NotionResource{ID: "db-1", Kind: "notion_database"})
		if err != nil {
			t.Fatal(err)
		}
		want := "- Alpha: yes · Beta: yes · Delta: no · Zulu: no\n"
		if snapshot.Markdown != want {
			t.Fatalf("database Markdown = %q, want %q", snapshot.Markdown, want)
		}
	}

	properties := map[string]json.RawMessage{
		"ATitle":      json.RawMessage(`{"type":"title","title":[{"plain_text":"   "}]}`),
		"ZuluTitle":   json.RawMessage(`{"type":"title","title":[{"plain_text":"Zulu"}]}`),
		"BetaTitle":   json.RawMessage(`{"type":"title","title":[{"plain_text":"Beta"}]}`),
		"MiddleTitle": json.RawMessage(`{"type":"title","title":[{"plain_text":"Middle"}]}`),
	}
	for range 32 {
		if title := firstNotionTitle(properties); title != "Beta" {
			t.Fatalf("firstNotionTitle = %q, want %q", title, "Beta")
		}
	}
}

func TestNotionCodeBlocksUseDynamicBacktickFences(t *testing.T) {
	for _, test := range []struct {
		name, code, markdown string
	}{
		{"ordinary", "fmt.Println(42)", "```\nfmt.Println(42)\n```\n"},
		{"trailing newline", "fmt.Println(42)\n", "```\nfmt.Println(42)\n```\n"},
		{"inline backticks", "run `go test` or ``fmt``", "```\nrun `go test` or ``fmt``\n```\n"},
		{"triple backticks", "```go\nfmt.Println(42)\n```", "````\n```go\nfmt.Println(42)\n```\n````\n"},
		{"quadruple backticks", "before\n````\nafter", "`````\nbefore\n````\nafter\n`````\n"},
	} {
		t.Run(test.name, func(t *testing.T) {
			encoded, err := json.Marshal(test.code)
			if err != nil {
				t.Fatal(err)
			}
			server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, _ *http.Request) {
				data := json.RawMessage(`{"results":[{"id":"code","type":"code","code":{"rich_text":[{"plain_text":` + string(encoded) + `}]}}],"has_more":false}`)
				_ = json.NewEncoder(response).Encode(proxyResponse{Status: http.StatusOK, Data: data})
			}))
			defer server.Close()

			client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
			if err != nil {
				t.Fatal(err)
			}
			snapshot, err := client.GetNotionPage(t.Context(), "notion-account", NotionResource{ID: "page-1", Kind: "notion_page"})
			if err != nil {
				t.Fatal(err)
			}
			if snapshot.Markdown != test.markdown {
				t.Fatalf("imported code = %q, want %q", snapshot.Markdown, test.markdown)
			}
		})
	}
}

func TestNotionDatabasePreservesStatusAndTags(t *testing.T) {
	data := json.RawMessage(`{"results":[
        {"id":"row","properties":{
            "Task":{"type":"title","title":[{"plain_text":"Send invoice"}]},
            "Status":{"type":"status","status":{"id":"123","name":"Ready","color":"blue"}},
            "Tags":{"type":"multi_select","multi_select":[
                {"id":"3","name":"June","color":"green"},
                {"id":"4","name":"   ","color":"gray"},
                {"id":"2","name":"Billing","color":"red"}
            ]}
        }},
        {"id":"empty","properties":{
            "Status":{"type":"status","status":null},
            "Tags":{"type":"multi_select","multi_select":[]}
        }}
    ]}`)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(proxyResponse{Status: http.StatusOK, Data: data})
	}))
	defer server.Close()
	c, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
	if err != nil {
		t.Fatal(err)
	}
	snap, err := c.GetNotionDatabase(t.Context(), "account", NotionResource{ID: "db", Kind: "notion_database"})
	if err != nil {
		t.Fatal(err)
	}
	if want := "- Status: Ready · Tags: June, Billing · Task: Send invoice\n"; snap.Markdown != want {
		t.Fatalf("got %q, want %q", snap.Markdown, want)
	}
}

func TestNotionDatabaseKeepsPeoplePhoneFormulaAndRecordValues(t *testing.T) {
	data := json.RawMessage(`{"results":[
		{"id":"full","properties":{
			"Task":{"type":"title","title":[{"plain_text":"Send invoice"}]},
			"Phone":{"type":"phone_number","phone_number":" +1 415 555 0100 "},
			"Owner":{"type":"people","people":[
				{"object":"user","id":"u1","name":"Ada"},
				{"object":"user","id":"u2"},
				{"object":"group","id":"g1","name":"Engineering"}
			]},
			"Attachments":{"type":"files","files":[
				{"name":"brief.pdf","type":"file","file":{"url":"https://example.org/temporary","expiry_time":"2026-01-01T00:00:00Z"}},
				{"name":"notes.txt","type":"external","external":{"url":"https://example.org/notes"}}
			]},
			"Creator":{"type":"created_by","created_by":{"object":"user","id":"u1","name":"Ada"}},
			"Editor":{"type":"last_edited_by","last_edited_by":{"object":"user","id":"u3","name":"Grace"}},
			"Created":{"type":"created_time","created_time":"2026-09-01T09:00:00.000Z"},
			"Edited":{"type":"last_edited_time","last_edited_time":"2026-09-02T10:30:00.000Z"},
			"ID":{"type":"unique_id","unique_id":{"prefix":"RL","number":3}},
			"Margin":{"type":"formula","formula":{"type":"number","number":0.125}},
			"Paid":{"type":"formula","formula":{"type":"boolean","boolean":true}},
			"Summary":{"type":"formula","formula":{"type":"string","string":" Net 30 "}}
		}},
		{"id":"plain","properties":{
			"ID":{"type":"unique_id","unique_id":{"prefix":null,"number":7}},
			"Margin":{"type":"formula","formula":{"type":"number","number":0}},
			"Paid":{"type":"formula","formula":{"type":"boolean","boolean":false}}
		}},
		{"id":"empty","properties":{
			"Phone":{"type":"phone_number","phone_number":null},
			"Owner":{"type":"people","people":[{"object":"user","id":"u2"}]},
			"Attachments":{"type":"files","files":[]},
			"Creator":{"type":"created_by","created_by":{"object":"user","id":"u2"}},
			"Editor":{"type":"last_edited_by","last_edited_by":null},
			"ID":{"type":"unique_id","unique_id":{"prefix":"RL","number":null}},
			"Margin":{"type":"formula","formula":{"type":"number","number":null}},
			"Paid":{"type":"formula","formula":{"type":"boolean","boolean":null}},
			"Summary":{"type":"formula","formula":{"type":"string","string":null}},
			"Due":{"type":"formula","formula":{"type":"unsupported"}}
		}}
	],"has_more":false}`)
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(response).Encode(proxyResponse{Status: http.StatusOK, Data: data})
	}))
	defer server.Close()

	client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := client.GetNotionDatabase(t.Context(), "notion-account", NotionResource{ID: "db-1", Kind: "notion_database"})
	if err != nil {
		t.Fatal(err)
	}
	want := "- Attachments: brief.pdf, notes.txt · Created: 2026-09-01T09:00:00.000Z · Creator: Ada · Edited: 2026-09-02T10:30:00.000Z · Editor: Grace" +
		" · ID: RL-3 · Margin: 0.125 · Owner: Ada, Engineering · Paid: yes · Phone: +1 415 555 0100 · Summary: Net 30 · Task: Send invoice\n" +
		"- ID: 7 · Margin: 0 · Paid: no\n"
	if snapshot.Markdown != want {
		t.Fatalf("database Markdown = %q, want %q", snapshot.Markdown, want)
	}
}
