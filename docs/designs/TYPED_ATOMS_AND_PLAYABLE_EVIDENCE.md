# Typed Knowledge Atoms & Playable Evidence

## Summary

GBrain atoms currently store one flat editorial `atom_type` label alongside an optional text quote, which cannot jump directly to a specific timestamp inside an audio or video recording, record multiple reuse intentions for the same clip, or separate an interpretation correction from the underlying evidence.

This design extends GBrain's existing Git-canonical `pages`, `links`, access controls, and retrieval pipeline rather than adding a parallel database:

- **Additive `atom/v2` frontmatter** adds three orthogonal axes (`kind`, `medium`, `uses`), versioned `SourceLocatorV2` pointers with canonical escaped `cit:v1:` citations, append-only interpretations/corrections, and fail-closed publication rights—while keeping all existing `atom/v1` pages readable without forced backfill.
- **Playable media evidence** anchors every media file to an ordinary private-by-default GBrain `pages` row (`type: "media_asset"`) backed by two strictly disposable timed-segment index tables (`media_editions`, `media_segments`, using PostgreSQL `tsvector` on both Postgres and PGLite) and a short-TTL single-use `playback_tickets` table that re-evaluates live `private-visibility.ts` ACLs at redemption.
- **Zero auto-curation on ingest:** indexing 1,000 timed captions or visual observations creates zero curated `atom` pages; moments become curated atoms only on explicit promotion or revisit.
- **Replaceable local players and optional adapters:** playback handoff uses an external `playback-resolver-v1` contract without storing signed URLs or tokens in MCP outputs or conversation archives; text-only installs stay free of FFmpeg, GPU, or cloud-inference dependencies.

## User Scenarios

1. **Revisit & extend an atom without data loss:** Open an existing atom, add a second use, and correct an interpretation. Its stable `atom_id`, original evidence, provenance, legacy editorial fields, and both uses survive frontmatter round-trip (curated-atom preservation across automated re-extraction ships in PR 3).
2. **Paraphrase search to edition-verified playback:** Ask by paraphrase for a demonstration inside an archive containing two near-identical editions, open and play the exact `[start_ms, end_ms)` interval, and follow links back to related atoms. Changed editions fail closed until realigned; revoked grants and absent evidence never leak existence or mis-seek.
3. **Cross-modal silent gesture & channel separation:** Retrieve a revealing silent gesture from an idea and recover the idea from the clip. On montage footage, keep visual observations strictly separated from spoken narration and preserve unknown archival provenance as `"unknown"`.
4. **Cited composition with live revocation:** Compose a cited sequence combining film, text, and a conflicting source; correct or revoke one source and verify removal or warning across derived outputs, graph edges, exports, and caches. Suggested analogies never auto-upgrade to documented influence.

## Representation & Compatibility (`atom/v2`)

### Three Independent Axes

Legacy `atom_type` (`insight`, `anecdote`, `quote`, `framework`, `statistic`, `story_angle`, `strategy_angle`, `strategy`, `endorsement`, `critique`, `collection`) is preserved verbatim and never used to infer an evidentiary `kind`.

- **`kind` (12 canonical values):** `observation`, `claim`, `evidence`, `principle`, `mechanism`, `decision`, `prediction`, `counterexample`, `question`, `analogy`, `experience`, `technique`.
- **`medium` (11 canonical values):** `text_passage`, `spoken_quote`, `meeting_exchange`, `photograph`, `diagram`, `chart`, `code`, `historical_document`, `audio_excerpt`, `video_shot`, `video_scene`.
- **`uses` (multi-valued lowercase slugs):** Built-in defaults (`teaching`, `argument`, `challenge`, `investment_research`, `essay`, `video`, `meeting_prep`, `hypothesis`, `historical_precedent`, `creative_treatment`) plus open domain slugs matching `/^[a-z0-9][a-z0-9_-]{0,63}$/`.

### Extension Namespace & Preservation

- Unknown keys prefixed with `x_` (`/^x_[a-z0-9_]+$/i`) round-trip losslessly through parsing and serialization.
- `atom_owner: "curated"` is reserved for curated-atom promotion in PR 3. Until PR 3 ships curated extraction protection and withdrawal-safe retirement, PR 1 refuses `atom_owner: "curated"` fail-closed with `invalid_atom_frontmatter` rather than accepting a marker without backing protection.
- Pages declaring `schema: "atom/v2"` must resolve to `type: "atom"` (`invalid_atom_frontmatter` otherwise), while legacy schema-less `atom/v1` pages keep their existing lenient compatibility (tolerating custom `id`, `rights`, and non-v2 `sources` values while still rejecting nested `rights.visibility` / `rights.readable_by`).
- Live duplicate `atom_id` assignments within a source are refused with `atom_id_conflict` (exit 2, with unreadable owner slugs redacted) across inline, prepared, streamed, restore, revert, and sync write paths while permitting soft-deleted tombstones and same-slug updates. In managed sync, `invalid_atom_frontmatter` and `atom_id_conflict` are page-class holds so one bad or conflicting atom file never blocks unrelated files.

### Access Control vs. Publication Rights

- **Top-level `visibility` (`"private" | "world"`) and top-level `readable_by` are the sole read-ACL fields.**
- Nested `rights.visibility` and `rights.readable_by` are rejected fail-closed with `invalid_atom_frontmatter` (`reason: "nested_acl_forbidden"`, exit 2).
- `rights.publication` is strictly additive (`"internal-only" | "review-required" | "publishable"`) and defaults fail-closed to `"internal-only"` when omitted. Curated-atom preservation across automated re-extraction (never loosening a stricter publication setting) ships in PR 3; in PR 1, automated re-extraction that rewrites an extractor-owned atom drops `atom/v2` fields while an omitted `rights.publication` still reads fail-closed as `"internal-only"`.
- Every canonicalized `sources[].asset_page_slug` is mirrored into `derived_from` (without synthesizing `source_slug` on hand-written atoms) so existing origin-lineage checks in `private-visibility.ts` hide derived atoms whenever a referenced asset page is restricted or revoked; source-asset rename tracking across `derived_from` is deferred to the PR 2 migration so `private-visibility.ts` stays byte-pinned with the Rust engine privacy query.

## Versioned Locators & Canonical `cit:v1:` URIs

`SourceLocatorV2` separates durable asset identifiers from short-lived playback URLs:

- **Time spans:** integer milliseconds `range_ms: [start_ms, end_ms)` with `start_ms >= 0`, `end_ms > start_ms`, and optional `duration_ms` upper bound, plus `timebase`, `reel_offset_ms`, and `timing_uncertainty_ms`.
- **Text spans:** `document_revision` with `line_range`, `char_range`, or `byte_range` + `slice_sha256_16`.
- **Image regions:** `document_revision` with `region: { x, y, w, h, unit?: "px" | "norm" }`.
- **Provenance & channel separation:** `channel` (`caption | audio | ocr | visual | text | image`), `caption_provenance` (`verbatim | asr | auto_caption | translation | unknown`), explicit `archival_origin` (preserving `"unknown"`), separate `verbatim_quote` vs. `machine_description`, `extractor_name`/`extractor_version`, `confidence`, and `verification`.
- **URI hygiene:** absolute OS paths, `file://`, `ssh://`, and signed/credential query parameters (`X-Amz-Signature`, `Signature`, `api_key`, `X-Emby-Token`, `playback_token`, `token`) are rejected (`unsafe_locator_uri`).

Canonical citation URI grammar:

```text
cit:v1:<scope_slug>:<fp16>:<adapter_id>:<pct_doc_key>#<locator_canonical>
```

- Timed media fragment: `t=<start_ms>-<end_ms>[;ed=<edition_id>][;ch=<channel>][;tb=<timebase>][;ro=<reel_offset_ms>]`
- Text / library byte-range fragment: `raw_bytes=<start>-<end>;slice=<sha256_16>` or `rev=<rev>;lines=<start>-<end>` / `rev=<rev>;chars=<start>-<end>`
- Image fragment: `rev=<rev>[;region=<x>,<y>,<w>,<h>[,<unit>]]`

## Planned Rollout Sequence

1. **PR 1 — `atom/v2` Codec, Write Admission & Design Spec:** `src/core/atoms/`, `cit:v1:` citation validator support, unified atom write admission and page-class sync holds (`invalid_atom_frontmatter`, `atom_id_conflict`), fail-closed refusal of `atom_owner: "curated"` until PR 3 ships backing protection, and this design document.
2. **PR 2 — Playable-Evidence Vertical Slice:** Disposable `media_editions`, `media_segments` (`tsvector` GIN on Postgres & PGLite), and `playback_tickets` migration with RLS and deletion inventory; `derivedPageSql` default-private handling for `media_asset` and `composition`; CLI-only `media_ingest` (SRT/VTT/JSONL + local ASR IPC + consent-gated cloud ASR) and `media_status`; `search`/`query` `media_moment` rows + `DegradedStamp`; `evidence_play`/`evidence_cite` with `playback-resolver-v1` and live ACL recheck at ticket redemption.
3. **PR 3 — Intentional Promotion, Curated Protection, Revisit & Typed Links:** `atom_promote`, `atom_owner: "curated"` write admission with extraction, stale-atom, and withdrawal-safe generation protection (covering empty and non-empty rescans with selection-time identity pinning and origin-bound lock checks), `atom_revisit` (uses, append-only corrections, stale-edition realignment, proposal review), 11-predicate bidirectional links on `links` + Git-canonical `proposed_links[]`, deterministic zero-LLM link suggestions, and `delete --purge` cascade verification.
4. **PR 4 — Pluggable Visual/OCR Adapter (`visual-adapter-v1`):** CLI-only opt-in NDJSON subprocess adapter with consent (exit 3) and budget stop (exit 11), visual-vs-narrated channel separation, `archival_origin: "unknown"` preservation, and cross-modal retrieval over a captions-only baseline.
5. **PR 5 — Reversible Compositions, Fail-Closed Export & Verification:** Git-canonical reference-only `type: "composition"` pages (`atom_compose`), explicit `contradicts`/`analogous_to` contrast view, publication-gated export (`--omit-restricted`, correction warnings, neutral redactions, `offline_recall_supported: false`), cross-process revocation sweep, `gbrain doctor` media check, and public-safe synthetic example.

## Rollback

Toggle media search off or drop/rebuild disposable `media_editions` and `media_segments` tables at any time. All canonical Markdown pages (`atom`, `media_asset`, `composition`), `links`, and original media files remain untouched.
