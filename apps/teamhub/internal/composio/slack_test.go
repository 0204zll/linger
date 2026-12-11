package composio

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestSlackProxyListsAndRendersDailyThreads(t *testing.T) {
	var mu sync.Mutex
	calls := []string{}
	replyParentTS := []string{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request proxyRequest
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Fatal(err)
		}
		mu.Lock()
		calls = append(calls, request.Endpoint)
		mu.Unlock()
		data := "{}"
		switch request.Endpoint {
		case "/auth.test":
			data = `{"ok":true,"team_id":"T1","team":"Test Team","url":"https://test.slack.com/","user_id":"U0"}`
		case "/conversations.list":
			data = `{"ok":true,"channels":[{"id":"C0","name":"not-joined"},{"id":"C1","name":"public","is_member":true},{"id":"G1","name":"private","is_private":true,"is_member":true},{"id":"D1","is_im":true},{"id":"M1","is_mpim":true}],"response_metadata":{"next_cursor":"next"}}`
		case "/conversations.history":
			data = `{"ok":true,"messages":[` +
				`{"type":"message","user":"U1","text":"hello <!channel>","ts":"1785916800.000100","thread_ts":"1785916800.000100","reply_count":1,"edited":{"ts":"1785916900.0"},"files":[{"name":"spec.pdf","mimetype":"application/pdf","filetype":"pdf","permalink":"https://slack.test/file"}]},` +
				`{"type":"message","user":"U1","text":"parent without thread_ts","ts":"1785916850.000100","reply_count":1},` +
				`{"type":"message","user":"U1","text":"broadcast reply","ts":"1785916870.000100","thread_ts":"1785916700.000100","reply_count":1},` +
				`{"type":"message","subtype":"bot_message","bot_id":"B1","text":"","blocks":[{"type":"section","text":{"type":"mrkdwn","text":"block fallback"}}],"ts":"1785916900.000100"}` +
				`]}`
		case "/conversations.replies":
			ts := ""
			for _, parameter := range request.Parameters {
				if parameter.Name == "ts" {
					ts = parameter.Value
				}
			}
			mu.Lock()
			replyParentTS = append(replyParentTS, ts)
			mu.Unlock()
			switch ts {
			case "1785916800.000100":
				data = `{"ok":true,"messages":[{"user":"U1","text":"root","ts":"1785916800.000100"},{"user":"U2","text":"self-parent reply","ts":"1785916810.000100","thread_ts":"1785916800.000100"}]}`
			case "1785916850.000100":
				data = `{"ok":true,"messages":[{"user":"U1","text":"parent without thread_ts","ts":"1785916850.000100"},{"user":"U2","text":"absent-thread-ts reply","ts":"1785916860.000100","thread_ts":"1785916850.000100"}]}`
			default:
				data = `{"ok":true,"messages":[]}`
			}
		case "/users.info":
			data = `{"ok":false,"error":"temporarily_unavailable"}`
		default:
			t.Fatalf("unexpected endpoint %s", request.Endpoint)
		}
		encoded, _ := json.Marshal(data)
		_ = json.NewEncoder(w).Encode(proxyResponse{Status: 200, Data: encoded, Headers: map[string]string{}})
	}))
	defer server.Close()
	client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1, MaxThreadBytes: 1 << 20, MaxBatchBytes: 2 << 20})
	if err != nil {
		t.Fatal(err)
	}
	identity, err := client.IdentifySlack(context.Background(), "ca")
	if err != nil {
		t.Fatal(err)
	}
	page, err := client.ListSlackConversations(context.Background(), "ca", "", 100)
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Conversations) != 2 || page.NextCursor != "next" || page.Conversations[1].Kind != "private_channel" {
		t.Fatalf("unexpected page: %+v", page)
	}
	var rateLimitedMethods []string
	documents, used, err := client.FetchSlackDocuments(context.Background(), "ca", identity, []SlackConversation{page.Conversations[0]}, SlackImportOptions{Days: 7, MaxMessagesPerConversation: 15, IncludeThreadReplies: true, MaxProviderCalls: 20, BeforeProviderCall: func(_ context.Context, method string) error {
		rateLimitedMethods = append(rateLimitedMethods, method)
		return nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	gotReplyParentTS := slices.Clone(replyParentTS)
	mu.Unlock()
	wantReplyParentTS := []string{"1785916800.000100", "1785916850.000100"}
	if !slices.Equal(gotReplyParentTS, wantReplyParentTS) {
		t.Fatalf("reply parent timestamps=%v want=%v", gotReplyParentTS, wantReplyParentTS)
	}
	if len(documents) != 1 || used != 5 {
		t.Fatalf("documents=%d calls=%d", len(documents), used)
	}
	if strings.Join(rateLimitedMethods, ",") != "conversations.history,conversations.replies,conversations.replies,users.info,users.info" {
		t.Fatalf("rate limited methods=%v", rateLimitedMethods)
	}
	if documents[0].RemoteID != "slack:T1:C1:2026-08-05" {
		t.Fatalf("remote=%s", documents[0].RemoteID)
	}
	markdown := string(documents[0].Markdown)
	for _, value := range []string{
		"hello @channel",
		"## Reply 1785916810.000100",
		"self-parent reply",
		"## Reply 1785916860.000100",
		"absent-thread-ts reply",
		"broadcast reply",
		"block fallback",
		"Edited: true",
		"spec.pdf",
		"application/pdf",
		"https://slack.test/file",
		"Participant: U1",
		"Participant: U2",
	} {
		if !strings.Contains(markdown, value) {
			t.Fatalf("missing %q in %s", value, markdown)
		}
	}
	if strings.Contains(markdown, "download") {
		t.Fatalf("unexpected attachment download marker: %s", markdown)
	}
}

func TestSlackProxyReturnsOuterAndInnerRateLimits(t *testing.T) {
	for _, layer := range []string{"outer", "proxy", "slack"} {
		t.Run(layer, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				if layer == "proxy" {
					_ = json.NewEncoder(w).Encode(proxyResponse{Status: 429, Data: json.RawMessage(`{}`), Headers: map[string]string{"Retry-After": "61"}})
					return
				}
				if layer == "slack" {
					_ = json.NewEncoder(w).Encode(proxyResponse{Status: 200, Data: json.RawMessage(`{"ok":false,"error":"ratelimited"}`), Headers: map[string]string{"Retry-After": "61"}})
					return
				}
				w.Header().Set("Retry-After", "61")
				w.WriteHeader(http.StatusTooManyRequests)
			}))
			defer server.Close()
			client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1, MaxRetryAfter: time.Minute})
			if err != nil {
				t.Fatal(err)
			}
			_, err = client.IdentifySlack(context.Background(), "ca")
			var limited *RateLimitError
			if !errors.As(err, &limited) || limited.Operation != "auth.test" || limited.RetryAfter != 61*time.Second {
				t.Fatalf("error=%v", err)
			}
		})
	}
}

func TestSlackProxyDoesNotSendWhenAttemptReservationFails(t *testing.T) {
	requests := 0
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		requests++
	}))
	defer server.Close()
	client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client()})
	if err != nil {
		t.Fatal(err)
	}
	reservations := 0
	ctx := WithProviderAttemptReservation(context.Background(), func(context.Context) error {
		reservations++
		return ErrProviderCallBudgetExhausted
	})
	_, err = client.IdentifySlack(ctx, "ca")
	if !errors.Is(err, ErrProviderCallBudgetExhausted) {
		t.Fatalf("error=%v", err)
	}
	if reservations != 1 || requests != 0 {
		t.Fatalf("reservations=%d requests=%d", reservations, requests)
	}
}

func TestSlackHistoryPaginationUsesFifteenAndHonorsCancellation(t *testing.T) {
	var historyCalls int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request proxyRequest
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Fatal(err)
		}
		if request.Endpoint != "/conversations.history" {
			t.Fatalf("unexpected endpoint %s", request.Endpoint)
		}
		historyCalls++
		limit, cursor := "", ""
		for _, parameter := range request.Parameters {
			if parameter.Name == "limit" {
				limit = parameter.Value
			}
			if parameter.Name == "cursor" {
				cursor = parameter.Value
			}
		}
		if limit != "15" {
			t.Fatalf("history limit=%s", limit)
		}
		if historyCalls == 1 {
			data := json.RawMessage(`{"ok":true,"messages":[{"user":"U1","text":"first","ts":"1785916800.000100"}],"response_metadata":{"next_cursor":"page-2"}}`)
			_ = json.NewEncoder(w).Encode(proxyResponse{Status: 200, Data: data})
			return
		}
		if cursor != "page-2" {
			t.Fatalf("history cursor=%s", cursor)
		}
		data := json.RawMessage(`{"ok":true,"messages":[{"user":"U1","text":"second","ts":"1785916810.000100"}]}`)
		_ = json.NewEncoder(w).Encode(proxyResponse{Status: 200, Data: data})
	}))
	defer server.Close()
	client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client()})
	if err != nil {
		t.Fatal(err)
	}
	messages, calls, err := client.fetchSlackHistory(context.Background(), "ca", "C1", SlackImportOptions{Days: 7, MaxMessagesPerConversation: 30}, 2)
	if err != nil || calls != 2 || len(messages) != 2 {
		t.Fatalf("messages=%d calls=%d error=%v", len(messages), calls, err)
	}
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	_, _, err = client.fetchSlackHistory(cancelled, "ca", "C1", SlackImportOptions{Days: 7, MaxMessagesPerConversation: 15}, 1)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("cancel error=%v", err)
	}
}

func TestSlackReusesResolvedParticipantsAcrossConversations(t *testing.T) {
	t.Run("resolved", func(t *testing.T) {
		testSlackReusesParticipantsAcrossConversations(t, true)
	})
	t.Run("unavailable", func(t *testing.T) {
		testSlackReusesParticipantsAcrossConversations(t, false)
	})
}

func testSlackReusesParticipantsAcrossConversations(t *testing.T, profileAvailable bool) {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request proxyRequest
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error(err)
			return
		}
		var data json.RawMessage
		switch request.Endpoint {
		case "/conversations.history":
			data = json.RawMessage(`{"ok":true,"messages":[{"ts":"1785916800.000100","user":"U1","text":"root","reply_count":1}]}`)
		case "/conversations.replies":
			data = json.RawMessage(`{"ok":true,"messages":[{"ts":"1785916810.000100","thread_ts":"1785916800.000100","user":"U1","text":"reply"}]}`)
		case "/users.info":
			if profileAvailable {
				data = json.RawMessage(`{"ok":true,"user":{"id":"U1","profile":{"display_name":"Ada"}}}`)
			} else {
				data = json.RawMessage(`{"ok":false,"error":"user_not_found"}`)
			}
		default:
			t.Errorf("unexpected endpoint %s", request.Endpoint)
			return
		}
		_ = json.NewEncoder(w).Encode(proxyResponse{Status: http.StatusOK, Data: data})
	}))
	defer server.Close()
	client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
	if err != nil {
		t.Fatal(err)
	}
	methods := map[string]int{}
	options := SlackImportOptions{Days: 7, IncludeThreadReplies: true, MaxMessagesPerConversation: 15, MaxProviderCalls: 7}
	options.BeforeProviderCall = func(_ context.Context, method string) error {
		methods[method]++
		return nil
	}
	channels := []SlackConversation{{ID: "C1"}, {ID: "C2"}, {ID: "C3"}}
	docs, calls, err := client.FetchSlackDocuments(t.Context(), "ca", SlackIdentity{TeamID: "T1"}, channels, options)
	if err != nil || len(docs) != len(channels) || calls != 7 || methods["users.info"] != 1 {
		t.Fatalf("documents=%d calls=%d methods=%v err=%v", len(docs), calls, methods, err)
	}
	participant := "- Participant: U1\n"
	if profileAvailable {
		participant = "- Participant: Ada (`U1`)\n"
	}
	for _, doc := range docs {
		if strings.Count(string(doc.Markdown), participant) != 2 {
			t.Errorf("missing parent or reply participant in %s", doc.Markdown)
		}
	}
}

func proxyQueryParam(parameters []proxyParameter, name string) string {
	for _, parameter := range parameters {
		if parameter.Name == name {
			return parameter.Value
		}
	}
	return ""
}

func TestSlackImportContinuesAfterEmptyPages(t *testing.T) {
	for _, test := range []struct {
		name            string
		maxMessages     int
		budget          int
		includeReplies  bool
		historyHasExtra bool
		wantCalls       int
		wantLimited     bool
		wantReply       bool
	}{
		{name: "history and replies", maxMessages: 10, budget: 4, includeReplies: true, wantCalls: 4, wantReply: true},
		{name: "history budget", maxMessages: 10, budget: 1, includeReplies: true, wantCalls: 1, wantLimited: true},
		{name: "reply budget", maxMessages: 10, budget: 3, includeReplies: true, wantCalls: 3, wantLimited: true},
		{name: "stops at conversation message limit", maxMessages: 1, budget: 5, includeReplies: false, historyHasExtra: true, wantCalls: 2},
	} {
		t.Run(test.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var proxy proxyRequest
				if err := json.NewDecoder(r.Body).Decode(&proxy); err != nil {
					t.Errorf("decode proxy request: %v", err)
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				cursor := proxyQueryParam(proxy.Parameters, "cursor")
				var data string
				switch proxy.Endpoint {
				case "/conversations.history":
					switch cursor {
					case "":
						data = `{"ok":true,"messages":[],"response_metadata":{"next_cursor":"next-history"}}`
					case "next-history":
						if test.historyHasExtra {
							data = `{"ok":true,"messages":[{"text":"Later parent","ts":"1785916800.000100"}],"response_metadata":{"next_cursor":"page-3"}}`
						} else {
							data = `{"ok":true,"messages":[{"text":"Later parent","ts":"1785916800.000100","reply_count":1}]}`
						}
					default:
						t.Errorf("unexpected history cursor %q", cursor)
						w.WriteHeader(http.StatusBadRequest)
						return
					}
				case "/conversations.replies":
					switch cursor {
					case "":
						data = `{"ok":true,"messages":[],"response_metadata":{"next_cursor":"next-reply"}}`
					case "next-reply":
						data = `{"ok":true,"messages":[{"text":"Later reply","ts":"1785916810.000100","thread_ts":"1785916800.000100"}]}`
					default:
						t.Errorf("unexpected reply cursor %q", cursor)
						w.WriteHeader(http.StatusBadRequest)
						return
					}
				default:
					t.Errorf("unexpected endpoint %q", proxy.Endpoint)
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				_ = json.NewEncoder(w).Encode(proxyResponse{Status: http.StatusOK, Data: json.RawMessage(data)})
			}))
			defer server.Close()
			client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
			if err != nil {
				t.Fatal(err)
			}
			documents, calls, err := client.FetchSlackDocuments(context.Background(), "account", SlackIdentity{TeamID: "T1"}, []SlackConversation{{ID: "C1"}}, SlackImportOptions{
				Days:                       7,
				MaxMessagesPerConversation: test.maxMessages,
				MaxProviderCalls:           test.budget,
				IncludeThreadReplies:       test.includeReplies,
			})
			if test.wantLimited {
				var limited *CoverageLimitError
				if !errors.As(err, &limited) || calls != test.wantCalls {
					t.Fatalf("calls=%d err=%v; want budget error after %d calls", calls, err, test.wantCalls)
				}
				return
			}
			if err != nil || calls != test.wantCalls || len(documents) != 1 {
				t.Fatalf("documents=%d calls=%d err=%v; want 1 document and %d calls", len(documents), calls, err, test.wantCalls)
			}
			markdown := string(documents[0].Markdown)
			if !strings.Contains(markdown, "Later parent") {
				t.Fatalf("later parent missing from %s", markdown)
			}
			if test.wantReply && !strings.Contains(markdown, "Later reply") {
				t.Fatalf("later reply missing from %s", markdown)
			}
		})
	}
}

func TestSlackPaginationStopsOnWhitespaceCursor(t *testing.T) {
	for _, test := range []struct {
		name     string
		endpoint string
		payload  string
		wantLen  int
	}{
		{
			name:     "history empty page",
			endpoint: "/conversations.history",
			payload:  `{"ok":true,"messages":[],"response_metadata":{"next_cursor":"   \t "}}`,
			wantLen:  0,
		},
		{
			name:     "history non-empty page",
			endpoint: "/conversations.history",
			payload:  `{"ok":true,"messages":[{"text":"Only page","ts":"1785916800.000100"}],"response_metadata":{"next_cursor":"   "}}`,
			wantLen:  1,
		},
		{
			name:     "replies empty page",
			endpoint: "/conversations.replies",
			payload:  `{"ok":true,"messages":[],"response_metadata":{"next_cursor":"   \t "}}`,
			wantLen:  0,
		},
		{
			name:     "replies non-empty page",
			endpoint: "/conversations.replies",
			payload:  `{"ok":true,"messages":[{"text":"Parent","ts":"1785916800.000100"},{"text":"Only reply","ts":"1785916810.000100","thread_ts":"1785916800.000100"}],"response_metadata":{"next_cursor":"   "}}`,
			wantLen:  1,
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			var mu sync.Mutex
			requests := 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var proxy proxyRequest
				if err := json.NewDecoder(r.Body).Decode(&proxy); err != nil {
					t.Errorf("decode proxy request: %v", err)
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				if proxy.Endpoint != test.endpoint {
					t.Errorf("endpoint=%q want %q", proxy.Endpoint, test.endpoint)
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				mu.Lock()
				requests++
				callNum := requests
				mu.Unlock()
				if callNum > 1 {
					t.Errorf("unexpected extra request %d with cursor %q", callNum, proxyQueryParam(proxy.Parameters, "cursor"))
					w.WriteHeader(http.StatusInternalServerError)
					return
				}
				_ = json.NewEncoder(w).Encode(proxyResponse{Status: http.StatusOK, Data: json.RawMessage(test.payload)})
			}))
			defer server.Close()
			client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
			if err != nil {
				t.Fatal(err)
			}
			options := SlackImportOptions{Days: 7, MaxMessagesPerConversation: 10, MaxProviderCalls: 5}
			if test.endpoint == "/conversations.history" {
				messages, calls, err := client.fetchSlackHistory(context.Background(), "account", "C1", options, 5)
				if err != nil || calls != 1 || len(messages) != test.wantLen {
					t.Fatalf("messages=%d calls=%d err=%v; want %d messages, 1 call, nil err", len(messages), calls, err, test.wantLen)
				}
			} else {
				replies, err := client.fetchSlackReplies(context.Background(), "account", "C1", "1785916800.000100", options, 5)
				if err != nil || replies.calls != 1 || len(replies.messages) != test.wantLen {
					t.Fatalf("replies=%d calls=%d err=%v; want %d replies, 1 call, nil err", len(replies.messages), replies.calls, err, test.wantLen)
				}
			}
		})
	}
}

func TestSlackPaginationRejectsRepeatedOrCyclicCursor(t *testing.T) {
	for _, test := range []struct {
		name           string
		includeReplies bool
		historyPages   []string
		replyPages     []string
		wantCalls      int
	}{
		{
			name: "history immediate repeat on empty pages",
			historyPages: []string{
				`{"ok":true,"messages":[],"response_metadata":{"next_cursor":"c1"}}`,
				`{"ok":true,"messages":[],"response_metadata":{"next_cursor":"c1"}}`,
			},
			wantCalls: 2,
		},
		{
			name: "history multi-page cycle on non-empty pages",
			historyPages: []string{
				`{"ok":true,"messages":[{"text":"first","ts":"1785916800.000100"}],"response_metadata":{"next_cursor":"c1"}}`,
				`{"ok":true,"messages":[{"text":"second","ts":"1785916810.000100"}],"response_metadata":{"next_cursor":"c2"}}`,
				`{"ok":true,"messages":[{"text":"third","ts":"1785916820.000100"}],"response_metadata":{"next_cursor":" c1 "}}`,
			},
			wantCalls: 3,
		},
		{
			name:           "replies immediate repeat on empty pages",
			includeReplies: true,
			historyPages: []string{
				`{"ok":true,"messages":[{"text":"parent","ts":"1785916800.000100","reply_count":1}]}`,
			},
			replyPages: []string{
				`{"ok":true,"messages":[],"response_metadata":{"next_cursor":"r1"}}`,
				`{"ok":true,"messages":[],"response_metadata":{"next_cursor":"r1"}}`,
			},
			wantCalls: 3,
		},
		{
			name:           "replies multi-page cycle on non-empty pages",
			includeReplies: true,
			historyPages: []string{
				`{"ok":true,"messages":[{"text":"parent","ts":"1785916800.000100","reply_count":1}]}`,
			},
			replyPages: []string{
				`{"ok":true,"messages":[{"text":"reply 1","ts":"1785916810.000100","thread_ts":"1785916800.000100"}],"response_metadata":{"next_cursor":"r1"}}`,
				`{"ok":true,"messages":[{"text":"reply 2","ts":"1785916820.000100","thread_ts":"1785916800.000100"}],"response_metadata":{"next_cursor":"r2"}}`,
				`{"ok":true,"messages":[{"text":"reply 3","ts":"1785916830.000100","thread_ts":"1785916800.000100"}],"response_metadata":{"next_cursor":" r1 "}}`,
			},
			wantCalls: 4,
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			var mu sync.Mutex
			historyIdx, replyIdx := 0, 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var proxy proxyRequest
				if err := json.NewDecoder(r.Body).Decode(&proxy); err != nil {
					t.Errorf("decode proxy request: %v", err)
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				mu.Lock()
				var payload string
				switch proxy.Endpoint {
				case "/conversations.history":
					if historyIdx >= len(test.historyPages) {
						mu.Unlock()
						t.Errorf("unexpected extra history call %d", historyIdx+1)
						w.WriteHeader(http.StatusInternalServerError)
						return
					}
					payload = test.historyPages[historyIdx]
					historyIdx++
				case "/conversations.replies":
					if replyIdx >= len(test.replyPages) {
						mu.Unlock()
						t.Errorf("unexpected extra reply call %d", replyIdx+1)
						w.WriteHeader(http.StatusInternalServerError)
						return
					}
					payload = test.replyPages[replyIdx]
					replyIdx++
				default:
					mu.Unlock()
					t.Errorf("unexpected endpoint %q", proxy.Endpoint)
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				mu.Unlock()
				_ = json.NewEncoder(w).Encode(proxyResponse{Status: http.StatusOK, Data: json.RawMessage(payload)})
			}))
			defer server.Close()
			client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
			if err != nil {
				t.Fatal(err)
			}
			_, calls, err := client.FetchSlackDocuments(context.Background(), "account", SlackIdentity{TeamID: "T1"}, []SlackConversation{{ID: "C1"}}, SlackImportOptions{
				Days:                       7,
				MaxMessagesPerConversation: 10,
				MaxProviderCalls:           10,
				IncludeThreadReplies:       test.includeReplies,
			})
			if !errors.Is(err, ErrSlackPageTokenInvalid) {
				t.Fatalf("err=%v; want ErrSlackPageTokenInvalid", err)
			}
			if calls != test.wantCalls {
				t.Fatalf("calls=%d want %d (must not exhaust call budget)", calls, test.wantCalls)
			}
		})
	}
}
