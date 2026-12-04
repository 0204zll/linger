package messagecreation

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"unicode"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"golang.org/x/text/unicode/norm"
)

// ErrDuplicateMessage reports that a running Run attempted to emit a second
// visibly matching conversation Message to the same Room or Thread Inbox.
var ErrDuplicateMessage = errors.New("duplicate visible message in the same Run")

// DuplicateMessageError carries the identifier of an earlier visible Message
// from the same Run that matched the rejected submission.
type DuplicateMessageError struct {
	ExistingMessageID string
}

// Error implements error.
func (e *DuplicateMessageError) Error() string {
	return ErrDuplicateMessage.Error()
}

// Unwrap exposes ErrDuplicateMessage for errors.Is checks.
func (e *DuplicateMessageError) Unwrap() error {
	return ErrDuplicateMessage
}

// RunDedupScope identifies the active Run, Inbox Room, and Agent author whose
// visible Messages are checked for same-Run duplication.
type RunDedupScope struct {
	RunID         string
	TenantID      string
	RoomID        string
	AuthorActorID string
}

// ResourceFingerprint identifies one non-text resource embedded in or attached
// to a visible Message so attachment-differentiated Messages do not collide.
type ResourceFingerprint struct {
	Kind         string
	DocumentID   string
	Presentation string
	Filename     string
	MediaType    string
	SHA256       string
	SizeBytes    int64
	Label        string
}

// VisibleMessageFingerprint captures the normalized visible content and
// structural differentiators of one Agent conversation Message.
type VisibleMessageFingerprint struct {
	NormalizedText   string
	Mentions         []string
	Resources        []ResourceFingerprint
	HasCard          bool
	CardTitle        string
	CardKind         string
	ReplyToMessageID string
}

// Resource fingerprint kinds.
const (
	ResourceKindDocumentRef  = "document_ref"
	ResourceKindDocument     = "document"
	ResourceKindUploadFile   = "upload_file"
	ResourceKindUploadNative = "upload_native"
	ResourceKindFragment     = "fragment"
	ResourceKindUncomparable = "uncomparable"
)

type storedResourceVersion struct {
	DocumentID string `json:"document_id"`
	VersionID  string `json:"version_id"`
	Filename   string `json:"filename"`
	MediaType  string `json:"media_type"`
	SHA256     string `json:"sha256"`
	SizeBytes  int64  `json:"size_bytes"`
}

// PlainTextFingerprint builds a VisibleMessageFingerprint for a plain-text
// conversation Message with no attachments, mentions, or card framing.
func PlainTextFingerprint(text, replyToMessageID string) VisibleMessageFingerprint {
	return VisibleMessageFingerprint{
		NormalizedText:   NormalizeVisibleText(text),
		ReplyToMessageID: replyToMessageID,
	}
}

// NormalizeVisibleText folds formatting, case, whitespace, and punctuation
// differences in visible Message text while preserving letters, numbers,
// negative numeric signs, and semantic symbols (such as math, currency, and
// emoji) so genuinely distinct updates do not collide.
func NormalizeVisibleText(text string) string {
	cleaned := stripMarkdownLinePrefixes(text)
	cleaned = strings.ReplaceAll(cleaned, "~~", " ")
	folded := norm.NFKC.String(cleaned)
	runes := []rune(folded)

	var out strings.Builder
	out.Grow(len(folded))
	pendingSpace := false
	var prevNonCf rune
	hasPrev := false

	for i, r := range runes {
		if unicode.Is(unicode.Cf, r) {
			continue
		}
		if r == '-' && isNegativeNumberSign(runes, i, hasPrev, prevNonCf) {
			if pendingSpace && out.Len() > 0 {
				out.WriteByte(' ')
			}
			pendingSpace = false
			out.WriteRune(r)
			prevNonCf = r
			hasPrev = true
			continue
		}
		if unicode.IsSpace(r) || unicode.IsPunct(r) || r == '`' {
			pendingSpace = true
			prevNonCf = r
			hasPrev = true
			continue
		}
		if pendingSpace && out.Len() > 0 {
			out.WriteByte(' ')
		}
		pendingSpace = false
		out.WriteRune(unicode.ToLower(r))
		prevNonCf = r
		hasPrev = true
	}
	if out.Len() > 0 {
		return out.String()
	}
	return normalizePunctuationOnlyText(text)
}

func stripMarkdownLinePrefixes(text string) string {
	normalized := strings.ReplaceAll(text, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	lines := strings.Split(normalized, "\n")
	for index, line := range lines {
		lines[index] = stripBlockquotePrefix(line)
	}
	return strings.Join(lines, "\n")
}

func stripBlockquotePrefix(line string) string {
	rest := line
	for {
		trimmed := strings.TrimLeft(rest, " \t")
		if !strings.HasPrefix(trimmed, ">") {
			return rest
		}
		after := strings.TrimLeft(trimmed, ">")
		if after == "" {
			return ""
		}
		if after[0] == ' ' || after[0] == '\t' {
			rest = after
			continue
		}
		return rest
	}
}

func isNegativeNumberSign(runes []rune, index int, hasPrev bool, prevNonCf rune) bool {
	if hasPrev && (unicode.IsLetter(prevNonCf) || unicode.IsDigit(prevNonCf)) {
		return false
	}
	for next := index + 1; next < len(runes); next++ {
		if unicode.Is(unicode.Cf, runes[next]) {
			continue
		}
		return unicode.IsDigit(runes[next])
	}
	return false
}

func normalizePunctuationOnlyText(text string) string {
	folded := norm.NFKC.String(text)
	var out strings.Builder
	out.Grow(len(folded))
	pendingSpace := false
	for _, r := range folded {
		if unicode.Is(unicode.Cf, r) {
			continue
		}
		if unicode.IsSpace(r) {
			pendingSpace = true
			continue
		}
		if pendingSpace && out.Len() > 0 {
			out.WriteByte(' ')
		}
		pendingSpace = false
		out.WriteRune(unicode.ToLower(r))
	}
	return out.String()
}

// FingerprintFromStoredRow builds a VisibleMessageFingerprint from one
// persisted conversation Message returned by ListRunVisibleMessagesForDedup.
func FingerprintFromStoredRow(row store.ListRunVisibleMessagesForDedupRow) VisibleMessageFingerprint {
	var segments []Segment
	if err := json.Unmarshal(row.Segments, &segments); err != nil {
		return VisibleMessageFingerprint{
			NormalizedText:   NormalizeVisibleText(row.Body),
			Resources:        []ResourceFingerprint{{Kind: ResourceKindUncomparable}},
			HasCard:          row.CardTitle != "",
			CardTitle:        NormalizeVisibleText(row.CardTitle),
			CardKind:         row.CardKind,
			ReplyToMessageID: row.ReplyToMessageID,
		}
	}
	var versions []storedResourceVersion
	_ = json.Unmarshal(row.ResourceVersions, &versions)
	byVersionID := make(map[string]storedResourceVersion, len(versions))
	byDocumentID := make(map[string]storedResourceVersion, len(versions))
	for _, version := range versions {
		if version.VersionID != "" {
			byVersionID[version.VersionID] = version
		}
		if version.DocumentID != "" {
			byDocumentID[version.DocumentID] = version
		}
	}

	var textBuilder strings.Builder
	var mentions []string
	var resources []ResourceFingerprint
	for _, segment := range segments {
		switch segment.Type {
		case "text":
			textBuilder.WriteString(segment.Content)
		case "reference":
			textBuilder.WriteString(segment.Content)
			mentions = append(mentions, segment.TargetType+":"+segment.Target)
		case "file":
			version, ok := byVersionID[segment.DocumentVersionID]
			if !ok {
				resources = append(resources, ResourceFingerprint{Kind: ResourceKindUncomparable})
				continue
			}
			resources = append(resources, ResourceFingerprint{
				Kind:      ResourceKindUploadFile,
				Filename:  version.Filename,
				MediaType: version.MediaType,
				SHA256:    version.SHA256,
				SizeBytes: version.SizeBytes,
				Label:     NormalizeVisibleText(segment.Content),
			})
		case "document":
			fp := ResourceFingerprint{
				Kind:         ResourceKindDocument,
				DocumentID:   segment.DocumentID,
				Presentation: segment.Presentation,
				Label:        NormalizeVisibleText(segment.Content),
			}
			if version, ok := byDocumentID[segment.DocumentID]; ok {
				fp.Filename = version.Filename
				fp.MediaType = version.MediaType
				fp.SHA256 = version.SHA256
				fp.SizeBytes = version.SizeBytes
			}
			resources = append(resources, fp)
		case "html_fragment":
			sum := sha256.Sum256([]byte(segment.Html))
			resources = append(resources, ResourceFingerprint{
				Kind:   ResourceKindFragment,
				SHA256: hex.EncodeToString(sum[:]),
				Label:  NormalizeVisibleText(segment.Content),
			})
		default:
			resources = append(resources, ResourceFingerprint{Kind: ResourceKindUncomparable})
		}
	}

	return VisibleMessageFingerprint{
		NormalizedText:   NormalizeVisibleText(textBuilder.String()),
		Mentions:         mentions,
		Resources:        resources,
		HasCard:          row.CardTitle != "",
		CardTitle:        NormalizeVisibleText(row.CardTitle),
		CardKind:         row.CardKind,
		ReplyToMessageID: row.ReplyToMessageID,
	}
}

// MatchesDuplicate reports whether incoming would visibly duplicate existing
// within the same Run and Inbox.
func MatchesDuplicate(incoming, existing VisibleMessageFingerprint) bool {
	if incoming.ReplyToMessageID != "" && existing.ReplyToMessageID != "" &&
		incoming.ReplyToMessageID != existing.ReplyToMessageID {
		return false
	}
	if incoming.HasCard != existing.HasCard ||
		incoming.CardTitle != existing.CardTitle ||
		incoming.CardKind != existing.CardKind {
		return false
	}
	if !slices.Equal(incoming.Mentions, existing.Mentions) {
		return false
	}
	if incoming.NormalizedText != existing.NormalizedText {
		return false
	}
	if len(incoming.Resources) != len(existing.Resources) {
		return false
	}
	for index := range incoming.Resources {
		if !resourceMatches(incoming.Resources[index], existing.Resources[index]) {
			return false
		}
	}
	return true
}

func resourceMatches(incoming, existing ResourceFingerprint) bool {
	if incoming.Kind == ResourceKindUncomparable || existing.Kind == ResourceKindUncomparable {
		return false
	}
	switch incoming.Kind {
	case ResourceKindDocumentRef:
		return (existing.Kind == ResourceKindDocument || existing.Kind == ResourceKindDocumentRef) &&
			incoming.DocumentID == existing.DocumentID &&
			incoming.Presentation == existing.Presentation &&
			incoming.Label == existing.Label
	case ResourceKindUploadFile:
		return existing.Kind == ResourceKindUploadFile &&
			incoming.SHA256 != "" &&
			incoming.SHA256 == existing.SHA256 &&
			incoming.Filename == existing.Filename &&
			incoming.MediaType == existing.MediaType &&
			incoming.SizeBytes == existing.SizeBytes &&
			incoming.Label == existing.Label
	case ResourceKindUploadNative:
		return (existing.Kind == ResourceKindDocument || existing.Kind == ResourceKindUploadNative) &&
			incoming.SHA256 != "" &&
			incoming.SHA256 == existing.SHA256 &&
			incoming.Filename == existing.Filename &&
			incoming.MediaType == existing.MediaType &&
			incoming.SizeBytes == existing.SizeBytes &&
			incoming.Label == existing.Label
	case ResourceKindFragment:
		return existing.Kind == ResourceKindFragment &&
			incoming.SHA256 != "" &&
			incoming.SHA256 == existing.SHA256 &&
			incoming.Label == existing.Label
	default:
		return false
	}
}

// LockRunMessageDedup acquires the transaction-scoped advisory lock that
// serializes same-Run duplicate checks for one Inbox. Callers must acquire it
// at the start of the write transaction before taking any FOR SHARE or FOR
// UPDATE row locks to prevent lock-upgrade deadlocks.
func LockRunMessageDedup(ctx context.Context, queries *store.Queries, runID, roomID string) error {
	if runID == "" || roomID == "" {
		return nil
	}
	return queries.LockAgentRunMessageDedup(ctx, store.LockAgentRunMessageDedupParams{
		RunID:  runID,
		RoomID: roomID,
	})
}

// CheckRunDuplicateVisibleMessages rejects candidates that visibly duplicate
// an already-committed conversation Message, a queued presentation bubble, or
// an earlier candidate in the same submission. Callers serializing concurrent
// sends must hold LockRunMessageDedup from the start of the transaction.
func CheckRunDuplicateVisibleMessages(
	ctx context.Context,
	queries *store.Queries,
	scope RunDedupScope,
	candidates ...VisibleMessageFingerprint,
) error {
	if scope.RunID == "" || len(candidates) == 0 {
		return nil
	}
	// Query pending presentation items before committed messages so a concurrent
	// RunOnce delivery that transitions a bubble from pending to committed under
	// READ COMMITTED cannot slip between the two snapshots.
	pendingItems, err := queries.ListRunPendingPresentationItemsForDedup(ctx, store.ListRunPendingPresentationItemsForDedupParams{
		LocalRunID:    scope.RunID,
		TenantID:      scope.TenantID,
		RoomID:        scope.RoomID,
		AuthorActorID: scope.AuthorActorID,
	})
	if err != nil {
		return err
	}
	existingRows, err := queries.ListRunVisibleMessagesForDedup(ctx, store.ListRunVisibleMessagesForDedupParams{
		LocalRunID:    scope.RunID,
		TenantID:      scope.TenantID,
		RoomID:        scope.RoomID,
		AuthorActorID: scope.AuthorActorID,
	})
	if err != nil {
		return err
	}
	existingFingerprints := make([]VisibleMessageFingerprint, 0, len(existingRows))
	for _, row := range existingRows {
		existingFingerprints = append(existingFingerprints, FingerprintFromStoredRow(row))
	}
	// Match committed rows first so ExistingMessageID is returned whenever the
	// message is already persisted.
	for _, candidate := range candidates {
		for index, existing := range existingFingerprints {
			if MatchesDuplicate(candidate, existing) {
				return &DuplicateMessageError{ExistingMessageID: existingRows[index].ID}
			}
		}
	}
	for _, candidate := range candidates {
		for _, item := range pendingItems {
			if MatchesDuplicate(candidate, PlainTextFingerprint(item.Content, item.ReplyToMessageID)) {
				return &DuplicateMessageError{}
			}
		}
	}

	for index := 1; index < len(candidates); index++ {
		for prior := range index {
			if MatchesDuplicate(candidates[index], candidates[prior]) {
				return &DuplicateMessageError{}
			}
		}
	}
	return nil
}
