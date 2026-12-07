-- name: InsertDocumentPublicationGroup :exec
INSERT INTO document_publication_groups (
    id, tenant_id, room_id, root_path, created_by_actor_id
) VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(room_id)::text,
    sqlc.arg(root_path)::text,
    sqlc.arg(created_by_actor_id)::text
);

-- name: InsertDocumentPublicationGroupItem :exec
INSERT INTO document_publication_group_items (
    publication_group_id, tenant_id, ordinal, relative_path,
    document_id, document_version_id, excerpt
) VALUES (
    sqlc.arg(publication_group_id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(ordinal)::integer,
    sqlc.arg(relative_path)::text,
    sqlc.arg(document_id)::text,
    sqlc.arg(document_version_id)::text,
    sqlc.arg(excerpt)::text
);

-- name: GetAuthorizedDocumentPublicationGroup :one
SELECT g.room_id,
       g.root_path,
       (
         sqlc.arg(room_id)::text = ''
         OR COALESCE(
           g.room_id = collaboration_membership_room_id(sqlc.arg(room_id)::text),
           false
         )
       )::boolean AS room_matches
FROM document_publication_groups g
WHERE g.id = sqlc.arg(publication_group_id)::text
  AND EXISTS (
    SELECT 1 FROM actors a
    WHERE a.account_id = sqlc.arg(account_id)::text
      AND a.tenant_id = g.tenant_id
      AND a.kind = 'human'
  );

-- name: ListIndexedDocumentPublicationGroupItems :many
SELECT item.document_id,
       item.document_version_id,
       item.relative_path,
       v.filename,
       v.media_type,
       v.size_bytes,
       item.excerpt,
       v.content_object_id,
       v.sha256
FROM document_publication_group_items item
JOIN documents d
  ON d.id = item.document_id AND d.tenant_id = item.tenant_id
JOIN document_versions v
  ON v.id = item.document_version_id
 AND v.tenant_id = item.tenant_id
 AND v.document_id = item.document_id
JOIN LATERAL resolve_human_document_access_v2(sqlc.arg(account_id)::text, d.id) access ON true
WHERE item.publication_group_id = sqlc.arg(publication_group_id)::text
  AND d.status = 'active'
  AND access.can_read
ORDER BY item.ordinal ASC
LIMIT sqlc.arg(item_limit)::integer;

-- name: ListLegacyDocumentPublicationGroupItemsByRoom :many
SELECT d.id AS document_id,
       v.id AS document_version_id,
       v.filename,
       v.media_type,
       v.size_bytes,
       v.content_object_id,
       v.sha256,
       v.created_by_actor_id,
       v.source_invocation_id
FROM document_context_bindings b
JOIN documents d
  ON d.id = b.document_id AND d.tenant_id = b.tenant_id
JOIN document_versions v
  ON v.document_id = d.id AND v.tenant_id = d.tenant_id AND v.version_number = 1
JOIN LATERAL resolve_human_document_access_v2(sqlc.arg(account_id)::text, d.id) access ON true
WHERE b.binding_kind = 'room'
  AND b.status = 'active'
  AND b.room_id = collaboration_membership_room_id(sqlc.arg(room_id)::text)
  AND d.status = 'active'
  AND access.can_read
  AND v.source = 'agent_publication'
  AND v.source_invocation_id LIKE 'message-tree:%';

-- name: ListLegacyDocumentPublicationGroupItemsByAccount :many
SELECT d.id AS document_id,
       v.id AS document_version_id,
       v.filename,
       v.media_type,
       v.size_bytes,
       v.content_object_id,
       v.sha256,
       v.created_by_actor_id,
       v.source_invocation_id
FROM actors a
JOIN documents d
  ON d.tenant_id = a.tenant_id
JOIN document_versions v
  ON v.document_id = d.id AND v.tenant_id = d.tenant_id AND v.version_number = 1
JOIN LATERAL resolve_human_document_access_v2(sqlc.arg(account_id)::text, d.id) access ON true
WHERE a.account_id = sqlc.arg(account_id)::text
  AND a.kind = 'human'
  AND d.status = 'active'
  AND access.can_read
  AND v.source = 'agent_publication'
  AND v.source_invocation_id LIKE 'message-tree:%';
