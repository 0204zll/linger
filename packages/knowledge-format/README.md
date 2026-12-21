# Knowledge Format

Knowledge Format provides shared YAML-based parsing and serialization helpers for knowledge documents, reused by Memory, the Wiki and other knowledge code.

Wiki Markdown contains the actual headings and field labels shown to readers.
The shared sections module maps them to stable keys for parsing and writes new
labels in the page's language. The `language` tag in page frontmatter governs
future additions. Readers also support legacy pages without that tag.

The package has no AGENTS.md of its own; commands are the `scripts` in `package.json`, and general conventions are in the root [AGENTS.md](../../AGENTS.md).
