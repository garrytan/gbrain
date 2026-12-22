**Typed atoms now support additive v2 metadata, validated media and text locators, canonical citation URIs, and curated-ownership protection during automated re-extraction.**

### Added
- **Additive `atom/v2` frontmatter codec and validator** — Pages with `type: atom` can now carry independent `kind`, `medium`, and multi-valued `uses` fields, versioned `SourceLocatorV2` pointers (integer millisecond media ranges, text spans, and image regions), append-only interpretations and corrections, relation records, and `x_*` extension keys, while legacy `atom/v1` pages remain readable without backfill.
- **Canonical `cit:v1:` citation support** — Added an escaped formatter and parser for `cit:v1:` URIs across timed media, text spans, byte ranges, and image regions, and extended the built-in citation validator to accept well-formed `cit:v1:` markers while rejecting malformed strings.
- **Live admission checks for atom writes** — `put_page` and `capture` now validate atom frontmatter fail-closed, reject nested `rights.visibility` or `rights.readable_by` keys so top-level `visibility` and `readable_by` remain the sole read controls, mirror `sources[].asset_page_slug` into `derived_from` and `source_slug`, and reject live duplicate `atom_id` values with `atom_id_conflict`.
- **Public architecture specification** — Added `docs/designs/TYPED_ATOMS_AND_PLAYABLE_EVIDENCE.md` documenting the `atom/v2` schema, locator grammar, and rollout plan.

### Fixed
- **Curated atom protection during re-extraction** — `isExtractorOwnedAtom`, `extractorOwnedAtomSql`, and `preserveAtomFrontmatter` now protect atoms marked `atom_owner: curated` (even when legacy extractor markers are present) and preserve `atom/v2` metadata, `x_*` extension keys, and monotonic `rights.publication` settings across re-extraction.
