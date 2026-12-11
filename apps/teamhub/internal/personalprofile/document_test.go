package personalprofile

import (
	"bytes"
	"errors"
	"strings"
	"testing"
)

func testDocument() Document {
	return Document{
		Name: "Lin Zhou",
		Background: Background{
			Overview: "Product design lead.",
			Timeline: []TimelineEntry{
				{Period: "2014–2018", Organization: "Tongji University", Place: "Shanghai", Role: "BA, Industrial Design"},
				{Period: "2019–Present", Organization: "Acme", Role: "Design lead", Description: "Leads the design system.", Details: []string{"Owns the component library"}},
				{Period: "2018", Organization: "Studio", Description: "Freelance work."},
			},
			Points: []Point{{Title: "Current work", Text: "Runs weekly critiques."}},
		},
		CommunicationStyle: Module{Overview: "Direct and brief."},
		WorkingStyle:       Module{Points: []Point{{Title: "Planning", Items: []string{"Writes plans first", "Reviews daily"}}}},
		Preferences:        Module{Overview: "Prefers async updates."},
		WritingStyle:       Module{Overview: "Short sentences."},
	}
}

func TestRenderProfileMarkdownProducesFixedShape(t *testing.T) {
	doc, err := NormalizeDocument(testDocument())
	if err != nil {
		t.Fatal(err)
	}
	want := `# Lin Zhou

## Background

Product design lead.

### Timeline

- 2014–2018 · Tongji University · Shanghai
  BA, Industrial Design
- 2019–Present · Acme
  Design lead | Leads the design system.
  - Owns the component library
- 2018 · Studio
  Freelance work.

### Current work

Runs weekly critiques.

## Communication Style

Direct and brief.

## Working Style

### Planning

- Writes plans first
- Reviews daily

## Preferences

Prefers async updates.

## Writing Style

Short sentences.`
	if got := renderProfileMarkdown(doc); got != want {
		t.Fatalf("rendered:\n%s", got)
	}
}

func TestRenderProfileMarkdownSplitsEmploymentAndEducation(t *testing.T) {
	doc := testDocument()
	doc.Background.Timeline = []TimelineEntry{
		{Kind: TimelineKindEmployment, Period: "2019–Present", Organization: "Acme", Role: "Design lead"},
		{Kind: "work", Period: "", Organization: "Studio", Description: "Freelance work."},
		{Kind: TimelineKindEmployment, Period: "", Organization: "Research Lab", Place: "Beijing", Role: "Intern"},
		{Kind: TimelineKindEducation, Period: "2014–2018", Organization: "Tongji University", Place: "Shanghai", Role: "BA, Industrial Design"},
	}
	normalized, err := NormalizeDocument(doc)
	if err != nil {
		t.Fatal(err)
	}
	if normalized.Background.Timeline[1].Kind != TimelineKindEmployment {
		t.Fatalf("expected work alias to normalize to employment, got %q", normalized.Background.Timeline[1].Kind)
	}
	got := renderProfileMarkdown(normalized)
	for _, want := range []string{
		"\n### Employment\n\n- 2019–Present · Acme\n  Design lead\n- Studio\n  Freelance work.\n- · Research Lab · Beijing\n  Intern\n",
		"\n### Education\n\n- 2014–2018 · Tongji University · Shanghai\n  BA, Industrial Design\n",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("missing section %q in:\n%s", want, got)
		}
	}
	if strings.Contains(got, "### Timeline") {
		t.Fatalf("unexpected untyped timeline heading in:\n%s", got)
	}
}

func TestNormalizeDocumentTrimsAndCanonicalizes(t *testing.T) {
	doc := testDocument()
	doc.Name = "  \u9879\u76ee Lin  "
	doc.Preferences.Points = nil
	normalized, err := NormalizeDocument(doc)
	if err != nil {
		t.Fatal(err)
	}
	if normalized.Name != "\u9879\u76ee Lin" || normalized.Preferences.Points == nil {
		t.Fatalf("normalized=%+v", normalized)
	}
	again, err := NormalizeDocument(normalized)
	if err != nil || string(CanonicalJSON(again)) != string(CanonicalJSON(normalized)) {
		t.Fatalf("normalization is not idempotent: %v", err)
	}
}

func TestNormalizeAndLegacyRevisionSanitizeUpperBoundPeriods(t *testing.T) {
	doc := testDocument()
	doc.Background.Timeline = []TimelineEntry{
		{Kind: TimelineKindEmployment, Period: "≤2020", Organization: "Pure Upper"},
		{Kind: TimelineKindEmployment, Period: "<= 2019", Organization: "ASCII Upper"},
		{Kind: TimelineKindEmployment, Period: "–≤2020", Organization: "Dash Upper"},
		{Kind: TimelineKindEmployment, Period: "2019–≤2023", Organization: "Range Upper"},
		{Kind: TimelineKindEmployment, Period: "≤2019–2023", Organization: "Leading Range Upper"},
		{Kind: TimelineKindEmployment, Period: "≤2019–Present", Organization: "Ongoing"},
		{Kind: TimelineKindEmployment, Period: "2018–≤2018", Organization: "Same Year"},
		{Kind: TimelineKindEducation, Period: "2014–2018", Organization: "Exact Range"},
		{Kind: TimelineKindEducation, Period: "", Organization: "Undated"},
	}
	doc.Background.Overview = "Held internships ≤2020 and worked 2019–≤2023 (SLA - <= 50ms)."
	doc.CommunicationStyle.Overview = "Prefers replies in ≤ 3 bullets and keeps PRs <= 1000 lines (<= 10000 chars)."
	normalized, err := NormalizeDocument(doc)
	if err != nil {
		t.Fatal(err)
	}
	if normalized.Background.Overview != "Held internships 2020 and worked 2019–2023 (SLA - <= 50ms)." {
		t.Fatalf("overview=%q", normalized.Background.Overview)
	}
	if normalized.CommunicationStyle.Overview != "Prefers replies in ≤ 3 bullets and keeps PRs <= 1000 lines (<= 10000 chars)." {
		t.Fatalf("communication_style.overview=%q", normalized.CommunicationStyle.Overview)
	}
	for i, entry := range normalized.Background.Timeline {
		if upperBoundPeriodRe.MatchString(entry.Period) {
			t.Fatalf("timeline[%d].period still contains upper bound: %q", i, entry.Period)
		}
	}
	got := make([]string, len(normalized.Background.Timeline))
	for i, e := range normalized.Background.Timeline {
		got[i] = e.Period
	}
	want := []string{"–2020", "–2019", "–2020", "2019–2023", "2019–2023", "2019–Present", "2018", "2014–2018", ""}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("period[%d]=%q, want %q (all=%v)", i, got[i], want[i], got)
		}
	}

	rev := Revision{
		Profile:  doc,
		Markdown: "- ≤2020 · Pure Upper\n- 2019–≤2023 · Range Upper\n",
	}
	rawJSON := CanonicalJSON(rev.Profile)
	sanitizeLegacyRevision(&rev)
	if bytes.Equal(rawJSON, CanonicalJSON(rev.Profile)) {
		t.Fatal("expected legacy revision sanitization to change canonical JSON so writes persist clean revisions")
	}
	if rev.Profile.Background.Timeline[0].Period != "–2020" || rev.Profile.Background.Timeline[3].Period != "2019–2023" {
		t.Fatalf("legacy revision periods not sanitized: %+v", rev.Profile.Background.Timeline)
	}
	if proseYearUpperBoundRe.MatchString(rev.Markdown) {
		t.Fatalf("legacy revision markdown still contains date upper bound:\n%s", rev.Markdown)
	}
}

func TestNormalizeDocumentAllowsPartialModulesAndOmitsEmptyMarkdownSections(t *testing.T) {
	doc := Document{
		Name:       "Lin Zhou",
		Background: Background{Overview: "Product design lead."},
	}
	normalized, err := NormalizeDocument(doc)
	if err != nil {
		t.Fatalf("partial profile should be valid: %v", err)
	}
	got := renderProfileMarkdown(normalized)
	want := "# Lin Zhou\n\n## Background\n\nProduct design lead."
	if got != want {
		t.Fatalf("rendered:\n%s\nwant:\n%s", got, want)
	}
	parsed, err := ParseProfileMarkdown(got, normalized.Name)
	if err != nil {
		t.Fatalf("ParseProfileMarkdown round-trip failed: %v", err)
	}
	roundTripped, err := NormalizeDocument(parsed)
	if err != nil || string(CanonicalJSON(roundTripped)) != string(CanonicalJSON(normalized)) {
		t.Fatalf("round-trip mismatch: err=%v got=%s want=%s", err, CanonicalJSON(roundTripped), CanonicalJSON(normalized))
	}
}

func TestNormalizeDocumentRejectsInvalidFields(t *testing.T) {
	cases := []struct {
		name  string
		edit  func(*Document)
		code  DocumentErrorCode
		field string
	}{
		{"all modules empty", func(d *Document) {
			d.Background = Background{}
			d.CommunicationStyle = Module{Overview: "  "}
			d.WorkingStyle = Module{}
			d.Preferences = Module{}
			d.WritingStyle = Module{}
		}, ModuleEmpty, "profile"},
		{"missing name", func(d *Document) { d.Name = "" }, DocumentInvalid, "name"},
		{"heading line", func(d *Document) { d.Preferences.Overview = "Fine\n## Injected" }, DocumentInvalid, "preferences.overview"},
		{"script", func(d *Document) { d.Background.Overview = "<SCRIPT>x</script>" }, DocumentInvalid, "background.overview"},
		{"image", func(d *Document) { d.CommunicationStyle.Overview = "![x](y)" }, DocumentInvalid, "communication_style.overview"},
		{"line break in title", func(d *Document) { d.Background.Points[0].Title = "a\nb" }, DocumentInvalid, "background.points[0].title"},
		{"point without content", func(d *Document) { d.Background.Points[0].Text = "" }, DocumentInvalid, "background.points[0]"},
		{"timeline too long", func(d *Document) {
			d.Background.Timeline = make([]TimelineEntry, 41)
			for i := range d.Background.Timeline {
				d.Background.Timeline[i] = TimelineEntry{Period: "2020", Organization: "Acme"}
			}
		}, DocumentInvalid, "background.timeline"},
		{"too many details", func(d *Document) { d.Background.Timeline[1].Details = []string{"a", "b", "c", "d"} }, DocumentInvalid, "background.timeline[1].details"},
		{"invalid timeline kind", func(d *Document) { d.Background.Timeline[0].Kind = "hobby" }, DocumentInvalid, "background.timeline[0].kind"},
		{"invalid utf8", func(d *Document) { d.WritingStyle.Overview = "\xff" }, DocumentInvalid, "writing_style.overview"},
		{"oversized render", func(d *Document) {
			d.Background.Points = nil
			for i := 0; i < 20; i++ {
				d.Background.Points = append(d.Background.Points, Point{Title: "p", Text: strings.Repeat("x", 4000)})
				d.Preferences.Points = append(d.Preferences.Points, Point{Title: "p", Text: strings.Repeat("x", 4000)})
			}
		}, DocumentInvalid, "profile"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			doc := testDocument()
			tc.edit(&doc)
			_, err := NormalizeDocument(doc)
			var documentErr *DocumentError
			if !errors.As(err, &documentErr) || documentErr.Code != tc.code || documentErr.Field != tc.field || !errors.Is(err, ErrInvalid) {
				t.Fatalf("err=%v", err)
			}
		})
	}
}
