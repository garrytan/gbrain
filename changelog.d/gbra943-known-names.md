**`gbrain known-names` (MCP `known_names`) lists every name the brain knows a person by, so a tool can check text for private names on its own machine before sharing it.**

<!-- public-surface: no-behavior-change: adds the known_names tool, its scope and error codes; no existing command, flag, tool or exit code changes -->

### Added
- `gbrain known-names --json` and the MCP tool `known_names` return each readable person page with its title, frontmatter aliases, declared aliases and X handle, a digest of the whole list for caching (`if_digest` answers `unchanged`), and size-bounded pages with an opaque cursor. Retired pages are listed as former names. Guide: `docs/guides/known-names.md`.
- An error always means the names could not be checked, never an empty list that reads as clean. A local MCP connection, or a token with no source grant, whose default read cannot reach every source holding pages it could read refuses `known_names_unavailable` (reason `source_bound`); run the CLI or pass `source_id` instead.
- It works while `gbrain serve` holds a PGLite brain (answered over the serve's socket, never `pglite_busy`) and from a thin client; the Rust engine refuses `engine_capability_missing`.
- A new `known_names` scope. The owner's connections, and operator-minted credentials on a brain that serves one person, need no grant; member-bound credentials and self-registered apps need the scope (`known_names_not_granted` names the command). `whoami` reports `features.known_names_v1`.
- New error codes: `known_names_unavailable`, `known_names_changed`, `known_names_not_granted`, `known_names_surface_hidden`, `known_names_owner_busy`, `known_names_schema_mismatch`.
