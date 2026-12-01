-- +goose Up
-- Records whether a custom Relay node was added from a phone and must therefore
-- remain restricted to public addresses at dial time as well as registration.
ALTER TABLE mobile_relay_nodes
    ADD COLUMN IF NOT EXISTS public_only boolean NOT NULL DEFAULT false;

-- +goose Down
ALTER TABLE mobile_relay_nodes
    DROP COLUMN IF EXISTS public_only;
