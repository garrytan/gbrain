---
name: voice-note-ingest
version: 0.1.0
description: Ingest a voice note with exact-phrasing preservation (never paraphrased). Routes content to originals/, concepts/, people/, companies/, ideas/, personal/, or voice-notes/ based on a decision tree. The user's exact words are the signal.
triggers:
  - "voice note"
  - "ingest this voice memo"
  - "transcribe and file"
  - "voice note ingest"
  - "save this audio note"
  - "audio message"
mutating: true
writes_pages: true
writes_to:
  - voice-notes/
  - originals/
  - concepts/
  - people/
  - companies/
  - ideas/
  - personal/
when_to_use: "Use when the user asks: \"voice note\", \"ingest this voice memo\", \"transcribe and file\", \"voice note ingest\", \"save this audio note\"."
---

# voice-note-ingest — Exact-Phrasing Voice Capture

> **Convention:** see [conventions/quality.md](../conventions/quality.md) for
> citation rules, back-link enforcement, and exact-phrasing requirements.
>
> **Convention:** see [_brain-filing-rules.md](../_brain-filing-rules.md) for
> the filing decision protocol.

## Iron Law

The user's **exact words** are the insight. Never paraphrase. Never clean
up. The vivid, unpolished, stream-of-consciousness phrasing captures
something that cleaned-up prose does not. Preserve it in block quotes.
The Analysis section can interpret; the transcript section is sacred.

- ✅ `"The ambition-to-lifespan ratio has never been more lopsided"`
- ❌ `User noted the tension between ambition and mortality`

## When to invoke

The user sends an audio or voice message via any channel (a chat app, a
voice memo upload, an agent host's audio attachment). The host agent typically provides
the transcript text. If not, transcribe it on this machine first, as below.

## Ask before uploading or filing

- **Transcribe locally by default,** for example with a local `whisper`
  (gbrain has no transcribe command). Only if that isn't possible, tell the
  user the provider, the likely cost and how long it keeps the audio, and get
  a yes before any raw audio leaves the machine. On a no, work from text they
  supply.
- **Before filing, show one preview and wait for a yes:** exact brain and
  source, who can read it, slugs, changes, redactions, and where the text goes
  next. That yes covers the whole preview; ask again only if it changes.
- **Say that filing can send the text on.** The brain's embedding provider and
  any model steps it has on (facts, events, atoms, takes) can read the page
  now or later, for money. `facts_backstop: false` in the frontmatter stops only
  the fact step. If the user doesn't want the rest and you can't confirm it's
  off, keep the note in a private local file and don't file it.
- **Don't promise that only the user can read it** because `gbrain whoami` says
  `shared: false`: access keys tied to no member aren't counted. On the brain
  host check `gbrain auth list` and `gbrain auth clients`; if you can't tell,
  say so in the preview.
- **Keep text only by default.** Keeping the audio is its own question in that
  preview, naming the file and the storage backend, and works only in the
  local CLI. If you found sensitive spans, don't keep the audio unless the user
  cleared each one.

## The pipeline

```
1. TRANSCRIBE  → Use the agent-provided transcript verbatim, OR
                 transcribe the audio locally if none was supplied.
2. ROUTE       → Apply the decision tree (below) to find the right
                 destination directory.
3. ASK         → Show the preview above and wait for a yes.
4. WRITE       → Create / update the destination brain page; preserve the
                 verbatim transcript in a block-quoted "User's Words"
                 section.
5. CROSS-LINK  → For every entity mentioned (person, company), add a
                 timeline back-link from THEIR brain page to THIS one
                 (Iron Law per conventions/quality.md).
6. STORE       → Only if the user said yes to keeping the audio: upload it
                 with `gbrain files upload-raw <audio> --page <slug>`
                 (S3 / Supabase Storage / local).
```

## Decision tree (where the content goes)

Apply in order. First match wins. If multiple categories apply, file to
the primary directory and cross-link to the others.

1. **Original idea, observation, or thesis** — the user is expressing a
   novel thought, framework, or connection THEY generated.
   → `originals/<slug>.md`. Use the user's vivid language for the slug.

2. **About a world concept they encountered** — a framework or model
   someone else created that the user is referencing.
   → `concepts/<slug>.md`.

3. **About a specific person** — new information, opinion, or observation
   about someone.
   → Update `people/<person>.md` timeline.

4. **About a specific company** — new info about a company.
   → Update `companies/<company>.md` timeline.

5. **A product or business idea** — something that could be built.
   → `ideas/<slug>.md`.

6. **A personal reflection** — therapy-adjacent, emotional, identity.
   → Append to appropriate `personal/<slug>.md`.

7. **None of the above / random thought / doesn't fit cleanly** —
   → `voice-notes/YYYY-MM-DD-<slug>.md` (catch-all).

**Multiple categories?** Create the primary page, then cross-link to all
others. If the voice note covers a person AND a novel idea, create the
originals/ page AND update the person's timeline.

## Brain page format

Keep the voice-note metadata in this skeleton for every route. The shown type
and subtype are for `originals/` on `gbrain-base-v2`; for `ideas/` on v2,
keep `type: concept` and use `subtype: idea`. For other routes or packs, use
the active source's declared type and the applicable subtype. Leave out
`storage_path` and the audio link when the audio wasn't kept.

```markdown
---
title: "[Title derived from content]"
type: concept
subtype: original
created: YYYY-MM-DD
updated: YYYY-MM-DD
tags: [voice-note, relevant-tags]
sources:
  voice-note:
    type: voice_note
    storage_path: "[gbrain storage URL or relative path]"
    acquired: YYYY-MM-DD
    acquired_via: "voice note from <channel>"
---

# Title

> Executive summary of what was said and why it matters.

## User's Words

> "Exact transcript, verbatim, preserving every word, hesitation, and verbal
> tic. This is the primary source material. Do not edit."

🔊 [Audio]([gbrain storage URL or relative path])

## Analysis

[What this means, why it matters, connections to other thinking. The
analysis is the agent's interpretation; the transcript above is sacred.]

## See Also

- [Related brain pages with relative links]

---

## Timeline

- **YYYY-MM-DD** | voice note from <channel> — [Brief description]
```

## Hardening notes

Read [hardening.md](hardening.md) for the full `#11257` eval-loop hardened operational workflow, safety gates, and verified CLI/MCP commands for this skill (kept past the 4,096-byte BM25F routing prefix so calibrated `v0.60.781.0` routing stays intact).

### Remote / Thin-Client Mode

- **Bind discovery, filing, and read-back to one connection:** check transport once via `<root>/bin/gbrain whoami --json` (or MCP `whoami`), and run all reads, writes, and read-back checks on that **same** MCP connection or verified absolute `<root>/bin/gbrain` launcher — never mix MCP `whoami` with ambient `gbrain` on `PATH` (which can silently file a private voice note into a different local or shared brain). When `transport` is `"oauth"` or `"legacy"` (a `gbrain connect` thin client), treat the CLI like Hosted MCP for storage and config: `gbrain storage`, `gbrain files upload-raw`, and `gbrain config set` are **host-only** (`requires_local_engine`, `fix.actor: "host_admin"`).
- **Degraded remote workflow & personal-visibility gate:** transcribe and redact locally in a `0700` temp dir (never touching `~/.gbrain`). Before filing private reflections (e.g. `personal/`), `whoami.shared === false` alone cannot guarantee personal-only access (a new team brain with no other members yet returns `shared: false`, `whoami.shared` omits unbound tokens/OAuth clients without a `member_id`, and path `personal/` adds no reader restriction without a folder rule): require **both** `whoami.shared === false` and independent confirmation of effective destination readers (including unbound tokens/OAuth clients) and personal audience (or verified folder reader restrictions, or explicit user consent to shared/team visibility); otherwise stop or stage locally. Verify effective write permission (`"write"` or `"admin"` in `scopes`), `write_source !== null`, `direct_write.prefixes`, and required ops in `available_operations` (falling back to `gbrain://capabilities` / MCP `capabilities` or `scopes` on `legacy`/older hosts), file text on that same bound connection (`put_page` / `append_page` / `add_timeline_entry`, polling `get_write_request` on exit `10`, falling back from `voice-notes/` on `folder_not_allowed`), skip raw-audio upload (omit `storage_path`), and report `Raw Audio: skipped (remote thin-client / hosted transport)`. See [hardening.md](hardening.md).

## Contract

- **Inputs:** a solo voice note audio file or transcript plus target brain visibility.
- **Guarantees:** prefers local transcription, redacts unapproved secrets/PII tracking `detected`/`removed`/`retained` separately, deduplicates on raw-byte `source_id`, guards `personal/` on shared brains, handles Hosted `folder_not_allowed` on `voice-notes/`, writes the target page before optional Local CLI `upload-raw`, and verifies with read-back.

## Output Format

Report:
- **Route & Slug:** route number, branch (new/append), exact slug(s)
- **Target Brain & Visibility:** personal vs shared
- **Sensitive Spans:** `detected`, `removed`, `retained`
- **Extraction Receipt:** `facts_backstop` and `chronicle_backstop` from write
  receipt
- **Raw Audio:** `storagePath` or `skipped (text-only / hosted transport)`
- **Read-Back & Cleanup:** confirmed / any discrepancy

## When it fails

Follow the [agent operator protocol](../conventions/agent-operator-protocol.md) for any gbrain error `code`, exit code, `[AGENT]` block, or notice block. Specific to this skill:

- **`folder_not_allowed` on `voice-notes/` (Hosted MCP):** ask an admin to enable `voice-notes/` or file into an approved built-in folder (`ideas/`, `daily/`, or `personal/` on a personal brain).
- **`write_pending` (exit 10):** poll `gbrain write-request` / `get_write_request` before running dependent timeline or audio-attach steps.

## Anti-Patterns

- Uploading raw audio to a cloud transcriber or calling `gbrain files upload-raw` before the target page exists (orphans audio in `unsorted/`).
- Hashing post-redaction text instead of raw input bytes for `source_id`.
- Filing private reflections under `personal/` on a shared workspace without explicit confirmation.
- Calling local-only `file_upload` on Hosted MCP or leaving unredacted temporary transcript files on disk.
