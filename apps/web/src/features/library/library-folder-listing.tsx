import type { ReactNode } from "react";
import type { RoomDocumentMenuActions } from "@/features/rooms/documents/room-document-actions-menu";
import { Select, SelectItem } from "@/components/ui/select";
import type { TeamHubDocumentTreeSummary } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { documentFileName } from "./document-display-name";
import {
  LibraryDocumentResults,
  type LibraryRowDocument,
} from "./library-document-results";
import {
  type LibraryFolder,
  LibraryFolderBreadcrumb,
  LibraryUploadSummary,
} from "./library-folder-browser";
import type { PendingDocumentUpload } from "./library-upload-queue";
import type { WorkspaceTab } from "./library-workspace-tabs";
import { libraryMessages as m } from "./library.messages";

/** How My pages and Shared with me order their rows; the page shows it beside the tabs. */
export function LibrarySortSelect({
  onChange,
  value,
}: {
  onChange: (sortBy: string) => void;
  value: string;
}) {
  const t = useT();
  return (
    <Select
      align="right"
      aria-label={t(m.sortDocuments)}
      onValueChange={onChange}
      value={value}
      variant="pill"
    >
      <SelectItem value="updated">{t(m.sortByModified)}</SelectItem>
      <SelectItem value="name">{t(m.sortByName)}</SelectItem>
    </Select>
  );
}

/**
 * One open folder level of My pages or Shared with me, in the given order:
 * the breadcrumb, errors, queued uploads and the rows themselves.
 */
export function LibraryFolderListing({
  activeView,
  browsedError,
  browsedPending,
  documentActions,
  documents,
  error,
  examples,
  folderId,
  folders,
  onCopy,
  onDismissError,
  onOpenFolder,
  pendingUploads,
  sortBy,
  tab,
  tenantId,
  trail,
  trailing,
}: {
  activeView: { empty: string; label: string };
  browsedError: Error | null;
  browsedPending: boolean;
  documentActions: (
    document: TeamHubDocumentTreeSummary,
  ) => RoomDocumentMenuActions;
  documents: LibraryRowDocument[];
  error: string | null;
  /** Shown in place of the empty message when the level holds nothing. */
  examples?: ReactNode;
  /** Rows after the level's own, kept below every Document. */
  trailing?: ReactNode;
  folderId: string | undefined;
  folders: LibraryFolder[];
  onCopy: (document: LibraryRowDocument) => void;
  onDismissError: () => void;
  onOpenFolder: (folderId?: string) => void;
  pendingUploads: readonly PendingDocumentUpload[];
  sortBy: string;
  tab: Exclude<WorkspaceTab, "meetings">;
  tenantId: string;
  trail: readonly LibraryFolder[];
}) {
  const t = useT();
  return (
    <>
      {folderId ? (
        <LibraryFolderBreadcrumb
          onOpen={onOpenFolder}
          rootLabel={activeView.label}
          trail={trail}
        />
      ) : null}
      {error ? (
        <div className="flex items-start gap-2 py-2 text-sm text-app-danger">
          <p className="min-w-0 flex-1" role="alert">
            {error}
          </p>
          <button
            data-voice-close
            className="shrink-0 rounded-md px-1.5 text-app-muted hover:bg-app-hover hover:text-app-body"
            onClick={onDismissError}
            type="button"
          >
            {t(m.dismiss)}
          </button>
        </div>
      ) : null}
      {tab === "owned" ? (
        <LibraryUploadSummary uploads={pendingUploads} />
      ) : null}
      <LibraryDocumentResults
        activeView={
          folderId
            ? {
                empty: t(m.folderEmpty),
                label: trail.at(-1)!.name,
              }
            : activeView
        }
        documents={documents.sort((a, b) =>
          sortBy === "name"
            ? documentFileName(a).localeCompare(documentFileName(b))
            : b.updated_at.localeCompare(a.updated_at),
        )}
        documentActions={documentActions}
        error={browsedError}
        examples={examples}
        trailing={trailing}
        folders={folders.sort((a, b) =>
          sortBy === "name"
            ? a.name.localeCompare(b.name)
            : b.updated_at.localeCompare(a.updated_at),
        )}
        onCopy={onCopy}
        onOpenFolder={onOpenFolder}
        pending={browsedPending}
        pendingUploads={
          tab === "owned"
            ? pendingUploads.filter((upload) => upload.parentId === folderId)
            : []
        }
        section={tab === "shared" ? "shared-with-me" : "my-documents"}
        tenantId={tenantId}
      />
    </>
  );
}
