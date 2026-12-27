---
name: archive-to-library
version: 1.0.0
description: >
  Turn a read-only external archive (Backblaze B2, S3-compatible bucket, or local
  directory) into a portable GBrain Reference Library on the Brain Host with zero
  personal-memory pollution, DBA-free inspection previews, crash-safe local indexing,
  and cryptographically verified cit:v1 citations.
triggers:
  - "attach a reference library"
  - "attach this archive"
  - "attach this b2 bucket"
  - "attach this s3 bucket"
  - "turn this archive into a library"
  - "index this newspaper archive"
  - "index this reference library"
  - "gbrain library"
mutating: true
writes_pages: false
brain_first: true
when_to_use: "Use when the user asks: \"attach a reference library\", \"attach this archive\", \"attach this b2 bucket\", \"attach this s3 bucket\", \"turn this archive into a library\"."
---

# Archive to Reference Library

Turn a read-only external archive (Backblaze B2, S3-compatible bucket, or local directory)
into a portable GBrain Reference Library on the Brain Host.

> **Never mutate the source bucket.** GBrain opens reference libraries strictly read-only
> (`ReadOnlyLibraryStorage`) and refuses any bucket or prefix overlapping GBrain's own backup
> bucket (`library_backup_bucket_forbidden`).

## Contract

This skill guarantees:
- **Strictly read-only source access.** External archives are opened only through `ReadOnlyLibraryStorage` and any bucket or local directory overlapping GBrain's backup destination or `$GBRAIN_HOME/.gbrain` is refused (`library_backup_bucket_forbidden`).
- **Preview before attach and index.** `gbrain library inspect` always runs first and reports all four preview sections (contents/formats, sample parsed records, coverage/gaps, and disk/request/egress estimates) before any local index build or remote egress beyond bounded header probes.
- **Personal-memory isolation.** Reference library excerpts stay isolated from personal pages, `eval_candidates`, and default `remember` calls unless explicitly promoted with `promote_from_library: true` and provenance; cross-surface session scrubbing across conversation archives, dream synthesis, hooks, ContextEngine, and Memorable ships in the companion isolation follow-up.
- **Zero-LLM, zero-embedding default.** Indexing uses deterministic local SQLite FTS5 snapshots with portable content-addressed `cit:v1` citations and `$0` model/embedding spend by default.

## Step 1 — Inspect Before Attaching (Read-Only Preview)

Run the read-only preview first and show all four sections to the user before attaching or
indexing:

```bash
gbrain library inspect <uri> [--adapter <adapter-id>] [--manifest <path>] [--endpoint <url>] [--region <r>] [--credential-ref <ref>] --json
# Note: Backblaze B2 URIs (b2://...) require an explicit --endpoint https://s3.<region>.backblazeb2.com.
```

Report:
1. **Contents & formats:** object count, total bytes, recognized adapter + framing (`raw`, `bgzf`, `gzip_members`, `bz2_multistream`, `stream_unframed`), and any unrecognized files.
2. **Sample parsed records:** 2–3 parsed titles, dates, `evidence_group_label`, and preview `cit:v1` IDs.
3. **Coverage & gaps:** `inventory_complete`, date bounds, known missing issues, incomplete OCR issues, and uncertain items.
4. **Disk, time, request & egress estimates:** estimated local index bytes, requests, egress bytes, resume egress note for nonseekable streams, and explicit `unknown` for provider egress billing.

Wait for explicit user confirmation before proceeding to attach and index.

## Step 2 — Attach & Index on the Brain Host

1. Keep credentials out of `libraries` DB rows and transcripts — store keys in `GBRAIN_LIB_CRED_<REF>_ACCESS_KEY_ID` / `_SECRET_ACCESS_KEY` (or read-only IAM/bucket keys) and pass only `--credential-ref <ref>`.
2. Attach the library:
   ```bash
   gbrain library attach <uri> --slug <slug> --title "<title>" --adapter <adapter-id> [--endpoint <url>] [--region <r>] [--prefix <p>] [--credential-ref <ref>] [--manifest <path>] [--visibility private|shared|grant_only] --json
   ```
3. Run dry-run if desired, then build the local FTS5 snapshot index:
   ```bash
   gbrain library index <slug> --dry-run --json
   gbrain library index <slug> --json
   ```
4. Verify a sample `cit:v1` citation reopens cleanly from storage:
   ```bash
   gbrain library cite "<cit:v1:...>" --json
   ```

## Step 3 — Access Control & Isolation Rules

- Grant or revoke per-principal access on shared brains with `gbrain library grant <slug> member:<id>` (or `group:<id>` / `client:<id>`) and `gbrain library revoke <slug> <principal>`.
- Inspect or pin third-party adapters with `gbrain library adapters list` and `gbrain library adapters trust <adapter-id>`.
- Reference library excerpts remain visually grouped and separate from personal notes, are wrapped in untrusted quotation fences (`gbrain-library-quote`), and are excluded from personal `eval_candidates` and default `remember` calls (explicit promotion requires `promote_from_library: true` with `provenance`); cross-surface session scrubbing across conversation archiving, dream synthesis, hooks, ContextEngine, and Memorable ships in the companion isolation follow-up.
- Disconnect cleanly at any time with `gbrain library disconnect <slug> --yes` (revokes grants and removes local index and cache immediately while leaving the remote bucket untouched).

## Output Format

Report each completed step concisely with structured fields:
- **Inspect preview:** URI, recognized adapter and framing, object count and byte total, 2–3 sample parsed titles/dates/`cit:v1` IDs, coverage bounds and known gaps, and estimated local index size, requests, and egress bytes (`unknown` for provider billing).
- **Attach & index:** `library_slug`, `visibility`, `active_snapshot_id`, indexed document count, and verified `cit:v1` reopen status.
- **Access & verification:** active principal grants (if shared/grant_only) and `gbrain doctor --only libraries --json` status.

## Anti-Patterns

- Never attach or index a bucket before showing the `gbrain library inspect` preview and receiving explicit user confirmation.
- Never paste raw cloud access keys, secret keys, or session tokens into commands, database rows, or transcripts — always pass `--credential-ref <ref>` backed by `GBRAIN_LIB_CRED_<REF>_*` environment variables.
- Never attach a backup bucket, `$GBRAIN_HOME`, or a personal brain directory as a reference library.
- Never save library excerpts into personal memory without explicit user confirmation and `promote_from_library: true` with provenance.

## When it fails

Follow [the agent operator protocol](../conventions/agent-operator-protocol.md) on every non-zero exit or structured error:
- Read `code`, `message`, and `fix.next` (`library_backup_bucket_forbidden`, `library_storage_auth_failed`, `library_index_interrupted`, `library_range_not_supported`, `citation_snapshot_drifted`, `library_adapter_untrusted`).
- Never retry `library_backup_bucket_forbidden` or `library_adapter_untrusted` without user confirmation and an explicit target or trust pin (`gbrain library adapters trust <adapter-id>`).
- Verify host library health with read-only `gbrain doctor --only libraries --json`.
