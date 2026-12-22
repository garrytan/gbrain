# conversation-archive — Hardening notes (#11257)

Full eval-loop hardened operational workflow for `skills/conversation-archive/SKILL.md` (moved to this companion file past the 4,096-byte BM25F routing prefix to stay within the 16 KB SKILL.md size cap while preserving calibrated `v0.60.781.0` routing).

Archive exported AI conversations and local agent session logs into GBrain under
`conversations/` so past technical decisions, ideas, and research stay
searchable.

## Boundaries

- **Live account sync (ChatGPT / Claude connectors):** use `chat-connectors`
  (if installed in the host catalog). Use `conversation-archive` for exported
  files (`conversations.json`, ZIP archives) and local session log files.
- **Human meetings and calls:** use `meeting-ingestion`.
- **Solo voice memos:** use `voice-note-ingest`.
- **General file / ZIP archive ingestion (non-AI-chat data exports):** use
  `file-archive-ingestion` (if installed in the host catalog; otherwise extract
  and file manually).
- **Recurring scheduled imports:** hand off the schedule to `cronify` or
  `automate-workflow` (if installed in the host catalog; otherwise run
  on-demand).
- **Execution evidence (CI/test/tool runs rather than speech):** use the separate opt-in `gbrain episodes query` or a scoped `episode_query` read ([engineering episodes](https://github.com/garrytan/gbrain/blob/master/docs/guides/engineering-episodes.md)); never enable it from archive consent or pass conversation text as an event.
- **Answering a question from existing archived conversations:** search
  `conversations/` first (`search { query, slug_prefix: "conversations/" }`);
  this skill is for importing and archiving conversation histories.

## Transport Matrix (Do Not Conflate)

| Capability | Local `gbrain` CLI | Local `gbrain serve` (stdio MCP) | Hosted GBrain MCP (`gbrain.io` CORE_OPS) |
|---|---|---|---|
| Brain identity & sharing check | `gbrain status` | `whoami` | `whoami` |
| Native transcript import | `gbrain transcripts ingest <path-or-glob> --format <fmt> [--provider <slug>] [--dry-run]` | CLI via `exec` | Unavailable (use Manual Lane) |
| Native gap status | `gbrain transcripts status` | CLI via `exec` | Unavailable |
| Native secret audit (importer-stamped pages only) | `gbrain transcripts audit-secrets [--source-id <S>] --json` | CLI via `exec` | Unavailable (use Manual verification) |
| Exact dedup lookup | `gbrain list --slug-prefix conversations/<p>/ --where origin_id=<id>` | `list_pages { slug_prefix, where: { origin_id } }` | `list_pages { slug_prefix, where: { origin_id } }` (paginate with `updated_after` + `updated_after_slug`) |
| Exact/keyword leak check | `gbrain search-exact "<phrase>"` | `search_exact` | `search { query: "<phrase>", match: "keyword", slug_prefix: "conversations/<p>/" }` |
| Write / update / append | `gbrain put`, `gbrain append`, `gbrain import <wave-dir> --allow-noncanonical-root --no-embed` | `put_page`, `edit_page`, `append_page` | `put_page`, `edit_page` (split >1 MB into part pages) |
| Scoped batch fact extraction (preview first; live run only after the user agrees) | `gbrain extract-conversation-facts --slugs <a,b> --limit <N> --dry-run` (then add `--max-cost-usd <USD>` only after user approval) | CLI via `exec` | Unavailable (never call per-turn `extract_facts` with `{ slug }`) |

### Remote Thin-Client Mode (`gbrain connect`, `transport: "oauth" | "legacy"`)

- **Bind discovery, filing, and read-back to one connection:** check transport once via `<root>/bin/gbrain whoami --json` (or MCP `whoami`), and run all writes and verification reads on that **same** MCP connection or verified absolute `<root>/bin/gbrain` launcher — never mix MCP `whoami` with ambient `gbrain` on `PATH`. Never treat a remote thin-client binary as a local engine, never probe local Postgres/PGLite or `~/.gbrain`, and never infer host CLI authority from `transport === "stdio"` alone.
- **Personal-visibility gate before private imports:** `whoami.shared === false` alone cannot guarantee personal-only access (a new team brain with no other members yet returns `shared: false`, `whoami.shared` omits unbound tokens/OAuth clients without a `member_id`, and `audience: owner` in frontmatter adds no reader restriction). Before importing private chats over a remote connection, require **both** `whoami.shared === false` and independent confirmation of effective destination readers (including unbound tokens/OAuth clients) and personal audience (or verified folder reader restrictions, or explicit user consent to shared/team visibility); otherwise stop and stage locally.
- **Route to Manual Lane (OAuth & legacy):** Native Lane commands (`gbrain transcripts ingest`, `gbrain transcripts status`, `gbrain transcripts audit-secrets`, `gbrain import`, `gbrain sync`, `gbrain extract-conversation-facts`, `gbrain embed`, `gbrain config set`) are **host-only** (`requires_local_engine`, `fix.actor: "host_admin"`). `gbrain delete <slug> --purge` is also host-only, but routes to `delete_page` and is refused server-side with `permission_denied` without deleting the page (non-purge `gbrain delete` routes to remote `delete_page`). Verify effective write permission (`"write"` or `"admin"` in `scopes`) and `write_source !== null` (honoring `direct_write.prefixes` when present), plus `put_page`, `append_page`, `list_pages`, `search`, and `get_write_request` in `available_operations` (when `whoami` omits `available_operations` or `direct_write` on `legacy` or older hosts, check `gbrain://capabilities` / MCP `capabilities` or fall back to effective `scopes` and `write_source`). Then run **Step 3B (Manual Lane)** on that same bound connection, pinning all dedup lookups (`list_pages`), collision checks, mutations, and verification reads to `whoami.write_source` (`source_id` / `--source`) on federated connections.
- **Large-page `trust_tier` preservation (`external_untrusted`):** keep **one page per `origin_id`** (never split into colliding multi-part `put_page` calls with the same `origin_id`). Whenever the JSON-encoded request frame exceeds the direct-frame cap (even for raw files slightly under 1 MB), thin-client `gbrain put <slug> --file <path>` switches to chunked `commit_page_upload` without forwarding `--content-origin tool_output` (recording `agent_written`), and bare host `gbrain import` assigns `operator_curated`. Use a write path that preserves `content_origin: "tool_output"` through commit — direct MCP upload session (`commit_page_upload` with `content_origin: "tool_output"` when available) or local CLI `gbrain put <slug> --file <path> --content-origin tool_output` on the brain host — and verify `get_page` read-back returns `trust_tier: "external_untrusted"` before reporting success.
- **Isolated state & patterns:** a managed thin-client launcher exports `GBRAIN_HOME=<root>` only inside its child process, not in the caller shell. Resolve optional private-pattern regexes explicitly from the verified installation root `<root>/.gbrain/harvest-private-patterns.txt` rather than an ambient `${GBRAIN_HOME:-$HOME}` shell fallback (which silently skips an installation-specific pattern file).
- **Fact extraction:** skip host-only `gbrain extract-conversation-facts` in remote mode and report `Fact extraction: skipped (host-only CLI)` (per-note MCP `extract_facts` or quarantined `gbrain extract-entities` runs only when explicitly requested and callable on the bound connection).

## Choose the Right Lane

1. **Native Lane (Local CLI — Search Copies):** fastest path for supported
   formats (`claude-code`, `codex`, `openclaw`, `chatgpt`, `claude-export`).
   - **Important fidelity caveat:** GBrain's native importer truncates very long
     messages (~4K chars) and summarizes tool activity with placeholders. Label
     native pages truthfully as **search copies** — never recommend deleting the
     user's original full export after a native import.
   - Native harness imports land in `conversations/sessions/YYYY-MM-DD-<harness>-<hash12>`
     carrying `transcript_import.session_id`. **Never mix Native and Manual
     lanes for the same provider**, or gap checks will miss existing pages and
     create duplicates.
2. **Manual Lane (Exact Verbatim Archival, Hosted MCP, or Manual-Only Providers):**
   required when the user needs exact untruncated preservation, runs on Hosted
   GBrain MCP, or imports manual-only providers (**Gemini**, **Cursor**, custom
   JSON/Markdown exports).

## Step 1: Preflight, Shared-Brain Check & Complete Redaction Scan

Before writing any page on either lane:

1. **Check target brain visibility:** run `gbrain status` (CLI) or `whoami`
   (MCP). Identify whether the target brain is a **personal single-member
   brain** or a **shared / team workspace** (on Hosted GBrain, every workspace
   member can read `conversations/`). If shared, stop and require explicit
   confirmation before importing private AI chats.
2. **Inspect the export locally without echoing secrets:** unzip consumer ZIP
   archives into a private local staging directory (`chmod 700`) to obtain
   `conversations.json` (or export files). Count total threads, date range,
   approximate byte size, and detect oversized threads (>1 MB or >24 MiB hard
   ceiling).
3. **Complete pre-write secret & PII scan (every persisted field):** scan the
   entire working export — **all turns, titles, slugs, and source URIs** (not
   merely sample turns) — using a deterministic local pre-pass for:
   - API keys & tokens (`sk-`, `ghp_`, `gho_`, `xoxb-`, `xoxp-`, `AKIA`,
     `AIza`, `Bearer `, `-----BEGIN ... PRIVATE KEY-----`, signed query
     params like `X-Amz-Signature=`, `token=`, `password=`)
   - Passwords, recovery codes, seed phrases, session cookies
   - Government/financial IDs (SSN, credit card, routing/account numbers)
   - Personal phone numbers, street addresses, or private emails the user did
     not explicitly approve keeping
   Replace every match with `<REDACTED:labeled_credential>` (or kind-tagged
   `<REDACTED:api_key>`, `<REDACTED:private_key>`, `<REDACTED:pii>`) so one
   pattern matches both Native and Manual lanes. Never print raw secret values
   into chat logs.
   - If the Native Lane's built-in scanner cannot cover arbitrary PII present
     in the export, redact a staged copy locally first or switch to the Manual
     Lane.

## Step 2: Paid-Flow Disclosure, Approval Preview & Canary Receipt Check

Present one concise consent preview before writing:

- **Target brain & visibility:** personal vs shared workspace (from `status` /
  `whoami`).
- **Exact input path & lane:** Native search copy vs Manual verbatim archive,
  exact destination prefix (`conversations/<provider>/` or
  `conversations/sessions/`).
- **Counts & redactions:** thread count, date range, oversized threads split or
  skipped, and total redacted spans by category (never raw values).
- **Real paid-flow disclosure (exact GBrain eligibility):**
  - `type: conversation` pages **skip** page-write `facts_backstop`
    (`conversation_pipeline`), so `facts_backstop: false` is a harmless belt
    only.
  - Real paid sweeps for conversation pages are controlled by
    **`auto_chronicle`** (default ON — one paid call per conversation page, e.g.
    4,000 calls for 4,000 threads) and **`cycle.conversation_facts_backfill.enabled`**
    (plus brain-wide `gbrain config set facts.extraction_enabled false`).
  - If the user declines paid background processing, confirm `auto_chronicle`
    and backfill are disabled (`gbrain config set auto_chronicle false`,
    `gbrain config set facts.extraction_enabled false`) — or stop before
    importing if policy status cannot be verified on Hosted MCP.

Wait for explicit approval, then run **one canary write** (or native dry-run)
and inspect `facts_backstop` and `chronicle_backstop` in the write receipt
before releasing any bulk wave. `gbrain transcripts ingest` doesn't print
those fields, and a zero backlog in `gbrain doctor` doesn't show that a step is
off: before a native canary, turn off every step the user declined (table in
[SKILL.md](SKILL.md)) and read each setting back. If any receipt shows an
unapproved paid flow queued, stop immediately.

## Step 3A: Native Lane (Local CLI)

1. Unzip consumer exports first so you pass the extracted file (e.g.
   `conversations.json`), never the raw ZIP.
2. Run dry-run first with **positional path** and explicit `--format` (note:
   `--source` is an alias for brain `--source-id`, NOT the provider!):
   ```bash
   gbrain transcripts ingest /path/to/conversations.json --format chatgpt --provider chatgpt --dry-run
   # Supported --format values: claude-code | codex | openclaw | chatgpt | claude-export
   ```
   Verify the dry-run output selected the exact supplied path (not ambient logs)
   and the expected destination prefix.
3. After user approval, run live without `--dry-run`:
   ```bash
   gbrain transcripts ingest /path/to/conversations.json --format chatgpt --provider chatgpt
   ```
4. Check gaps with `gbrain transcripts status` (found vs imported table;
   content-hash skip prevents duplicates).
5. Run native secret audit:
   ```bash
   gbrain transcripts audit-secrets --json
   # Pass --source-id <brain-source-id> when targeting a specific brain source
   ```

## Step 3B: Manual Lane (Verbatim Archive / Hosted MCP / Gemini / Cursor)

### Page & Turn Format (Parseable by GBrain)

Use GBrain's native turn syntax (no `## Transcript` wrapper) so archived pages
remain parseable by `gbrain extract-conversation-facts`:

```markdown
---
type: conversation
title: "Thread Title"
date: 2026-03-14
provider: claude
origin_id: "full-provider-conversation-uuid"
audience: owner
facts_backstop: false
---

**User** (2026-03-14 9:12 AM): First user turn text...

**Assistant** (2026-03-14 9:13 AM): First assistant turn text...
```

- Always store the full provider conversation ID in `origin_id` (never collide
  with GBrain's brain-mount `--source-id`).
- **Identity & collision check before every create:** look up `origin_id` first
  via `gbrain list --slug-prefix conversations/<provider>/ --where origin_id=<id>`
  or `list_pages { slug_prefix: "conversations/<provider>/", where: { origin_id: "<id>" } }`.
  - If found, reuse the recorded slug (even if the user renamed the thread) and
    never create a duplicate.
  - For a new thread, verify the candidate slug `conversations/<provider>/YYYY-MM-DD-<slug>-<id8>`
    is unoccupied before creating; disambiguate any collision.
  - When re-importing a thread that grew with new turns on an unchanged prefix,
    prefer `gbrain append <slug> --file <delta.md>` (CLI) or `append_page` with
    `expected_tail_sha256` and `request_id` (local stdio MCP); use full
    `put_page` replacement only on Hosted MCP or when earlier turns changed.
    For heading-scoped updates on a page, read with `get_page` `section:` and
    write back with `edit_page` `section:`.
- Use CLI `--content-origin tool_output` or `full` MCP `put_page`
  `content_origin: "tool_output"` (narrow MCP: widen via `request_tools`,
  use CLI, or stop blocked; never omit).

**Don't split a conversation for size.** One page per conversation is fine up
to the 24 MiB page ceiling: it is chunked and keyword-searchable at any size
under it, and a page over 1 MiB embeds after the write. Don't write `-p2`,
`-p3` part pages to get under a size limit. Only a conversation over 24 MiB
needs more than one page (exception: Hosted MCP lacks chunked upload above 1 MB,
so split on turn boundaries only when Hosted MCP rejects a single request, or
import on the brain host). Limits and costs:
`docs/guides/memory-boundaries.md#large-pages`.

### Staged Wave Ramp (>50 Threads)

Materialize **only the approved wave** in its own subdirectory (`wave-01/` of
10 threads -> `wave-02/` of 100 -> `wave-03/` of 500) so counts and parser
fidelity (roles, timestamps, turn counts) are verified between waves:

```bash
# Wave import (defer embedding until waves finish):
gbrain import ./staging/wave-01 --allow-noncanonical-root --no-embed
gbrain find conversations/<provider>/ --limit 20
gbrain embed --stale --pace
# Repo-staged (or `gbrain sync trigger --source <id>` on live autopilot):
gbrain sync --source <id> --no-pull --pace
```

### Manual Lane Secret Verification (Mandatory)

`gbrain transcripts audit-secrets` **only scans importer-stamped pages**
(`transcript_import` frontmatter) and returns 0 scanned for Manual Lane pages.
Therefore Manual Lane verification MUST run:
1. Complete pre-write scan of every staged file (all fields + turns), AND
2. Post-write prefix check for canonical secret markers (`sk-`, `ghp_`,
   `AKIA`, `BEGIN PRIVATE KEY`, `password:`) via `gbrain search-exact` (CLI)
   or `search { query, match: "keyword", slug_prefix: "conversations/<provider>/" }`
   (Hosted MCP). Report honestly which check actually ran.

## Step 4: Optional Scoped Fact Extraction (Local CLI Only)

Only after the user agrees to paid fact extraction after archival, preview free
first with `--dry-run` and run live only after the user approves the estimate:

```bash
gbrain extract-conversation-facts --slugs conversations/<provider>/<slug> --limit 10 --dry-run
# Only after the user agrees to the previewed cost:
gbrain extract-conversation-facts --slugs conversations/<provider>/<slug> --limit 10 --max-cost-usd 1.00
```

Use `--include-cron [jobs]` when explicitly opting into scheduled-job day
pages: archived OpenClaw cron day pages stay archived but are skipped by
default (`facts.extract_cron_jobs`, default `none`) while deterministic
agent-noise scrubbing is active (`facts.agent_noise_scrubber`, default `on`;
setting it to `off` or `shadow` also bypasses the default cron skip unless
`--include-cron` is explicitly passed).

On Hosted MCP, report `Fact extraction: skipped (no slug-scoped batch op on
Hosted MCP)` — never invoke per-turn `extract_facts` with a `slug` parameter.

## Leak Recovery

If a real credential is found on an already-written page:
1. **Tell the user immediately to rotate the leaked credential.**
2. State plainly that in-place redaction (`edit_page` / `put_page`) does
   **not** scrub prior page revisions, git history, synced copies, or backups.
3. Only if the user explicitly confirms permanent removal of the entire page
   (losing all turns and revisions), run:
   ```bash
   gbrain delete <slug> --expected-revision <rev> --purge
   ```

## Contract

- **Inputs:** exported AI chat files (`conversations.json`, ZIP archives) or local agent session logs.
- **Guarantees:** checks personal-vs-shared visibility, redacts credentials/PII across every persisted field before writing, discloses real paid-flow eligibility (`auto_chronicle`, backfill, `facts.extraction_enabled`), verifies a canary write receipt before bulk waves, and keeps one page per conversation up to 24 MiB.

## Anti-Patterns

- Mixing Native and Manual lanes for the same provider (breaks gap tracking and causes duplicates).
- Treating `gbrain transcripts audit-secrets` as coverage for Manual Lane pages (it scans only importer-stamped pages).
- Splitting a conversation under 24 MiB into part pages on local CLI or telling users to delete original exports after a Native search-copy import.
- Importing private chats into a shared workspace without explicit confirmation.

## When it fails

Follow the [agent operator protocol](../conventions/agent-operator-protocol.md) for any gbrain error `code`, exit code, `[AGENT]` block, or notice block. Specific to this skill:

- **`write_pending` (exit 10):** poll `gbrain write-request <request_id>` before advancing to the next wave.
- **Canary receipt shows unapproved `chronicle_backstop` / `facts_backstop`:** stop immediately before bulk waves and confirm config settings.

## Output Format

Report:
- **Lane & Fidelity:** Native search copy (truncated/placeholder caveat — keep
  original export) vs Manual verbatim archive
- **Target Brain & Visibility:** personal vs shared workspace
- **Imported / Updated / Skipped / Split:** exact counts and prefix
- **Extraction Receipt:** `facts_backstop` and `chronicle_backstop` values read
  from the canary receipt
- **Verification Ran:** `transcripts audit-secrets` (Native) or pre-write full
  scan + post-write `search-exact` / keyword `search` (Manual)
- **Cleanup:** confirm temporary unzipped staging directories were deleted
