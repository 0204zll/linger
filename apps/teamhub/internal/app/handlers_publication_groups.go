package app

import (
	"archive/zip"
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"path"
	"strings"

	"github.com/gin-gonic/gin"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
)

const (
	publicationGroupArchiveMaxBytes = 512 << 20
	publicationGroupLegacyExcerpts  = 64
)

var alreadyCompressedExtensions = map[string]bool{
	".7z": true, ".aac": true, ".avif": true, ".br": true, ".bz2": true,
	".docx": true, ".flac": true, ".gif": true, ".gz": true, ".heic": true,
	".jpeg": true, ".jpg": true, ".m4a": true, ".mkv": true, ".mov": true,
	".mp3": true, ".mp4": true, ".ogg": true, ".opus": true, ".pdf": true,
	".png": true, ".pptx": true, ".rar": true, ".webm": true, ".webp": true,
	".woff": true, ".woff2": true, ".xlsx": true, ".xz": true, ".zip": true,
	".zst": true,
}

func (a *App) listDocumentPublicationGroupItems(c *gin.Context) {
	ctx := c.Request.Context()
	params := contractParams[httpapi.ListDocumentPublicationGroupItemsParams](c)
	groupID := strings.TrimSpace(c.Param("publicationGroupId"))
	roomID := strings.TrimSpace(stringValue(params.RoomId))
	listing, err := a.documents.ListPublicationGroupItems(
		ctx,
		currentPrincipal(c).Session.AccountID,
		groupID,
		roomID,
	)
	if a.writeUnifiedDocumentError(c, "list publication group items", err) {
		return
	}

	items := make([]httpapi.ArtifactTreePreviewItem, 0, len(listing.Items))
	excerptReads := 0
	for _, entry := range listing.Items {
		excerpt := entry.Excerpt
		if excerpt == "" && listing.Legacy && excerptReads < publicationGroupLegacyExcerpts &&
			entry.SizeBytes > 0 && document.IsExcerptableText(entry.MediaType, entry.Name) {
			excerptReads++
			excerpt = a.readBoundedExcerpt(ctx, entry.ObjectKey, entry.MediaType, entry.Name)
		}
		model := httpapi.ArtifactTreePreviewItem{
			DocumentId:        entry.DocumentID,
			DocumentVersionId: entry.DocumentVersionID,
			RelativePath:      entry.RelativePath,
			Name:              entry.Name,
			MediaType:         entry.MediaType,
			SizeBytes:         entry.SizeBytes,
		}
		if excerpt != "" {
			model.Excerpt = &excerpt
		}
		items = append(items, model)
	}

	c.JSON(http.StatusOK, httpapi.DocumentPublicationGroupItemsResponse{
		PublicationGroupId: listing.PublicationGroupID,
		RootPath:           listing.RootPath,
		FileCount:          listing.FileCount,
		TotalBytes:         listing.TotalBytes,
		Items:              items,
	})
}

func (a *App) downloadDocumentPublicationGroupArchive(c *gin.Context) {
	ctx := c.Request.Context()
	params := contractParams[httpapi.DownloadDocumentPublicationGroupArchiveParams](c)
	groupID := strings.TrimSpace(c.Param("publicationGroupId"))
	roomID := strings.TrimSpace(stringValue(params.RoomId))
	listing, err := a.documents.ListPublicationGroupItems(
		ctx,
		currentPrincipal(c).Session.AccountID,
		groupID,
		roomID,
	)
	if a.writeUnifiedDocumentError(c, "download publication group archive", err) {
		return
	}
	if listing.TotalBytes > publicationGroupArchiveMaxBytes {
		a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Folder archive exceeds the maximum size limit")
		return
	}

	rootName := document.SanitizeArchiveRootName(listing.RootPath, listing.PublicationGroupID)
	type plannedZipEntry struct {
		item        document.PublicationGroupItem
		archivePath string
	}
	used := make(map[string]int, len(listing.Items))
	planned := make([]plannedZipEntry, 0, len(listing.Items))
	for _, item := range listing.Items {
		rel, pathErr := document.SanitizeArchiveEntryPath(item.RelativePath, item.Name, used)
		if pathErr != nil {
			a.writeError(c, http.StatusUnprocessableEntity, "INVALID_ARCHIVE_PATH", "Folder contains an unsafe relative path")
			return
		}
		planned = append(planned, plannedZipEntry{
			item:        item,
			archivePath: rootName + "/" + rel,
		})
	}

	// Open the first object before committing HTTP 200 headers so missing
	// backing storage surfaces cleanly as an error response when empty/unavailable.
	firstFile, err := a.artifacts.Open(ctx, planned[0].item.ObjectKey)
	if a.writeArtifactOpenError(c, "open publication group archive object", err) {
		return
	}

	disposition := archiveAttachmentDisposition(rootName + ".zip")
	c.Header("Content-Type", "application/zip")
	c.Header("Content-Disposition", disposition)
	c.Header("Cache-Control", "private, no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.Status(http.StatusOK)

	// Intentionally skip zw.Close() on every mid-stream error branch so partial
	// streams never emit a syntactically valid Central Directory / EOCD that
	// browsers or the Desktop cache would mistake for a complete archive.
	zw := zip.NewWriter(c.Writer)
	var writtenTotal int64
	for i, entry := range planned {
		var reader io.ReadCloser
		if i == 0 {
			reader = firstFile
			firstFile = nil
		} else {
			reader, err = a.artifacts.Open(ctx, entry.item.ObjectKey)
			if err != nil {
				if !errors.Is(err, context.Canceled) {
					a.logger.Error("open publication group archive object", "group_id", groupID, "error", err)
				}
				return
			}
		}
		header := &zip.FileHeader{
			Name:   entry.archivePath,
			Method: zip.Deflate,
		}
		if alreadyCompressedExtensions[strings.ToLower(path.Ext(entry.item.Name))] {
			header.Method = zip.Store
		}
		header.SetMode(0o644)
		w, createErr := zw.CreateHeader(header)
		if createErr != nil {
			_ = reader.Close()
			if !errors.Is(createErr, context.Canceled) {
				a.logger.Error("create zip entry header", "group_id", groupID, "error", createErr)
			}
			return
		}
		limit := entry.item.SizeBytes
		if writtenTotal+limit > publicationGroupArchiveMaxBytes {
			_ = reader.Close()
			a.logger.Error("publication group archive exceeded byte bound", "group_id", groupID)
			return
		}
		n, copyErr := io.Copy(w, io.LimitReader(reader, limit+1))
		_ = reader.Close()
		writtenTotal += n
		if copyErr != nil {
			if !errors.Is(copyErr, context.Canceled) {
				a.logger.Error("stream publication group zip entry", "group_id", groupID, "error", copyErr)
			}
			return
		}
		if n != limit {
			a.logger.Error("publication group zip entry size mismatch",
				"group_id", groupID, "expected_bytes", limit, "written_bytes", n)
			return
		}
	}
	if firstFile != nil {
		_ = firstFile.Close()
	}
	if err := zw.Close(); err != nil && !errors.Is(err, context.Canceled) {
		a.logger.Error("close publication group zip writer", "group_id", groupID, "error", err)
	}
}

func archiveAttachmentDisposition(filename string) string {
	formatted := mime.FormatMediaType("attachment", map[string]string{
		"filename": filename,
	})
	if formatted == "" {
		return `attachment; filename="folder.zip"`
	}
	if extParam, ok := strings.CutPrefix(formatted, "attachment; "); ok && strings.HasPrefix(extParam, "filename*=") {
		return fmt.Sprintf(`attachment; filename=%q; %s`, asciiDispositionFallback(filename), extParam)
	}
	return formatted
}

func (a *App) readBoundedExcerpt(ctx context.Context, objectKey, mediaType, filename string) string {
	reader, err := a.artifacts.Open(ctx, objectKey)
	if err != nil {
		return ""
	}
	defer reader.Close()
	prefix, err := io.ReadAll(io.LimitReader(reader, document.ExcerptMaxReadBytes))
	if err != nil {
		return ""
	}
	return document.ExtractTextExcerpt(mediaType, filename, prefix)
}
