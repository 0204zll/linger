package personalprofile

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"
)

// Document is the structured Personal Profile. TeamHub owns its Markdown
// rendering; readers use the fields, never the rendered headings.
type Document struct {
	Name               string     `json:"name"`
	Background         Background `json:"background"`
	CommunicationStyle Module     `json:"communication_style"`
	WorkingStyle       Module     `json:"working_style"`
	Preferences        Module     `json:"preferences"`
	WritingStyle       Module     `json:"writing_style"`
}

// Module is one Profile module: an overview paragraph and topical points.
type Module struct {
	Overview string  `json:"overview"`
	Points   []Point `json:"points"`
}

// Background is the Background module plus its education and work timeline.
type Background struct {
	Overview string          `json:"overview"`
	Points   []Point         `json:"points"`
	Timeline []TimelineEntry `json:"timeline"`
}

// Point keeps the generated contract's field order so the app layer can
// convert it directly.
type Point struct {
	Items []string `json:"items"`
	Text  string   `json:"text"`
	Title string   `json:"title"`
}

// Timeline entry kinds separate employment history from education history.
const (
	// TimelineKindEmployment marks a formal work position such as a job,
	// internship, founding role, faculty or research appointment, or ongoing
	// consulting or independent practice.
	TimelineKindEmployment = "employment"
	// TimelineKindEducation marks a school, degree, or academic program entry.
	TimelineKindEducation = "education"
)

// TimelineEntry represents one employment or education entry. Organization is
// required; an empty Kind, Period, Place, Role or Description means the value
// is unknown.
type TimelineEntry struct {
	Description  string   `json:"description"`
	Details      []string `json:"details"`
	Kind         string   `json:"kind,omitempty"`
	Organization string   `json:"organization"`
	Period       string   `json:"period"`
	Place        string   `json:"place"`
	Role         string   `json:"role"`
}

// DocumentErrorCode classifies why a submitted Document was rejected.
type DocumentErrorCode string

// The codes a rejected Document reports, one per failed rule.
const (
	// DocumentInvalid marks a Document whose shape or a field fails validation.
	DocumentInvalid DocumentErrorCode = "profile_document_invalid"
	// ModuleEmpty marks a required module that carries no content.
	ModuleEmpty DocumentErrorCode = "profile_module_empty"
)

// DocumentError names the rejected field; it matches ErrInvalid.
type DocumentError struct {
	Code  DocumentErrorCode
	Field string
}

func (e *DocumentError) Error() string {
	return fmt.Sprintf("personal profile document %s: %s", e.Code, e.Field)
}

func (e *DocumentError) Unwrap() error { return ErrInvalid }

const (
	maxRenderedProfileBytes = 100_000
	maxModulePoints         = 20
	maxPointItems           = 20
	maxTimelineEntries      = 40
	maxTimelineDetails      = 3
)

// Headings belong to the renderer only; no reader parses them.
const (
	headingBackground         = "Background"
	headingTimeline           = "Timeline"
	headingEmployment         = "Employment"
	headingEducation          = "Education"
	headingCommunicationStyle = "Communication Style"
	headingWorkingStyle       = "Working Style"
	headingPreferences        = "Preferences"
	headingWritingStyle       = "Writing Style"
)

// NormalizeDocument trims every text field, replaces absent lists with empty
// ones, and validates the result. Individual modules may be empty so a Profile
// can grow incrementally from chat without fabricated filler, while at least
// one module must carry content. Both write paths call it before rendering,
// so equal normalized documents have equal canonical JSON.
func NormalizeDocument(doc Document) (Document, error) {
	v := &documentValidator{}
	out := Document{Name: v.line("name", doc.Name, 1, 200)}
	out.Background = Background{
		Overview: v.paragraph("background.overview", doc.Background.Overview),
		Points:   v.points("background.points", doc.Background.Points),
		Timeline: v.timeline("background.timeline", doc.Background.Timeline),
	}
	out.CommunicationStyle = v.module("communication_style", doc.CommunicationStyle)
	out.WorkingStyle = v.module("working_style", doc.WorkingStyle)
	out.Preferences = v.module("preferences", doc.Preferences)
	out.WritingStyle = v.module("writing_style", doc.WritingStyle)
	if v.err == nil && !documentHasContent(out) {
		v.fail(ModuleEmpty, "profile")
	}
	if v.err != nil {
		return Document{}, v.err
	}
	rendered := renderProfileMarkdown(out)
	if len(rendered) > maxRenderedProfileBytes || proseYearUpperBoundRe.MatchString(rendered) {
		return Document{}, &DocumentError{Code: DocumentInvalid, Field: "profile"}
	}
	for i, entry := range out.Background.Timeline {
		if upperBoundPeriodRe.MatchString(entry.Period) {
			return Document{}, &DocumentError{Code: DocumentInvalid, Field: fmt.Sprintf("background.timeline[%d].period", i)}
		}
	}
	return out, nil
}

func backgroundHasContent(b Background) bool {
	return b.Overview != "" || len(b.Points) > 0 || len(b.Timeline) > 0
}

func moduleHasContent(m Module) bool {
	return m.Overview != "" || len(m.Points) > 0
}

func documentHasContent(doc Document) bool {
	return backgroundHasContent(doc.Background) ||
		moduleHasContent(doc.CommunicationStyle) ||
		moduleHasContent(doc.WorkingStyle) ||
		moduleHasContent(doc.Preferences) ||
		moduleHasContent(doc.WritingStyle)
}

// CanonicalJSON is the stored and compared form of a normalized Document.
func CanonicalJSON(doc Document) []byte {
	encoded, _ := json.Marshal(doc)
	return encoded
}

type documentValidator struct {
	err *DocumentError
}

func (v *documentValidator) fail(code DocumentErrorCode, field string) {
	if v.err == nil {
		v.err = &DocumentError{Code: code, Field: field}
	}
}

// text validates one plain-text field. Headings, scripts, and images would let
// field content change the rendered document's structure or safety.
func (v *documentValidator) text(field, value string, minRunes, maxRunes int, multiline bool) string {
	value = strings.TrimSpace(sanitizeProfileText(value))
	count := utf8.RuneCountInString(value)
	lower := strings.ToLower(value)
	switch {
	case !utf8.ValidString(value), count < minRunes, count > maxRunes,
		strings.Contains(lower, "<script"), strings.Contains(value, "!["),
		!multiline && strings.ContainsAny(value, "\r\n"):
		v.fail(DocumentInvalid, field)
		return value
	}
	for _, line := range strings.Split(value, "\n") {
		if strings.HasPrefix(strings.TrimLeft(line, " \t"), "#") {
			v.fail(DocumentInvalid, field)
		}
	}
	return value
}

func (v *documentValidator) line(field, value string, minRunes, maxRunes int) string {
	return v.text(field, value, minRunes, maxRunes, false)
}

func (v *documentValidator) paragraph(field, value string) string {
	return v.text(field, value, 0, 4000, true)
}

func (v *documentValidator) list(field string, values []string, maxItems, maxRunes int) []string {
	if len(values) > maxItems {
		v.fail(DocumentInvalid, field)
	}
	out := make([]string, 0, len(values))
	for i, value := range values {
		out = append(out, v.line(fmt.Sprintf("%s[%d]", field, i), value, 1, maxRunes))
	}
	return out
}

func (v *documentValidator) points(field string, values []Point) []Point {
	if len(values) > maxModulePoints {
		v.fail(DocumentInvalid, field)
	}
	out := make([]Point, 0, len(values))
	for i, value := range values {
		path := fmt.Sprintf("%s[%d]", field, i)
		point := Point{
			Title: v.line(path+".title", value.Title, 1, 200),
			Text:  v.paragraph(path+".text", value.Text),
			Items: v.list(path+".items", value.Items, maxPointItems, 1000),
		}
		if point.Text == "" && len(point.Items) == 0 {
			v.fail(DocumentInvalid, path)
		}
		out = append(out, point)
	}
	return out
}

var (
	upperBoundPeriodRe     = regexp.MustCompile(`(?:≤|≦|<=)`)
	rangeUpperBoundRe      = regexp.MustCompile(`(\d{4}(?:[./-]\d{1,2})?)\s*[–—-]\s*(?:≤|≦|<=)\s*`)
	leadingUpperBoundRe    = regexp.MustCompile(`^\s*(?:[–—-]\s*)?(?:≤|≦|<=)\s*`)
	anyUpperBoundRe        = regexp.MustCompile(`(?:≤|≦|<=)\s*`)
	proseRangeUpperBoundRe = regexp.MustCompile(`\b((?:19|20)\d{2}(?:[./-]\d{1,2})?)\s*[–—-]\s*(?:≤|≦|<=)\s*((?:19|20)\d{2})\b`)
	proseYearUpperBoundRe  = regexp.MustCompile(`(?:≤|≦|<=)\s*((?:19|20)\d{2})\b`)
	periodRangeStartRe     = regexp.MustCompile(`^\d{4}(?:[./-]\d{1,2})?\s*[–—-]\s*(?:\d{4}|[A-Za-z])`)
	startsWithYearRe       = regexp.MustCompile(`^\d{4}`)
	sameYearRangeRe        = regexp.MustCompile(`^(\d{4})\s*[–—-]\s*(\d{4})$`)
)

// sanitizeProfileText removes legacy date/year upper-bound markers (such as
// 2019–≤2023 or ≤2020 / <=2020) from non-period Profile prose while preserving
// legitimate non-date quantities such as "≤ 3 bullets" or "<= 1000 lines".
func sanitizeProfileText(text string) string {
	if !upperBoundPeriodRe.MatchString(text) {
		return text
	}
	cleaned := proseRangeUpperBoundRe.ReplaceAllString(text, "${1}–${2}")
	cleaned = proseYearUpperBoundRe.ReplaceAllString(cleaned, "$1")
	return cleaned
}

// sanitizeTimelinePeriod strips legacy upper-bound qualifiers (≤, ≦, <=) so
// "2019–≤2023" becomes "2019–2023" and "≤2023" becomes "–2023", and collapses
// identical start/end years ("2018–2018" -> "2018"). Empty periods stay "".
func sanitizeTimelinePeriod(period string) string {
	formatted := strings.TrimSpace(period)
	if upperBoundPeriodRe.MatchString(formatted) {
		formatted = rangeUpperBoundRe.ReplaceAllString(formatted, "${1}–")
		if leadingUpperBoundRe.MatchString(formatted) {
			stripped := leadingUpperBoundRe.ReplaceAllString(formatted, "")
			if startsWithYearRe.MatchString(stripped) && !periodRangeStartRe.MatchString(stripped) {
				formatted = "–" + stripped
			} else {
				formatted = stripped
			}
		}
		formatted = anyUpperBoundRe.ReplaceAllString(formatted, "")
	}
	if match := sameYearRangeRe.FindStringSubmatch(formatted); match != nil && match[1] == match[2] {
		return match[1]
	}
	return formatted
}

func sanitizeTextField(target *string) bool {
	cleaned := sanitizeProfileText(*target)
	if cleaned == *target {
		return false
	}
	*target = cleaned
	return true
}

func sanitizePointsSlice(points []Point) bool {
	changed := false
	for i := range points {
		if sanitizeTextField(&points[i].Title) {
			changed = true
		}
		if sanitizeTextField(&points[i].Text) {
			changed = true
		}
		for j := range points[i].Items {
			if sanitizeTextField(&points[i].Items[j]) {
				changed = true
			}
		}
	}
	return changed
}

func sanitizeModuleFields(m *Module) bool {
	changed := sanitizeTextField(&m.Overview)
	if sanitizePointsSlice(m.Points) {
		changed = true
	}
	return changed
}

// sanitizeLegacyDocument strips legacy upper-bound date markers across a
// stored Document and reports whether any field changed.
func sanitizeLegacyDocument(doc *Document) bool {
	changed := sanitizeTextField(&doc.Name)
	if sanitizeTextField(&doc.Background.Overview) {
		changed = true
	}
	if sanitizePointsSlice(doc.Background.Points) {
		changed = true
	}
	for i := range doc.Background.Timeline {
		entry := &doc.Background.Timeline[i]
		if sanitized := sanitizeTimelinePeriod(entry.Period); sanitized != entry.Period {
			entry.Period = sanitized
			changed = true
		}
		if sanitizeTextField(&entry.Organization) {
			changed = true
		}
		if sanitizeTextField(&entry.Place) {
			changed = true
		}
		if sanitizeTextField(&entry.Role) {
			changed = true
		}
		if sanitizeTextField(&entry.Description) {
			changed = true
		}
		for j := range entry.Details {
			if sanitizeTextField(&entry.Details[j]) {
				changed = true
			}
		}
	}
	for _, mod := range []*Module{
		&doc.CommunicationStyle,
		&doc.WorkingStyle,
		&doc.Preferences,
		&doc.WritingStyle,
	} {
		if sanitizeModuleFields(mod) {
			changed = true
		}
	}
	return changed
}

// sanitizeLegacyRevision strips legacy upper-bound date markers across the
// entire Profile when reading stored revisions, re-rendering Markdown only
// when a field or rendered date bound actually changed.
func sanitizeLegacyRevision(revision *Revision) {
	changed := sanitizeLegacyDocument(&revision.Profile)
	if changed || proseYearUpperBoundRe.MatchString(revision.Markdown) {
		revision.Markdown = renderProfileMarkdown(revision.Profile)
	}
}

func (v *documentValidator) timeline(field string, values []TimelineEntry) []TimelineEntry {
	if len(values) > maxTimelineEntries {
		v.fail(DocumentInvalid, field)
	}
	out := make([]TimelineEntry, 0, len(values))
	for i, value := range values {
		path := fmt.Sprintf("%s[%d]", field, i)
		kind := strings.ToLower(strings.TrimSpace(value.Kind))
		switch kind {
		case "", TimelineKindEmployment, TimelineKindEducation:
		case "work":
			kind = TimelineKindEmployment
		default:
			v.fail(DocumentInvalid, path+".kind")
		}
		out = append(out, TimelineEntry{
			Kind:         kind,
			Period:       v.line(path+".period", sanitizeTimelinePeriod(value.Period), 0, 100),
			Organization: v.line(path+".organization", value.Organization, 1, 200),
			Place:        v.line(path+".place", value.Place, 0, 200),
			Role:         v.line(path+".role", value.Role, 0, 200),
			Description:  v.line(path+".description", value.Description, 0, 1000),
			Details:      v.list(path+".details", value.Details, maxTimelineDetails, 500),
		})
	}
	return out
}

func (v *documentValidator) module(field string, value Module) Module {
	return Module{Overview: v.paragraph(field+".overview", value.Overview), Points: v.points(field+".points", value.Points)}
}

// renderProfileMarkdown renders a normalized Document as the Markdown served
// to Agents and SQL readers, omitting modules that carry no content.
func renderProfileMarkdown(doc Document) string {
	var b strings.Builder
	b.WriteString("# " + doc.Name + "\n")
	if backgroundHasContent(doc.Background) {
		b.WriteString("\n## " + headingBackground + "\n")
		writeParagraph(&b, doc.Background.Overview)
		if len(doc.Background.Timeline) > 0 {
			var employment, education, untyped []TimelineEntry
			for _, entry := range doc.Background.Timeline {
				switch entry.Kind {
				case TimelineKindEmployment:
					employment = append(employment, entry)
				case TimelineKindEducation:
					education = append(education, entry)
				default:
					untyped = append(untyped, entry)
				}
			}
			writeTimelineSection(&b, headingEmployment, employment)
			writeTimelineSection(&b, headingEducation, education)
			writeTimelineSection(&b, headingTimeline, untyped)
		}
		writePoints(&b, doc.Background.Points)
	}
	for _, section := range []struct {
		heading string
		module  Module
	}{
		{headingCommunicationStyle, doc.CommunicationStyle},
		{headingWorkingStyle, doc.WorkingStyle},
		{headingPreferences, doc.Preferences},
		{headingWritingStyle, doc.WritingStyle},
	} {
		if !moduleHasContent(section.module) {
			continue
		}
		b.WriteString("\n## " + section.heading + "\n")
		writeParagraph(&b, section.module.Overview)
		writePoints(&b, section.module.Points)
	}
	return strings.TrimRight(b.String(), "\n")
}

func writeTimelineSection(b *strings.Builder, heading string, entries []TimelineEntry) {
	if len(entries) == 0 {
		return
	}
	b.WriteString("\n### " + heading + "\n\n")
	for _, entry := range entries {
		var first string
		switch {
		case entry.Period != "":
			first = "- " + entry.Period + " · " + entry.Organization
		case entry.Place != "":
			first = "- · " + entry.Organization
		default:
			first = "- " + entry.Organization
		}
		if entry.Place != "" {
			first += " · " + entry.Place
		}
		b.WriteString(first + "\n")
		second := entry.Role
		if entry.Description != "" {
			if second != "" {
				second += " | "
			}
			second += entry.Description
		}
		if second != "" {
			b.WriteString("  " + second + "\n")
		}
		for _, detail := range entry.Details {
			b.WriteString("  - " + detail + "\n")
		}
	}
}

func writeParagraph(b *strings.Builder, text string) {
	if text != "" {
		b.WriteString("\n" + text + "\n")
	}
}

func writePoints(b *strings.Builder, points []Point) {
	for _, point := range points {
		b.WriteString("\n### " + point.Title + "\n")
		writeParagraph(b, point.Text)
		if len(point.Items) > 0 {
			b.WriteString("\n")
			for _, item := range point.Items {
				b.WriteString("- " + item + "\n")
			}
		}
	}
}

// documentSchema is the model structured-output schema for a Document. Length
// and count limits stay in NormalizeDocument because model gateways reject
// them in output schemas.
func documentSchema() map[string]any {
	str := map[string]any{"type": "string"}
	textList := map[string]any{"type": "array", "items": str}
	object := func(properties map[string]any) map[string]any {
		required := make([]string, 0, len(properties))
		for name := range properties {
			required = append(required, name)
		}
		sort.Strings(required)
		return map[string]any{"type": "object", "additionalProperties": false, "required": required, "properties": properties}
	}
	point := object(map[string]any{"title": str, "text": str, "items": textList})
	points := map[string]any{"type": "array", "items": point}
	module := object(map[string]any{"overview": str, "points": points})
	kind := map[string]any{"type": "string", "enum": []string{TimelineKindEmployment, TimelineKindEducation}}
	entry := object(map[string]any{"kind": kind, "period": str, "organization": str, "place": str, "role": str, "description": str, "details": textList})
	background := object(map[string]any{"overview": str, "points": points, "timeline": map[string]any{"type": "array", "items": entry}})
	return object(map[string]any{
		"name": str, "background": background, "communication_style": module,
		"working_style": module, "preferences": module, "writing_style": module,
	})
}
