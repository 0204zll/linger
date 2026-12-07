-- +goose Up
-- Stores published Agent directory (artifact_tree) membership, sorted ordinal,
-- relative path, and bounded plain-text excerpt so folder cards can list nested
-- files and stream ZIP archives without scanning room documents.
CREATE TABLE public.document_publication_groups (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    room_id text NOT NULL,
    root_path text NOT NULL CHECK (char_length(root_path) BETWEEN 1 AND 1024),
    created_by_actor_id text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    UNIQUE (id, tenant_id),
    FOREIGN KEY (room_id, tenant_id) REFERENCES public.rooms(id, tenant_id) ON DELETE CASCADE,
    FOREIGN KEY (created_by_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id)
);

CREATE INDEX document_publication_groups_room_idx
    ON public.document_publication_groups (tenant_id, room_id, created_at DESC);

CREATE TABLE public.document_publication_group_items (
    publication_group_id text NOT NULL,
    tenant_id text NOT NULL,
    ordinal integer NOT NULL CHECK (ordinal >= 0),
    relative_path text NOT NULL CHECK (char_length(relative_path) BETWEEN 1 AND 1024),
    document_id text NOT NULL,
    document_version_id text NOT NULL,
    excerpt text DEFAULT '' NOT NULL CHECK (char_length(excerpt) <= 240),
    PRIMARY KEY (publication_group_id, ordinal),
    UNIQUE (publication_group_id, relative_path),
    FOREIGN KEY (publication_group_id, tenant_id)
        REFERENCES public.document_publication_groups(id, tenant_id) ON DELETE CASCADE,
    FOREIGN KEY (document_id, tenant_id)
        REFERENCES public.documents(id, tenant_id) ON DELETE CASCADE,
    FOREIGN KEY (document_version_id, tenant_id, document_id)
        REFERENCES public.document_versions(id, tenant_id, document_id) ON DELETE CASCADE
);

-- +goose Down
DROP TABLE public.document_publication_group_items;
DROP TABLE public.document_publication_groups;
