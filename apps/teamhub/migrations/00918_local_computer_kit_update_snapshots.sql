-- +goose Up
-- The latest localmodels kit update status each Local Computer reported, so an
-- offline Computer still shows what it last reported. A removed Computer's row
-- is deleted in the transaction that removes it; the foreign key covers a
-- Computer row that is deleted outright.
CREATE TABLE local_computer_kit_update_snapshots (
    computer_id text PRIMARY KEY REFERENCES local_computers(computer_id) ON DELETE CASCADE,
    snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
    observed_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

-- +goose Down
DROP TABLE local_computer_kit_update_snapshots;
