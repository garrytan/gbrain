---
name: meeting-ingestion
version: 2.2.0
description: |
  Ingest meeting transcripts from ANY meeting recorder into brain pages with
  attendee enrichment, entity propagation, and timeline merge. One unified
  pipeline: normalize the source into a standard transcript record, split
  multi-meeting recordings, resolve speakers by evidence, create the page,
  pass every surprising claim through the consistency check (transcript +
  brain + plausibility), enrich every entity, then run the verification
  checklist — substance AND sequence. A meeting is NOT fully ingested until
  the enrich skill has processed every entity AND the verification checklist
  passes, including the sequence verify (PASS or explicit user waive).
triggers:
  - "meeting transcript"
  - "process this meeting"
  - "meeting notes"
  - "meeting recorder"
  - "ingest this recording"
  - "capture meetings"
  - "audit this meeting"
  - "check the sequence"
  - "did I get the order right"
  - meeting transcript received
tools:
  - search
  - query
  - get_page
  - put_page
  - add_link
  - add_timeline_entry
  - get_timeline
  - chronicle_day
mutating: true
writes_pages: true
writes_to:
  - meetings/
  - people/
  - companies/
when_to_use: "Use when the user asks: \"meeting transcript\", \"process this meeting\", \"meeting notes\", \"meeting recorder\", \"ingest this recording\"."
---

# Meeting Ingestion Skill — Unified Pipeline

> **Filing rule:** Read `skills/_brain-filing-rules.md` before creating any new page.

> **Convention:** See `skills/conventions/quality.md` for Iron Law back-linking, and
> `skills/conventions/brain-first.md` for the lookup chain — resolve every name
> against the brain BEFORE reaching for external lookups.

## Contract

This skill guarantees:
- Works with ANY meeting recorder — AI notetaker export, webhook payload, share
  link, raw audio transcription, or manual paste. The normalized transcript
  record (below) is the contract; per-source fetch/parse is the host agent's job
- One brain page per REAL meeting — multi-meeting recordings are split first
- Meeting page created with attendees, summary, key decisions, action items,
  notable quotes
- Speakers resolved by evidence, never by guess
- Recorder auto-summaries treated as CLAIMS, not facts — every surprising claim
  passes the consistency check before it touches an entity page
- EVERY attendee gets a people page (created or updated)
- EVERY company discussed gets entity propagation
- Timeline entries on ALL mentioned entities (timeline merge)
- Back-links created bidirectionally
- Meeting is NOT fully ingested until enrich runs for every entity
- The meeting is never REPORTED as ingested until the verification checklist
  (below) passes — every quote grounded, every slug backed by a page and a
  timeline backlink, every speaker resolved or flagged
- The narrated SEQUENCE is verified independently of substance: a sequence
  contradiction BLOCKS ingestion until fixed or explicitly waived by the user

Every attendee and company mentioned MUST get a back-link from their page to
the meeting page. An unlinked mention is a broken brain.

## Any recorder, one pipeline

Meeting content arrives from many sources: an AI notetaker (Granola and
Circleback are common examples), a phone voice memo, a video-call transcript
export, or a transcript the user pastes directly. Do NOT build per-vendor
pipelines or paraphrase this skill in ad-hoc instructions — normalize whatever
the source provides into the transcript record below, then run the shared
phases. Source-specific logic ends at normalization.

## The normalized transcript record

Before running the pipeline, reduce the input to this shape (mentally or as a
scratch file — it does not get written to the brain as-is):

```yaml
source: "<recorder name, or 'manual'>"
source_id: "<unique recording id from the source, if any>"
title: "Meeting Title"
date: YYYY-MM-DD
time: "HH:MM TZ"               # null if unknown
duration: "45m"                # null if unknown
attendees:                     # the SOURCE'S notion of who was there —
  - name: "..."                # may need correction during speaker resolution
    email: "..."               # only if the source provides it
    role: "..."                # only if known
transcript_segments:           # structured form when the source diarizes
  - speaker: "..."             # resolved name OR "UNKNOWN_N" if unresolved
    speaker_raw: "..."         # the source's raw speaker label, for traceability
    text: "..."
raw_transcript_text: "..."     # the complete transcript. NEVER truncate.
source_summary: "..."          # the recorder's AI summary if present — a CLAIM, not a FACT
source_url: "..."              # link back to the source platform, if any
```

**Invariants:**
- `raw_transcript_text` is complete and untruncated. Always.
- `attendees` is a claim by the source. People invited ≠ people present.
- `source_summary` is TWO lossy layers deep (speech-to-text, then AI
  summarization). Both layers confabulate. Verify before writing anything
  from it into the brain.

Retain the raw transcript when the source provides one: file it as a sidecar
page with `type: source` at `sources/meetings/YYYY-MM-DD-{slug}-transcript`
(the default pack files raw evidence as `source` under `sources/`; never
invent `meeting-transcript`, and don't write the `transcript` alias) or keep
the source file reachable, and link it from the meeting page. The transcript is the canonical
evidence for every quote and claim check downstream. Put
`facts_backstop: false` in the sidecar's frontmatter: automatic fact
extraction would otherwise mine the raw transcript, garbles and banter
included, beside the verified meeting page (Phase 5).

**Redact before you retain.** A raw transcript routinely captures pasted
secrets and PII (a read-aloud API key, a screen-shared token, a private phone
number). Before writing the sidecar, scan for secret-shaped strings (`sk-…`,
`ghp_…`, `AKIA…`, bearer tokens, long hex/base64 blobs) and PII, and redact
matches to labeled placeholders — same deterministic deny-list /
`runPrivacyLint` model as `conversation-archive`. "Untruncated" means the
transcript's substance, never a live credential.

## Hardening notes

Read [hardening.md](hardening.md) for the full `#11257` eval-loop hardened operational workflow, safety gates, and verified CLI/MCP commands for this skill (kept past the 4,096-byte BM25F routing prefix so calibrated `v0.60.781.0` routing stays intact).

### Phase 5: Stage the Meeting Page (Gold-Standard Structure)

Stage `meetings/YYYY-MM-DD-<slug>` using this verified structure (keep the
`Attendees:` line plain without bold markup and matching `attendees:` slugs so
canonical `attended` edges extract cleanly):

```markdown
---
type: meeting
title: "{Meeting Title}"
date: {YYYY-MM-DD}
source_id: "{cal-evt-id}"
transcript_slug: sources/meetings/{YYYY-MM-DD-slug}-transcript
attendees: [{comma-separated people slugs, e.g. people/alice-example}]
companies: [{comma-separated company slugs, e.g. companies/acme-example}]
facts_backstop: false
---

# {Meeting Title}

Attendees: {comma-separated links to people pages of everyone in the room}
**Date:** {YYYY-MM-DD}
**Organizations:** {company links}
**Source:** {link to verbatim transcript sidecar}

## Summary

{3-5 bullet key outcomes grounded in the source.}

## Key Decisions

{Decisions with owner and rationale. If none: _No decisions — discussion only._}

## Action Items

{Tasks with owners and explicit due dates or unscheduled. If none: _None — exploratory conversation._}

## Discussion & Evidence

{Structured notes by topic with verbatim attributed quotes on the transcript branch; omit quotes on notes-only.}

## Open Questions

{Unresolved items and owners.}

## Related Pages

{Links to attendees, organizations, and verbatim transcript sidecar.}
```

## Output Format

Report:
- **Branch:** Transcript (meeting + sidecar) vs Notes-only
- **Target Brain & Visibility:** personal vs shared
- **Pages Written / Updated:** exact slugs (plus any skipped entity propagation)
- **Extraction Receipt:** `facts_backstop` and `chronicle_backstop` values
- **Verification Summary:** V1–V6 exact pass/skip/unavailable status
- **Raw Audio Upload:** `storagePath` (Local CLI approved) or `skipped`
- **Cleanup:** confirm unredacted temporary transcript files were deleted

## When it fails

Follow the [agent operator protocol](../conventions/agent-operator-protocol.md) for any gbrain error `code`, exit code, `[AGENT]` block, or notice block. Specific to this skill:

- **`write_pending` (exit 10):** record `request_id` in the local journal and await `get_write_request` before dependent writes.
- **Ambiguous attendee resolution:** stop and disambiguate before creating new `people/` stubs or propagating entity facts.

## Anti-Patterns

- Manufacturing quotes, timestamps, or speaker attributions on the notes-only branch.
- Uploading raw audio to a transcriber the user hasn't set up, or mutating a shared brain, without explicit user consent.
- Using bold `**Attendees:**` markup or mismatched `attendees:` frontmatter that breaks canonical `attended` edge extraction.
- Calling local-only `file_upload` on Hosted MCP instead of skipping raw audio cleanly.
