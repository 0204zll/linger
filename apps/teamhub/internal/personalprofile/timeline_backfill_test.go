package personalprofile

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
)

func TestNeedsTimelineBackfillAndJobOpts(t *testing.T) {
	t.Parallel()
	if NeedsTimelineBackfill(Document{Name: "Alex"}) {
		t.Fatal("empty timeline should not need backfill")
	}
	if NeedsTimelineBackfill(Document{Name: "Alex", Background: Background{Timeline: []TimelineEntry{{Kind: TimelineKindEmployment, Period: "Present", Organization: "Acme"}}}}) {
		t.Fatal("typed timeline should not need backfill")
	}
	if !NeedsTimelineBackfill(Document{Name: "Alex", Background: Background{Timeline: []TimelineEntry{{Kind: "  ", Period: "2020", Organization: "Acme"}}}}) {
		t.Fatal("blank kind should need backfill")
	}
	opts := (TimelineBackfillArgs{}).InsertOpts()
	if opts.Queue != jobs.QueueGeneration || opts.Priority != 4 || opts.MaxAttempts != 2 || !reflect.DeepEqual(opts.UniqueOpts, jobs.UniqueUnfinishedOrRetrying) {
		t.Fatalf("unexpected insert opts: %+v", opts)
	}
	if (&timelineBackfillWorker{}).Timeout(nil) <= roomagent.ModelCallWait {
		t.Fatal("worker timeout must exceed roomagent.ModelCallWait")
	}
}

func TestApplyTimelineBackfillDecisionsReconstructsFoldsAndSorts(t *testing.T) {
	t.Parallel()
	input := []TimelineEntry{
		{Period: "≤2019", Organization: "State U", Role: "BS", Details: []string{}},
		{Period: "2024", Organization: "Project Nimbus", Role: "Lead", Details: []string{}},
		{Kind: TimelineKindEmployment, Period: "Present", Organization: "Cedar Labs", Place: "Seattle", Role: "Engineer", Details: []string{"Leads storage."}},
		{Period: "2020–≤2023", Organization: "Beta Cloud", Role: "SWE", Details: []string{}},
	}
	got, err := applyTimelineBackfillDecisions(input, []timelineBackfillDecision{
		{Index: 0, Action: "keep", Kind: TimelineKindEducation, FoldIntoIndex: -1},
		{Index: 1, Action: "remove", Reason: "paper_or_project", FoldIntoIndex: 2, FoldDetail: "Led Project Nimbus."},
		{Index: 2, Action: "keep", Kind: TimelineKindEmployment, FoldIntoIndex: -1},
		{Index: 3, Action: "keep", Kind: TimelineKindEmployment, FoldIntoIndex: -1},
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(got) != 3 || got[0].Organization != "Cedar Labs" || got[1].Organization != "Beta Cloud" || got[2].Organization != "State U" {
		t.Fatalf("unexpected order/result: %+v", got)
	}
	if got[1].Period != "2020–2023" || got[2].Period != "–2019" || got[2].Place != "" {
		t.Fatalf("unexpected sanitized periods/fields: %+v", got)
	}
	if !reflect.DeepEqual(got[0].Details, []string{"Leads storage.", "Led Project Nimbus."}) {
		t.Fatalf("unexpected folded details: %v", got[0].Details)
	}
}

func TestApplyTimelineBackfillDecisionsGuards(t *testing.T) {
	t.Parallel()
	base := []TimelineEntry{
		{Kind: TimelineKindEmployment, Period: "Present", Organization: "Cedar Labs"},
		{Period: "2020", Organization: "Other"},
	}
	// Deferred leaves revision untouched.
	if _, err := applyTimelineBackfillDecisions(base, []timelineBackfillDecision{
		{Index: 0, Action: "keep", Kind: TimelineKindEmployment, FoldIntoIndex: -1},
		{Index: 1, Action: "defer", Reason: "ambiguous", FoldIntoIndex: -1},
	}); !errors.Is(err, ErrTimelineBackfillDeferred) {
		t.Fatalf("expected ErrTimelineBackfillDeferred, got %v", err)
	}
	// Rejects reclassifying typed entry, missing index, and blank organization (no silent drop).
	for _, bad := range [][]timelineBackfillDecision{
		{{Index: 0, Action: "keep", Kind: TimelineKindEducation, FoldIntoIndex: -1}, {Index: 1, Action: "keep", Kind: TimelineKindEmployment, FoldIntoIndex: -1}},
		{{Index: 0, Action: "keep", Kind: TimelineKindEmployment, FoldIntoIndex: -1}},
	} {
		if _, err := applyTimelineBackfillDecisions(base, bad); err == nil {
			t.Fatalf("expected error for %+v", bad)
		}
	}
	if _, err := applyTimelineBackfillDecisions([]TimelineEntry{{Period: "2020", Organization: ""}}, []timelineBackfillDecision{
		{Index: 0, Action: "keep", Kind: TimelineKindEmployment, FoldIntoIndex: -1},
	}); err == nil {
		t.Fatal("expected blank organization to fail rather than silently drop")
	}
	// Undated entries with an organization are preserved cleanly.
	undated, err := applyTimelineBackfillDecisions([]TimelineEntry{{Period: "", Organization: "Acme", Role: "Intern"}}, []timelineBackfillDecision{
		{Index: 0, Action: "keep", Kind: TimelineKindEmployment, FoldIntoIndex: -1},
	})
	if err != nil || len(undated) != 1 || undated[0].Period != "" || undated[0].Kind != TimelineKindEmployment {
		t.Fatalf("expected undated entry to be kept, got %+v err=%v", undated, err)
	}
	// Rejects folding conference_or_event into a kept employer.
	if _, err := applyTimelineBackfillDecisions([]TimelineEntry{
		{Kind: TimelineKindEmployment, Period: "Present", Organization: "Cedar Labs"},
		{Period: "2024", Organization: "NeurIPS"},
	}, []timelineBackfillDecision{
		{Index: 0, Action: "keep", Kind: TimelineKindEmployment, FoldIntoIndex: -1},
		{Index: 1, Action: "remove", Reason: "conference_or_event", FoldIntoIndex: 0, FoldDetail: "Reviewed papers."},
	}); err == nil {
		t.Fatal("expected conference_or_event fold to be rejected")
	}
	// Defers instead of silently dropping the second fold when details hit maxTimelineDetails.
	if _, err := applyTimelineBackfillDecisions([]TimelineEntry{
		{Kind: TimelineKindEmployment, Period: "Present", Organization: "Cedar Labs", Details: []string{"Detail 1.", "Detail 2."}},
		{Period: "2024", Organization: "Project A"},
		{Period: "2024", Organization: "Project B"},
	}, []timelineBackfillDecision{
		{Index: 0, Action: "keep", Kind: TimelineKindEmployment, FoldIntoIndex: -1},
		{Index: 1, Action: "remove", Reason: "paper_or_project", FoldIntoIndex: 0, FoldDetail: "Built Project A."},
		{Index: 2, Action: "remove", Reason: "paper_or_project", FoldIntoIndex: 0, FoldDetail: "Built Project B."},
	}); !errors.Is(err, ErrTimelineBackfillDeferred) {
		t.Fatalf("expected ErrTimelineBackfillDeferred on competing folds, got %v", err)
	}
}

func TestSortTimelineNewestFirstMatchesWebOrder(t *testing.T) {
	t.Parallel()
	input := []TimelineEntry{
		{Kind: TimelineKindEmployment, Period: "", Organization: "Blank Period Org"},
		{Kind: TimelineKindEmployment, Period: "Undated", Organization: "Undated Org"},
		{Kind: TimelineKindEmployment, Period: "2019–≤2024", Organization: "Ranged Org"},
		{Kind: TimelineKindEmployment, Period: "2020", Organization: "Start Only"},
		{Kind: TimelineKindEmployment, Period: "≤2020", Organization: "Upper Bound"},
		{Kind: TimelineKindEmployment, Period: "–2018", Organization: "Old End"},
		{Kind: TimelineKindEmployment, Period: "2021–Present", Organization: "Dated Current"},
		{Kind: TimelineKindEmployment, Period: "–2024", Organization: "End Only 2024"},
		{Kind: TimelineKindEmployment, Period: "Present", Organization: "Bare Current"},
		{Kind: TimelineKindEmployment, Period: "2019–Present", Organization: "Earlier Current"},
	}
	got := sortTimelineNewestFirst(input)
	periods := make([]string, len(got))
	for i, e := range got {
		periods[i] = e.Period
	}
	want := []string{"Present", "2021–Present", "2019–Present", "–2024", "2019–≤2024", "2020", "≤2020", "–2018", "", "Undated"}
	if !reflect.DeepEqual(periods, want) {
		t.Fatalf("sorted periods=%v, want %v", periods, want)
	}
}

func TestHTTPGeneratorBackfillTimelineRoundTripAndErrors(t *testing.T) {
	t.Parallel()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.Header.Get("X-Case") {
		default:
			_, _ = w.Write([]byte(`{"model":"codex","output":{"decisions":[{"index":0,"action":"keep","kind":"education","reason":"","fold_into_index":-1,"fold_detail":""}]}}`))
		}
	}))
	defer server.Close()
	models, err := roomagent.NewModelCallClient(server.URL, "test-key")
	if err != nil {
		t.Fatal(err)
	}
	got, err := NewHTTPGenerator(models, time.Minute).BackfillTimeline(context.Background(), TimelineBackfillRequest{
		TenantID: "tenant_1", OwnerActorID: "actor_1", RevisionID: "rev_1",
		Timeline: []TimelineEntry{{Period: "≤2019", Organization: "State U"}},
	})
	if err != nil || len(got) != 1 || got[0].Kind != TimelineKindEducation || got[0].Period != "–2019" {
		t.Fatalf("unexpected result: got=%+v err=%v", got, err)
	}

	offline := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":{"code":"LOCAL_COMPUTER_OFFLINE","message":"offline","request_id":"r1"}}`))
	}))
	defer offline.Close()
	offlineModels, _ := roomagent.NewModelCallClient(offline.URL, "test-key")
	if _, err := NewHTTPGenerator(offlineModels, time.Minute).BackfillTimeline(context.Background(), TimelineBackfillRequest{
		TenantID: "tenant_1", OwnerActorID: "actor_1", RevisionID: "rev_1",
		Timeline: []TimelineEntry{{Period: "2020", Organization: "Acme"}},
	}); !errors.Is(err, roomagent.ErrModelCallComputerOffline) {
		t.Fatalf("expected ErrModelCallComputerOffline, got %v", err)
	}
}
