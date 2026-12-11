-- +goose Up
-- Move Agents from the retired 24 animal avatars to the music avatar set. Each
-- animal maps to a distinct music character whose drawn background is closest
-- to the animal's (CIELAB distance), so a migrated tile keeps its look. Every
-- migrated Agent takes the new character's drawn background, even one that
-- chose its own: the music characters are drawn in black, and a background
-- picked for an animal can hide them.
WITH avatar_mapping(old_figure, new_figure, new_color) AS (
  VALUES
    ('panther', 'band_04', '698470'),
    ('pelican', 'note_03', '2B476F'),
    ('chameleon', 'note_11', 'DA775A'),
    ('dandelion', 'note_16', '6B8572'),
    ('hermit_crab', 'note_27', 'F7BA50'),
    ('polar_bear', 'note_18', 'DC785B'),
    ('giraffe', 'band_14', '2B476F'),
    ('fox', 'beat_27', '698470'),
    ('stingray', 'note_20', '2C4870'),
    ('kiwi', 'beat_04', '698470'),
    ('lavender', 'beat_06', '6C86AF'),
    ('moose', 'beat_21', '698470'),
    ('axolotl', 'beat_03', '2B476F'),
    ('crane', 'note_14', '393A44'),
    ('narwhal', 'band_25', '698470'),
    ('cotton_boll', 'note_21', '6A8571'),
    ('octopus', 'note_08', '393A45'),
    ('pitcher_plant', 'beat_01', 'DA785A'),
    ('zebra', 'note_13', 'FAD183'),
    ('whale', 'band_06', '6C86AF'),
    ('broccoli', 'note_01', 'DA785A'),
    ('meerkat', 'band_21', '698470'),
    ('starfish', 'band_03', '5673B0'),
    ('frog', 'note_04', '698470')
)
UPDATE public.agent_registrations AS reg
SET avatar_key = 'figure:' || mapping.new_figure || ':' || mapping.new_color
FROM avatar_mapping AS mapping
WHERE split_part(reg.avatar_key, ':', 1) = 'figure'
  AND split_part(reg.avatar_key, ':', 2) = mapping.old_figure;

-- +goose Down
-- +goose StatementBegin
DO $$ BEGIN RAISE EXCEPTION 'the Agent avatar migration is forward-only'; END $$;
-- +goose StatementEnd
