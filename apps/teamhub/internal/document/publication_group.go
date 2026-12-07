package document

import (
	"context"
	"errors"
	"fmt"
	"path"
	"sort"
	"strings"
	"unicode"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// ArtifactTreeMaxPreviewItems bounds how many preview entries are embedded
	// directly on an artifact_tree message segment for collapsed fan rendering.
	ArtifactTreeMaxPreviewItems = 3
)

// PublicationGroupItem describes one active, readable Document inside an
// artifact_tree publication group.
type PublicationGroupItem struct {
	DocumentID        string
	DocumentVersionID string
	RelativePath      string
	Name              string
	MediaType         string
	SizeBytes         int64
	Excerpt           string
	ObjectKey         string
	SHA256            string
}

// PublicationGroupListing holds the ordered readable items of one published
// directory, along with whether it was recovered from legacy unindexed rows.
type PublicationGroupListing struct {
	PublicationGroupID string
	RootPath           string
	FileCount          int
	TotalBytes         int64
	Legacy             bool
	Items              []PublicationGroupItem
}

// ListPublicationGroupItems returns the ordered active, readable files in a
// published directory for accountID. Groups published before the index table
// existed are resolved via their deterministic stableCreateID derivation.
func (s *Service) ListPublicationGroupItems(
	ctx context.Context,
	accountID, publicationGroupID, roomID string,
) (PublicationGroupListing, error) {
	if accountID == "" || publicationGroupID == "" {
		return PublicationGroupListing{}, ErrInvalidInput
	}

	queries := store.New(s.pool)
	group, err := queries.GetAuthorizedDocumentPublicationGroup(ctx, store.GetAuthorizedDocumentPublicationGroupParams{
		RoomID:             roomID,
		PublicationGroupID: publicationGroupID,
		AccountID:          accountID,
	})
	if err == nil {
		if !group.RoomMatches {
			return PublicationGroupListing{}, ErrNotFound
		}
		return s.listIndexedPublicationGroupItems(ctx, queries, accountID, publicationGroupID, group.RootPath)
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return PublicationGroupListing{}, err
	}
	return s.listLegacyPublicationGroupItems(ctx, queries, accountID, publicationGroupID, roomID)
}

func (s *Service) listIndexedPublicationGroupItems(
	ctx context.Context,
	queries *store.Queries,
	accountID, publicationGroupID, rootPath string,
) (PublicationGroupListing, error) {
	rows, err := queries.ListIndexedDocumentPublicationGroupItems(ctx, store.ListIndexedDocumentPublicationGroupItemsParams{
		AccountID:          accountID,
		PublicationGroupID: publicationGroupID,
		ItemLimit:          int32(agentTreeMaxFiles),
	})
	if err != nil {
		return PublicationGroupListing{}, err
	}

	listing := PublicationGroupListing{
		PublicationGroupID: publicationGroupID,
		RootPath:           rootPath,
		Items:              make([]PublicationGroupItem, 0, len(rows)),
	}
	for _, row := range rows {
		item := PublicationGroupItem{
			DocumentID:        row.DocumentID,
			DocumentVersionID: row.DocumentVersionID,
			RelativePath:      row.RelativePath,
			Name:              row.Filename,
			MediaType:         row.MediaType,
			SizeBytes:         row.SizeBytes,
			Excerpt:           row.Excerpt,
			ObjectKey:         row.ContentObjectID,
			SHA256:            row.Sha256,
		}
		listing.Items = append(listing.Items, item)
		listing.TotalBytes += item.SizeBytes
	}
	if len(listing.Items) == 0 {
		return PublicationGroupListing{}, ErrNotFound
	}
	listing.FileCount = len(listing.Items)
	return listing, nil
}

func (s *Service) listLegacyPublicationGroupItems(
	ctx context.Context,
	queries *store.Queries,
	accountID, publicationGroupID, roomID string,
) (PublicationGroupListing, error) {
	listing := PublicationGroupListing{
		PublicationGroupID: publicationGroupID,
		Legacy:             true,
		Items:              []PublicationGroupItem{},
	}
	appendIfMatches := func(
		docID, versionID, filename, mediaType string,
		sizeBytes int64,
		objectKey, sha, createdByActorID, sourceInvocationID string,
	) bool {
		if sourceInvocationID == "" {
			return false
		}
		if stableCreateID("document_publication_group_", createdByActorID, sourceInvocationID) != publicationGroupID {
			return false
		}
		listing.Items = append(listing.Items, PublicationGroupItem{
			DocumentID:        docID,
			DocumentVersionID: versionID,
			RelativePath:      filename,
			Name:              filename,
			MediaType:         mediaType,
			SizeBytes:         sizeBytes,
			ObjectKey:         objectKey,
			SHA256:            sha,
		})
		listing.TotalBytes += sizeBytes
		return len(listing.Items) >= agentTreeMaxFiles
	}

	if roomID != "" {
		rows, err := queries.ListLegacyDocumentPublicationGroupItemsByRoom(ctx, store.ListLegacyDocumentPublicationGroupItemsByRoomParams{
			AccountID: accountID,
			RoomID:    roomID,
		})
		if err != nil {
			return PublicationGroupListing{}, err
		}
		for _, row := range rows {
			if appendIfMatches(
				row.DocumentID, row.DocumentVersionID, row.Filename, row.MediaType,
				row.SizeBytes, row.ContentObjectID, row.Sha256, row.CreatedByActorID,
				row.SourceInvocationID.String,
			) {
				break
			}
		}
	} else {
		rows, err := queries.ListLegacyDocumentPublicationGroupItemsByAccount(ctx, accountID)
		if err != nil {
			return PublicationGroupListing{}, err
		}
		for _, row := range rows {
			if appendIfMatches(
				row.DocumentID, row.DocumentVersionID, row.Filename, row.MediaType,
				row.SizeBytes, row.ContentObjectID, row.Sha256, row.CreatedByActorID,
				row.SourceInvocationID.String,
			) {
				break
			}
		}
	}
	if len(listing.Items) == 0 {
		return PublicationGroupListing{}, ErrNotFound
	}
	sort.Slice(listing.Items, func(i, j int) bool {
		if listing.Items[i].Name != listing.Items[j].Name {
			return listing.Items[i].Name < listing.Items[j].Name
		}
		return listing.Items[i].DocumentID < listing.Items[j].DocumentID
	})
	listing.FileCount = len(listing.Items)
	return listing, nil
}

// SanitizeArchiveRootName turns a folder's root_path into one safe path segment
// suitable for both a ZIP download filename and the archive's enclosing folder.
func SanitizeArchiveRootName(raw, fallback string) string {
	candidate := strings.TrimSpace(raw)
	if candidate != "" {
		candidate = strings.ReplaceAll(candidate, "\\", "/")
		candidate = path.Base(path.Clean(candidate))
	}
	cleaned := sanitizeSinglePathSegment(candidate)
	if cleaned == "" {
		cleaned = sanitizeSinglePathSegment(fallback)
	}
	if cleaned == "" {
		return "folder"
	}
	return cleaned
}

// SanitizeArchiveEntryPath validates and normalizes one relative file path for
// inclusion inside a ZIP archive, rejecting traversal, absolute paths, drive
// letters, NUL/control bytes, and colliding names (disambiguated cleanly).
func SanitizeArchiveEntryPath(raw, fallbackName string, used map[string]int) (string, error) {
	candidate := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
	if candidate == "" || strings.HasPrefix(candidate, "/") || strings.ContainsRune(candidate, 0) {
		return "", ErrInvalidInput
	}
	parts := strings.Split(candidate, "/")
	if len(parts) > agentTreeMaxDepth {
		return "", ErrInvalidInput
	}
	safeParts := make([]string, 0, len(parts))
	for _, segment := range parts {
		if segment == "" || segment == "." || segment == ".." {
			return "", ErrInvalidInput
		}
		if len(segment) >= 2 && segment[1] == ':' &&
			((segment[0] >= 'a' && segment[0] <= 'z') || (segment[0] >= 'A' && segment[0] <= 'Z')) {
			return "", ErrInvalidInput
		}
		cleaned := sanitizeSinglePathSegment(segment)
		if cleaned == "" {
			return "", ErrInvalidInput
		}
		safeParts = append(safeParts, cleaned)
	}
	rel := strings.Join(safeParts, "/")
	if rel == "" {
		name := sanitizeSinglePathSegment(fallbackName)
		if name == "" {
			return "", ErrInvalidInput
		}
		rel = name
	}
	return deduplicateArchivePath(rel, used), nil
}

func sanitizeSinglePathSegment(segment string) string {
	if segment == "." || segment == ".." {
		return ""
	}
	var b strings.Builder
	for _, r := range segment {
		if r == '/' || r == '\\' || r == 0 || unicode.IsControl(r) {
			continue
		}
		if strings.ContainsRune(`<>:"|?*`, r) {
			b.WriteByte('_')
			continue
		}
		b.WriteRune(r)
	}
	trimmed := strings.Trim(b.String(), " .")
	if trimmed == "" || trimmed == "." || trimmed == ".." {
		return ""
	}
	if len(trimmed) > 200 {
		runes := []rune(trimmed)
		if len(runes) > 120 {
			ext := path.Ext(trimmed)
			if len([]rune(ext)) <= 16 {
				trimmed = string(runes[:120-len([]rune(ext))]) + ext
			} else {
				trimmed = string(runes[:120])
			}
		}
	}
	return trimmed
}

func deduplicateArchivePath(rel string, used map[string]int) string {
	if used == nil {
		return rel
	}
	key := strings.ToLower(rel)
	count := used[key]
	if count == 0 {
		used[key] = 1
		return rel
	}
	dir := path.Dir(rel)
	base := path.Base(rel)
	ext := path.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	for {
		count++
		candidateBase := fmt.Sprintf("%s (%d)%s", stem, count, ext)
		candidate := candidateBase
		if dir != "." {
			candidate = dir + "/" + candidateBase
		}
		candKey := strings.ToLower(candidate)
		if used[candKey] == 0 {
			used[key] = count
			used[candKey] = 1
			return candidate
		}
	}
}
