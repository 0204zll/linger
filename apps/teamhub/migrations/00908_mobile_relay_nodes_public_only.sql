-- +goose Up
-- Records whether a custom Relay node was added from a phone and must therefore
-- remain restricted to public addresses at dial time as well as registration.
ALTER TABLE mobile_relay_nodes
    ADD COLUMN IF NOT EXISTS public_only boolean NOT NULL DEFAULT false;

-- Pre-existing custom nodes created before this column existed may have been
-- added from a phone; keep explicit private/loopback IP literals allowed for
-- computer-configured LAN nodes and restrict all other pre-existing custom
-- nodes to public addresses at dial time so DNS rebinding stays blocked.
UPDATE mobile_relay_nodes
SET public_only = true
WHERE kind = 'custom'
  AND public_only = false
  AND url !~* '^wss?://(\[::1\]|127\.|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.|\[fc|\[fd|localhost(:|$))';

-- +goose Down
ALTER TABLE mobile_relay_nodes
    DROP COLUMN IF EXISTS public_only;
