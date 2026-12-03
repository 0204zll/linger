# TeamHub publication

The Profile is one structured JSON document. `teamhub personal-profile show`
prints it as `profile`; `teamhub personal-profile write` replaces it with the
complete document you pass. TeamHub validates the document and renders its
Markdown itself, so readers never depend on your formatting. This shape
overrides the User-facing output section of SKILL.md. Always write the
complete document, including unaffected supported content on updates.

## Workflow

1. Run `teamhub personal-profile show` and note its `revision_id`.
2. Copy the `profile` JSON into a transient draft file and edit it. With no
   Profile yet, start from the fields below.
3. Run `teamhub personal-profile write --base-revision <revision_id> --file <draft.json>`
   with the complete document, then delete the draft.
4. On `profile_revision_conflict`, show again, merge, and write again. On
   `profile_document_invalid` or `profile_module_empty`, fix the field named in
   the error issues; nothing was written.

## Document fields

The document contains exactly these fields; unknown fields are rejected.

- `name`: the subject's name.
- Five modules, in this fixed reading order: `background`,
  `communication_style`, `working_style`, `preferences`, `writing_style`.
  Each module has:
  - `overview`: a paragraph of connected prose; may be empty when the module
    has points.
  - `points`: topical sub-points, each with a short `title`, a `text`
    paragraph, and `items`, a list of short single-line facts. A point needs
    text or at least one item.

  Every module must carry supported content: a non-empty overview or at least
  one point.
- `communication_style`, `working_style`, `preferences`, and `writing_style`
  each have an overview of two or three sentences and at most three points.
  Each point states one trait in two or three short sentences with the
  briefest example that shows it. Write concisely: no restating the overview,
  no repeating a trait across modules, and no sentences about the scope or
  limits of the evidence.
- `background` is a short sketch of who the subject is, not a record of the
  evidence.
  - `background.overview`: one paragraph of three or four sentences, at most
    80 words: who the subject is now, the path that led here, and what they
    are busy with lately.
  - `background.points`: always empty.
  - Write from the subject's side: describe each organization, project, or
    event through the subject's own role in it, such as what they founded,
    lead, built, studied, or decided, not as a neutral description of the
    organization.
  - Refer to the subject by name. Use gendered pronouns only when the sources
    state the subject's pronouns.
  - Keep only what shapes the picture of the person: history goes in
    `background.timeline`, and among events only milestones such as joining or
    leaving an organization, a degree, a move, or founding something.
  - Leave out passing states, one-off messages, offers, errands and plans,
    operational and administrative detail, facts about other people that do
    not concern the subject's own life, content produced or proposed by an
    assistant or an automation unless the subject confirmed or acted on it,
    lists of accounts or tools, how a fact is supported, and what is not
    established. Writing and communication traits belong to their own modules.
- `background.timeline` lists formal employment (jobs, internships, founding
  or running a company, faculty or research appointments, and ongoing
  consulting or independent practice) and education (schools, degrees, and
  academic programs), sorted newest first within each kind: ongoing `Present`
  entries come first, followed by finished entries from most recent to oldest
  (even when a baseline or source lists them oldest first). Include every
  school and every employer or institution where the subject held a position,
  current ones included. Several titles in one continuous job are one entry;
  studying and working at the same place are separate entries with their own
  `kind`. Do not create standalone timeline entries for individual papers,
  co-authored studies, research projects, products, open-source repositories,
  or conference and journal service (such as reviewing, submitting papers,
  talks, or one-off events): fold notable projects or outputs into the parent
  organization's `details` or `background.overview`, and remove such
  non-employment entries when updating from an older baseline. Each entry has:
  - `kind`: `"employment"` for formal work positions (jobs, internships,
    founding or running a company, faculty or research appointments, and
    ongoing consulting or independent practice); `"education"` for schools,
    degrees, and academic programs. Required on every entry, including entries
    kept from an older baseline.
  - `period`: years only, never months or a sentence. A bare year is always
    the start year and a leading dash marks the end year: `2009–2013` when
    both years are known, `2019` when only the start year is known, `–2013`
    when only the end year is known (such as a graduation year), and
    `Present` for every ongoing role, whatever year it started. Write every
    year the sources support: a start year shown by an offer, a background
    check, or a first day belongs in the period, so a finished job reads
    `2020–2026`, not `–2026`. A later role's start year is an end year only
    for the entry that later role directly follows, when the sources show
    that transition, such as graduating and then joining, as in `–2025`
    even when the later role's own period reads `Present`. A later year
    that only proves an entry was over by then is an upper bound, not its
    end year; never copy one bound onto several earlier entries. Search
    for the entry's own years first (degree, graduation, admission, offer,
    internship, or resignation records). If none is found, write the bound
    as `≤2020` and list the entry in the Task report so the Human is asked
    for its years. Never leave a school or organization out of the timeline
    because its years are unclear, and ask the Human for the years when no
    year at all is supported. Do not prefix roles with "Former"; the period
    shows it. Never guess a year.
  - `organization`: the school or organization.
  - `place`: the city, or an empty string when the source does not state it
    for that entry; never carry a city over from another entry.
  - `role`: the role, or the degree or program for education when known.
  - `description`: one sentence on what the subject did or studied there, or an
    empty string; never restate the role.
  - `details`: up to three short supported facts worth knowing (notable
    projects, responsibilities, results, scope, or what was studied), one fact
    each; an empty list when there is nothing beyond the role.

  An empty string means the value is unknown; never write a placeholder such
  as "Not specified" or "Unknown". Every education entry is its own timeline
  entry; never detail education in the overview or points. Do not repeat
  timeline entries as separate education or earlier-experience points.

These rules override the guidance in SKILL.md and its references on Background
length, company-by-company organization, and the absence of length limits.

Every text field is plain text: no Markdown headings (a line starting with
`#`), no images, and no HTML. Write prose in `overview` and `text`, and short
facts in `items` and `details`. Where the Skill's guidance speaks of topical
headings, subheadings, or subsections inside a module, use titled points.

Do not add a Profile Summary, Evidence sources, Things to Confirm, or Coverage
and changes section anywhere in the document. The Skill's guidance on these
sections still shapes what you investigate and retain, but none of them is
published: write the overview the Skill describes as Background's overview,
and leave unresolved contradictions or coverage limits out of the document
rather than guessing. Report them to the Meta instead. When a baseline uses
another shape, migrate its supported content into these fields.

## Language

The output language is always English. This is an explicit output-language
request that overrides the Skill's language contract: write all profile text in
English even when the sources, the baseline, or the subject's own writing are
in another language, and translate a non-English baseline into English while
keeping its facts. Analyze source writing in its original language, and keep
names in the spelling the subject uses. The Account fields follow the same
rule except for proper names.

## Account fields

The Account name, bio, and organization are structured fields, not a second
profile. Read them with `teamhub account-profile show` first. Set them only with
`teamhub account-profile update [--name] [--bio] [--organization]`, only with
supported identity facts, and only for a field that `show` returns empty or that
the Human explicitly asked to change. Do not derive a name from
an email address.
