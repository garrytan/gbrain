# What belongs in shared memory

**Say to your agent:** *"Remember my preference for short recommendations, but keep this session's setup and credentials out of shared memory."*

GBrain can carry durable facts and preferences between agents that have access to
the same brain and source. It does not replace the harness's identity,
instructions, configuration, or permission controls.

## Durable knowledge versus runtime state

Save explicit requests to remember with provenance: preferences, corrections,
decisions, commitments, and facts the user wants available later. For example,
"I want meeting briefs in three bullets" is useful shared knowledge. Recall it
before the next brief, and verify corrections against the stored record.

Keep current task progress, temporary tool output, local paths, enabled plugins,
MCP connection settings, credentials, and harness activation state in the
appropriate local configuration or session state. A remembered preference does
not install a skill, change an authorization grant, or override higher-priority
instructions. Do not put secrets in memory pages. A durable decision about a
setup can be recorded without copying its credentials or assuming that setup is
active in another harness.

Automatic capture is opt-in, except the [conversation archive](conversation-archive.md): on a
personal brain it is on by default and keeps one redacted page per conversation
per day from the harness sessions on this machine (nothing leaves a keyless
machine; `gbrain transcripts archive off` stops it, and a shared brain is only
offered it). It extracts no facts. Installing the harness hooks opts into the
compaction and SessionEnd capture lanes; `gbrain config set
memory.auto_writeback off` stops every capture lane, and `gbrain bootstrap
harness --remove` stops the hooks from banking session text at all (see
[ambient writeback](ambient-writeback.md#capture-lanes-and-the-off-switch)).
Time-limited facts need an explicit TTL; ordinary
saved facts do not expire just because they describe a temporary situation.

In a shared chat, the owner's own questions are answered at the owner's full
scope, with every item marked by whether the people in the room could have
read it ([rooms](rooms.md)). The marks are for the agent's judgment about what
to say; they do not keep the raw results out of a group transcript, so the
harness must.
`forget` withdraws a fact from active recall, not from all source material,
history, or private backups. To remove the text itself from live stores, the
owner runs a [purge](#purge) on the brain host. See [ambient writeback](ambient-writeback.md).

## What a write costs

Saving text or a fact never waits on a generative model: a write is
acknowledged and keyword-queryable without one. Embeddings are the configured
feature (`remember` embeds before saving to detect near-duplicates; pages embed
just after the save, and a page over 1 MiB embeds later through the stale
sweep: see [large pages](#large-pages)). With default settings each saved page of an
extraction-eligible type (note, meeting, email and similar) also gets one facts
extraction call after it is saved; it runs as a queued job, is attributed to the
write that caused it, and stops with `gbrain config set facts.extraction_enabled
false`.
`gbrain config set facts.page_write_notability_filter medium-and-up` keeps
only high- and medium-notability facts from page writes (`high-only` keeps the
high tier, as sync does; `all`, the default, keeps every tier). Image OCR, when turned on (`embedding_image_ocr`), runs before the save.
Text that comes from an image isn't checked like other imported text; image
import is off by default (`embedding_multimodal`).
Set `GBRAIN_AI_CALL_LOG=<path>` to record every model call a process makes (kind,
model, tokens, duration, and the write request, job or cycle phase it served; no
prompt or response text).

## Page writes and the graph are separate outcomes

| Write path | Graph behavior |
|---|---|
| Trusted local `put_page` / capture | Extracts supported page references without an LLM when auto-linking is enabled. |
| MCP `put_page` / capture / `edit_page`, including stdio | Saves body references as text; no inline graph extraction. The receipt reports `auto_links.skipped: remote`. |
| Post-commit `links` effect of an MCP page write | Adds untyped `mentions` edges (`link_source: mcp-remote-mention`) for the body's markdown links, `[[wikilinks]]` and page-path mentions whose target already exists in the same source, is not deleted, is visible to the writer and is inside its slug grant. No typed, frontmatter, timeline or cross-source edges and no new pages. The receipt reports `auto_links.mention_links: queued`; `get_write_request` lists the effect with `added`/`removed` counts, plus `invalid_targets` (reason `invalid_slug`) for any target that is not a valid slug (`[[../x]]`, a backslash, an encoded separator): those are skipped and the page's other edges still land (#7008). A remote `append_page` to the page body queues the same effect over the appended text only: it adds edges for what that text mentions and never removes one (#7122). `gbrain config set mcp.remote_auto_links off` (or `auto_link off`) disables it. |
| Stdio `gbrain serve` | Has bounded, best-effort startup and idle maintenance sweeps, unless disabled. This is eventual maintenance, not a guarantee that a remote write immediately has edges. |
| `gbrain serve --http` | Does not self-sweep. The host must run maintenance explicitly. |

For an HTTP brain, ask the host operator to run `gbrain sweep --once` (it can
delegate to the live server over local IPC), or explicitly extract links and
timeline entries for the intended source. Use an authorized `add_link` operation
for an edge needed immediately, then verify it with `get_links` or a graph query.
Check the write receipt and the graph separately; a saved page is not proof of
graph reconciliation. See [graph setup](../../INSTALL_FOR_AGENTS.md#step-45-wire-the-knowledge-graph).

A timeline entry has no update or remove operation: `add_timeline_entry`
returns the rendered bullet, and editing or deleting that bullet in the page's
Timeline section through `edit_page` (with `expected_revision`) refreshes or
removes its row, because the page is the system of record for timeline rows.

<a id="save-as-private"></a>
## Save an answer or idea page as private

GBrain saves an answer, idea page or drift report as private when something it was
made from is private. A page made only from open ones has no `visibility` label, so
everyone you added to that brain or source can read it. To keep that one for its
owner too:

| What writes the page | How to make it private |
|---|---|
| `gbrain think --save`, `gbrain brainstorm`, `gbrain lsd --save` | Add `--visibility private` |
| An agent connected over MCP, where `think` never saves | Save the answer with `put_page` and `visibility: private` in its frontmatter |
| The scheduled drift report (off by default) | `gbrain config set dream.drift.visibility private` |
| [Pinned questions](pinned-questions.md) | Nothing to do: their pages are always the owner's |

The label is stored together with the text, so the page is never open in between.
It stays when GBrain writes the same page again, and a `--resume` of such a
brainstorm run saves its page as private too. To share the page later, set
`visibility: world` on it; if GBrain writes it again from something private, it
becomes private again. A connection you let read private pages still reads it.

<a id="remote-writes-private-facts"></a>
## Remote writes and private fact rows

A remote `put_page` never deletes a page's private Facts rows or rewords their claims, the brain owner's included:
a stored private row its content leaves out comes back, a row it rewords is kept beside the new text, and a row written
with the same number and claim takes the other cells it writes. So a writer that cannot see those rows cannot lose them,
whichever view it read. When gbrain cannot read the stored Facts table (one damaged row is enough), reads leave the whole
table out, so a save that does not carry it is [refused](write-refusals.md#unreadable_facts_table) and changes nothing.
A save whose own Facts table cannot be read is refused when it would drop a stored private row. The owner withdraws or replaces a claim by naming its row: `recall`
with `entity: <slug>` and `source_id` looks up the facts filed under that entity with their ids,
`forget_fact` withdraws one along with every row of that entity stating the same claim, and a `put_page` that
adds a new `private` row with a different statement adds its replacement. `forget_fact` refuses a fact on or
about a private page and a row more trusted than remote writes; for those, use the local CLI (`gbrain forget <id>`),
which also writes a page as given.

<a id="page-saves-and-filed-facts"></a>
## Whole-page saves and the facts already on a page

`put_page`, `put_pages` and `capture` replace a page's text, but facts can reach the page without the writer knowing:
automatic extraction adds them, and so do `remember` and edits to the file.

- **Automatic facts** go when the text they were extracted from goes. A page saved again without a `## Facts` table
  drops the ones whose sentence or number is no longer in it. New line breaks, list marks, bold or links around the
  same words drop nothing. The next extraction adds the new ones. A fact that was ever more trusted than the writer
  stays, even after a less trusted save lowered it with the page; `forget` it when it is outdated.
- **Facts someone added** are removed only by a writer that had them in front of it. When a save brings its own table
  without them, gbrain puts them back on their old row numbers, and the reply says so in `facts_kept`. It gives each
  fact's text, id and `forget` command, or only a message when the caller may not read the fact. Secrets in it are redacted as in every other read.

A writer counts as having seen the page's facts when its table is empty (the section with no rows) or still states a
row that automatic extraction, `remember` or a file edit put there: the same words with the same `source`, whatever its
row number. If the only such row is the one you removed, it comes back with the notice. With `force: true` only an empty
table counts, because the writer's read may be old. A row whose `source` label also
appears in the sent table counts as that program's own and is replaced as before, unless `remember` or a file edit
added it.

A save whose table has text between its rows, so that the kept facts can't be written into it, is refused with
`invalid_fence` and changes nothing. Move the text out of the table, or add the page's own facts to it, and save again.

To remove a fact for certain, use `gbrain forget <id>` (the `forget` tool) or delete its row in the page's file.

<a id="large-pages"></a>
## Large pages

**Say to your agent:** *"Import this long conversation export as one page and
make it searchable. Tell me what embedding it will cost before you spend
anything."* The agent imports the file on the brain host with
`gbrain import <file>`, checks that keyword search finds it, and asks before
running `gbrain embed`.

**Say to your agent:** *"I upgraded gbrain. Which of my big pages couldn't be
found before, and what would it cost to embed them now?"* The agent runs
`gbrain reindex --oversized --dry-run --json` and `gbrain doctor --json`, then
asks before `gbrain embed --held --source <id> --max-usd <N>`, one source at a time.

A page stays one page whatever its size: one slug, one title, one set of
links. Size no longer decides whether search can find it. Every Markdown page
up to the page ceiling is stored, chunked and keyword-indexed when it is
written: 256 MiB on Postgres and 128 MiB on PGLite (`pages.max_bytes` lowers
it), or 24 MiB (25,165,824 bytes) while [segmented storage](#segmented-page-storage)
is off. Don't split a page by hand to make it searchable.

| Page body | Keyword search | Meaning (vector) search |
| --- | --- | --- |
| Up to 1 MiB | right after the write | right after the write |
| Over 1 MiB, up to the page ceiling (a *large* page) | right after the write | after the write commits, when the stale sweep embeds it (`gbrain embed --stale`, sync's embed pass, autopilot) |
| Over the page ceiling | refused with [`file_too_large`](write-refusals.md#file_too_large); nothing is stored | — |

Code files keep a lower limit; see [limits per entry point](#large-page-limits).

A large page commits without vectors, so a big write never waits on the
embedding provider. It also differs from a small page in three ways. Its
chunks use the free title context tier, never a per-chunk model synopsis.
Before it is embedded, the junk check samples its head, middle and tail
instead of reading the whole body. And gbrain keeps a bounded number of
version snapshots of it, so a page appended to every day doesn't store its
whole body again in history on every write.

An operator who set a lower `content_sanity.bytes_block` (the
`GBRAIN_PAGE_BLOCK_BYTES` env var, the config file, or the database config)
stops embedding above that value: such a page is stored with an `embed_skip`
marker and gets no vectors, but it is still chunked, so keyword search finds
it. The same holds for any page with an `embed_skip` marker. The default is
the page ceiling, so nothing is skipped for size unless someone lowered it.

**What a write says about size.** `put_page`, `remember` and sync receipts
carry the same field for a large or `embed_skip` page, so the writer learns on
the write itself, without reading the sync log. `size_state` on a page receipt
(and on `remember` when it appended to such a page) is
`{ embedding, reason, bytes }`; a sync receipt has `size_states`:
`{ total, pages }` with the first 50 pages, each with its `slug`, `path` (a
managed sync) and the same fields, and the sync output prints a line per page.
An ordinary page carries no field.

| `embedding` | `reason` | What happened |
| --- | --- | --- |
| `deferred` | `large_page` | Over 1 MiB: committed with chunks and no vectors; the embedding sweep embeds it after the commit, under `embed.max_usd_per_page`. |
| `partial` | `spend_cap` | The per-page cap stopped embedding; the rest stays keyword-only. |
| `held` | e.g. `upgrade_backfill` | Embedding waits for the user's approval of the previewed cost (`gbrain embed --held --dry-run`, then one source at a time). |
| `skipped` | `oversized` | Over the operator's `bytes_block`: chunked and keyword-searchable, never embedded. |
| `skipped` | `operator_marker` | Another `embed_skip` marker: chunked and keyword-searchable, never embedded. |

A body over the page ceiling, or `put_page` content over 24 MiB, has no
receipt: the write is refused as `request_too_large`.

<a id="adding-to-a-large-page"></a>
### Adding to or uploading a large page

Don't send a growing page back whole to add a line. `append_page` (CLI
`gbrain append <slug>`, text from `--file` or stdin) adds text to the end of a
page in time proportional to the text. It takes a `request_id`, so a retry
never appends twice, and `expected_tail_sha256` refuses `tail_changed` when
another writer appended first. `edit_page` on a page stored in segments
rewrites only the segments a body-text match touches (an edit that reaches the
header or the timeline marker prepares the whole body instead); `within`
restricts the match to a range a window read returned.

A page bigger than one request (see the limits below) goes in an upload session:
`begin_page_upload`, then `upload_page_part` from part 0, then
`commit_page_upload`, which returns `put_page`'s receipt. `get_page_upload`
resumes after a lost reply and `abort_page_upload` discards the session.
On a remote brain, `gbrain put --file`, `gbrain capture --file` and
`gbrain append` switch to a session when the request is over the connection's
limit. A session belongs to the connection, source and
page that began it, its staged bytes count against the `persistence.limits`
upload quotas, and an idle session expires.

<a id="reading-part-of-a-page"></a>
### Reading part of a page

**Say to your agent:** *"Show me just the Next steps section of the
acme-example meeting page."* The agent runs
`gbrain get <slug> --section "Next steps"` (MCP: `get_page` with
`section`) instead of reading the whole page.

**Say to your agent:** *"Where does the widget plan page mention pricing?"*
The agent runs `gbrain get <slug> --grep pricing --context 1` (MCP:
`get_page` with `grep` and `context`).

`--section` returns the first section whose heading matches (case does not
matter), down to the next heading of the same or a higher level, with the
headings above it. If no heading matches, the error lists the page's headings
(up to 20). `--grep` returns each paragraph with a line containing the text
(plain text, not a pattern; `--grep 'uptime|SLA'` also matches either word,
while a spaced pipe such as `'| seats |'` stays literal) plus `--context`
paragraphs either side (default 1, at most 5), with line numbers and
`total_matches`. It returns at most 50
matching paragraphs and 100,000 characters, and says `truncated` when it
stops early. The line numbers are the ones a `--body window` read takes:
`gbrain get <slug> --body window --lines 100-140` reads lines 100 to 140
(`--lines 100` reads one line, `--bytes 0-999` the first 1,000 bytes). You can
also append `#line=100` (centered 20 lines each side) or `#line=100-140`
directly to the slug in `get_page` or `gbrain get '<slug>#line=100-140'`.
Both read the same text a window does, so they show a remote caller nothing a
window would not, and they work on segmented pages one segment at a time.
Every `get_page` response carries `chars`, the characters of page text it
returned.

<a id="segmented-page-storage"></a>
### Segmented page storage

A page over 1 MiB is stored as segments of about 256 KiB instead of one text
column (`pages.segmented_storage`, on by default). Reading a window, an
outline or a chunk's context costs the size of the window, not the page, and
a rewrite re-indexes only the segments that changed. Pages at or under 1 MiB
are stored exactly as before; a segmented page goes back to one column when a
write leaves it at or under 512 KiB.

A body that arrives as one string (`put_page`, `put_pages`, `capture` content
and `gbrain put` stdin) stays limited to 24 MiB per call. A larger page comes
in by `gbrain import` or `gbrain sync` of its file. On a source backed by
files that is only the file at its own place in the checkout, which gbrain
never rewrites; a database-only source takes it by `gbrain import`.

The switch stays off while an older gbrain writes to the same brain: a
gbrain older than the release that turned it on by default (v0.60.290.0
included), or one that stamps no version, that in the last 7 days admitted or
published a managed write, logged an import, sync or connector run, or ran a
resident process keeps new pages inline, even when the setting is `on`.
`gbrain doctor` check `segmented_storage` shows the configured and effective
value and names each blocking host by UUID. Run `gbrain upgrade` there; the
hold clears 7 days after that writer's last write. An older binary's
single-page write on a brain without managed persistence (a classic brain
shared by several hosts) is not detected: upgrade every host that writes to
such a brain, or run `gbrain config set pages.segmented_storage off` until
they are upgraded.

<a id="segmented-searchable"></a>
**When a segmented write is searchable.** The receipt of a write that stores a
page in segments says `searchable`. A new page up to 4 MiB, and every rewrite of
a segmented page, is searchable when it commits (`searchable: true`). A larger
new page commits first and builds its chunks and keyword index right after,
about 10 seconds for 20 MB: its receipt says `searchable: "pending"`, with
`searchable_retry_after_ms` and a `searchable_fix` that reads the receipt again
(`get_write_request`, `gbrain write-request -- <id>`). Read it at that interval
until it says `searchable: true`; search finds the page from then on. Until
then, search does not return the page. If it still says `"pending"` after a
minute, no running gbrain process is building it (a brain with no resident
writer, or a build that died): `gbrain projections drain`, the fix's fallback,
builds it now, and doctor `text_projection_readiness` names how many such
pages wait. A quarantined page says
`searchable: false`. A managed `gbrain import` or `gbrain sync` of such a
page replies the same way, when the write commits: its result says
`searchable: "pending"` and `projection: "pending"` with the `request_id` to read
again, `searchable_retry_after_ms` and `searchable_fix`, and the build does not
hold up the source's next write. A new page up to 4 MiB still imports
searchable (`searchable: true`).

Deleting and restoring a segmented page on a source backed by files works up
to the page ceiling. A restore reserves room for its file twice (the staging
file and the file) in the worktree recovery budget, so with the switch on
`persistence.limits.worktree_recovery_bytes` defaults to twice `pages.max_bytes`
plus 2 MiB, never less than 256 MiB (514 MiB on Postgres and 258 MiB on PGLite
at the default ceilings). A value you set is kept; a page that does not fit it
is refused with `request_too_large` before anything is touched. A restored
page is searchable when the restore commits, or, when its chunks were never
built, right after it (`gbrain projections drain` builds it if that build
dies).

<a id="segmented-withdrawal-mirror"></a>
**Withdrawals rewrite a segmented page's file.** `forget`, `forget_fact` and
`purge_fact` on a page stored in segments, on a source backed by files,
rewrite its canonical file as they rewrite an inline page's: the file shows the
row forgotten, or loses the purged row, and holds the bytes `gbrain export`
writes for the page. The file is streamed from the segments into its staging
file, one segment at a time, and never held whole. `forget` and `forget_fact`
publish the struck file in their own write, before the withdrawal commits;
`purge_fact`'s mirror writes it afterwards and its Git effect commits it. The
mirror's recovery record names that staging file by path and SHA-256 instead
of holding the file, so the mirror reserves the file once in
the recovery budget. A mirror interrupted before, during or after writing the
staging file finishes on the writer's next pass: a staging file a crash cut
short is discarded and written again.

<a id="segmented-doctor-skips"></a>
**What doctor does not read on a segmented page.** Some doctor checks read a
page's whole body as one string, and a page stored in segments has none.
Those checks say how many such pages they passed by:
`scraper_junk_pages`, `markdown_body_completeness`,
`link_resolution_opportunity`, `fence_integrity`, `core_memory` and
`extract_health` (its facts-backlog overlay) carry `skipped_segmented: N` in
`gbrain doctor --json` and end their message with `skipped (segmented): N`.
`gbrain repair frontmatter` reports the same count (residual
`skipped_segmented` and a warning) for the stored bodies it does not check;
it still checks their files. An `ok` from such a check covers only the pages
it read. The field is absent when no page is stored in segments.
Core memory reads a core page stored in segments back whole up to 24 MiB,
as it reads an inline page, so `core_memory` counts only the core pages over
24 MiB, which core leaves out of every session and of its budget. A
frontmatter re-import of a page stored in segments works the same way up to
24 MiB; over it the file is listed `needs_review` with `page_body_segmented`
and nothing is written.

While the switch is off (`gbrain config set pages.segmented_storage off`, or
held by an older writer), new pages are stored inline up to 24 MiB as before.
Pages already stored in segments stay readable and exportable; a write that
would leave one over 24 MiB is refused until the switch is on again.

<a id="large-page-limits"></a>
### Limits per entry point

The page ceiling applies everywhere, but some transports carry less. When one
of them refuses a page under 24 MiB, send the page by file instead: nothing is
wrong with the page.

| Entry point | Limit | What to do above it today |
| --- | --- | --- |
| Markdown import and sync (`gbrain import`, `gbrain sync`, the managed sync blob read) | the page ceiling: 256 MiB on Postgres, 128 MiB on PGLite (24 MiB while segmented storage is off); above 24 MiB on a source backed by files, only from the file's own place in the checkout | — |
| CLI stdin (`gbrain put`, `gbrain capture --stdin`) | 24 MiB (was 5 MB) | `gbrain import` the file |
| MCP stdio (local agents, `gbrain serve`) | 64 MiB per JSON-RPC message (the MCP SDK default of 10 MiB is raised), so a JSON-escaped page at the ceiling fits | — |
| MCP over HTTP (`gbrain serve --http`) | 4 MiB request body (the MCP SDK default; `GBRAIN_HTTP_MAX_BODY_BYTES` overrides it) | an [upload session](#adding-to-a-large-page), or sync or the CLI on the brain host |
| Legacy HTTP transport | 1 MiB (`GBRAIN_HTTP_MAX_BODY_BYTES`) | the same |
| `put_pages` batch | 8 MiB per batch | send large pages one per `put_page`, or by file |
| Persistence journal | 64 MiB of outstanding JSON-escaped write intent per principal (was 32 MiB), 256 MiB per brain | nothing: a second large write waits for the first |
| Local persistence socket (IPC) | 32 MiB per frame, JSON-escaped | nothing for ordinary text; only a pathological page (mostly quotes or backslashes) reaches it below the ceiling |
| Pre-push secret scan | 512 MiB per staged file: up to 25 MiB a file is scanned whole, above it in bounded windows streamed from git; gbrain still never writes a canonical file over 25 MiB | split the file, or `git rm --cached` it |
| GitHub | warns at 50 MB, rejects at 100 MB | — |
| Export | streams a page stored in segments, up to the page ceiling; aborts on an inline page whose payload is over 32 MiB, which the 24 MiB ceiling makes unreachable | — |
| Company-brain inspection | 5 MB per file | unchanged |
| Transcript ingest and conversation archive input (Claude Code and Codex `.jsonl`) | no limit: read in pieces (`--max-bytes` sets one) | nothing to do |
| Code files | 5 MB | unchanged |
| Document conversion (`gbrain capture --file`, `gbrain import <file>`, `gbrain import <dir> --convert-documents`, inbox drops for `.docx`/`.xlsx`/`.pptx`/`.csv`/`.tsv`/`.svg`) | 32 MiB input (5 MiB `.svg`; ZIP 16 MiB/member, 64 MiB decompressed, 5,000 entries, default 200× ratio after 1 MiB grace via `ingestion.zip_max_ratio`; 50 sheets / 10,000 rows × 100 cols; output capped at 24 MiB minus 64 KiB headroom) | split or shrink the file, or raise `ingestion.zip_max_ratio` (1–10,000) for a known-safe archive |
| HEIC / HEIF / AVIF image decoding (`gbrain import`, multimodal image sync) | 268,402,689 px default (`ingestion.max_image_pixels`), 32,768 max dimension, 15 s decode timeout | resize the image, or raise `ingestion.max_image_pixels` (1,024–2,000,000,000) for a known-safe photo |

**Reading a large page.** Large reads come back in windows, not as one
response, because agent transports and harness result caps can't carry tens of
megabytes. The [`get_page` reference](../mcp/TOOL_REFERENCE.md#get_page)
describes how to read the next window.

**Cost.** Chunking and keyword indexing run locally and cost nothing.
Embedding a large page costs about $0.15 per 10 MB at the default embedding
model, so a 24 MiB page costs about $0.40 and one at the 256 MiB ceiling about $4. Each page has a paid
spend cap, `embed.max_usd_per_page` (default $2), covering its embedding at
every paid entry point (the stale sweep, `gbrain embed`, the post-write
embedding job). A large page uses the free title context tier, never paid
per-chunk synopses; conversation facts keep their own 25 MiB input bound and
are not yet metered by this cap. When several caps apply,
the lowest wins: the per-page cap, the run's consent cap (`--max-usd`),
`embed.backfill_max_usd` and `embed.backfill_max_usd_per_source_24h`. A page
over its cap is still keyword-searchable, and its newest chunks are embedded
first, up to the cap. Doctor's `partial_embedding` check counts such pages by
source and prints each source's approve command with a concrete N,
`gbrain embed --held --source <id> --max-usd <N>`; raising a cap is the
user's call.

<a id="large-pages-upgrade"></a>
**After upgrading.** Older releases stored a page over 500 KB with an
`embed_skip` marker (reason `oversized`) and no chunks. `gbrain upgrade` (its
`gbrain post-upgrade` step) re-chunks and keyword-indexes those pages itself
for up to two minutes, on the CPU, on keyless brains too, and prints a receipt;
`gbrain reindex --oversized` does the rest. The backfill is idempotent and
resumes where it stopped. It removes only gate-written markers whose reason is
`oversized`, and the matching `content_flag: oversized`; a page above the
operator's effective `bytes_block` keeps both and is re-chunked for keyword
search with no vectors. The backfill never embeds: the
next stale run (`gbrain embed --stale`, the cycle's embed phase, the
embed-backfill job) gives the pages their vectors under the spending caps every
page has. A stale run also takes such a marker off by itself, without writing a
file, so a page whose rewrite is refused (an invalid fence, for example, listed
under `failed`) gets its chunks and vectors too. Doctor `oversized_pages` counts
the pages that still carry the marker, with and without chunks.

<a id="holds-that-open"></a>
**Holds that open by themselves.** Earlier releases held those pages for your
approval (`upgrade_backfill`), and the conversation archive holds what it
catches up on (`archive_backfill`). Once its own queue is empty, a stale run
opens these holds when `spend.posture` is `tokenmax`, when the provider bills
nothing, or when all of them together cost no more than $5, counting what it
opened that way before. If you set `sync.cost_gate_min_usd`, that amount
applies instead of the $5, and also to pages whose old marker was taken off
(`old_size_mark`). If you haven't set it, those pages start without a
question whatever they cost, within the caps below, and don't count toward the
$5: they waited only for the old marker. A scheduled `gbrain embed --stale` doesn't ask again about a
page it opened, so new notes never wait behind one. A conversation day held only until it closes
(`archive_open_day`) opens once it hasn't changed for two days. It opens about
5,000 passages at a time, short pages first, and the caps of the run, the day,
the source and the page stay in force. A run you approved for a price leaves
what it opens to the next run, and a job you queued yourself opens nothing.

If they cost more, or the model has no price, they keep waiting. Your agent is
told once, with the amount and the number of pages
(`embedding_waits_for_approval`). From then on they wait for your answer: when
you approve one source, the others stay held even if they are cheap by
themselves, until you approve them or raise the amount. Pages held after that
question are judged by themselves: they open within the amount, and once they
alone cost more, your agent asks again about everything that waits. These never open by themselves: a page you
marked `embed_skip`, a page at its cap, an imported call (`call_import`), a page
from a client in `mcp.paid_calls_off`, and a junk hold.

Doctor's `embeddings` check says how many passages have waited more than two
days for their vector, on how many pages and why; `partial_embedding` lists the
holds and caps with what they would cost.

`gbrain embed --held --dry-run` lists every source, writes nothing and prints one approve command per source; an
approval covers one source, so `--held --max-usd` needs `--source` when held
pages span several sources. `--max-usd N` is two things at once: the run's
hard cap and the extra allowance saved on each page it approves, so the
printed N is a ceiling (the estimate x1.5, at least $0.25), not the estimate.
It works on every provider; on a local one that bills nothing the printed N is
$0.01 and the run costs nothing. A run stopped by its cap, or interrupted,
keeps every vector it wrote: the page it was on is no longer held and the stale
sweep finishes it under its new allowance, and pages it never reached stay
held for the next approval. `gbrain embed --held --source <id> --yes` approves
the listed pages without an amount from you: it prints N and uses it. `--yes` on
`--slugs` never approves a held page. An approval is
refused, with every hold and cap unchanged, when embeddings are unavailable
(disabled, no provider credentials) or the paid model has no price.

```bash
gbrain reindex --oversized --dry-run --json      # preview the backfill: free, no provider calls
gbrain reindex --oversized --source <id>         # run it now for one source
gbrain embed --held --dry-run                    # every source: held pages, the cost to finish, one approve command each (free)
gbrain embed --held --source <id> --max-usd 2    # embed one source's held pages: $2 caps the run and is each page's extra allowance (paid)
gbrain embed --slugs <slug> --source <id> --max-usd 1  # embed one page, capped at $1 (paid)
gbrain search "<a phrase from deep in the page>" # keyword search finds it before any embedding
gbrain doctor --only partial_embedding --json    # pages embedded only up to their cap
gbrain config set embed.max_usd_per_page 5       # raise the per-page cap (ask the user first)
```

## Where text goes

Local storage does not mean every enabled feature runs locally. Keyless keyword
retrieval and deterministic link extraction need no model API. Configured cloud
embeddings receive the text being embedded; rerankers receive the query and
candidate passages; expansion receives the query; synthesis and LLM extraction
receive the relevant retrieved content or source text. Self-hosted providers have
their own deployment boundary. The connected agent's own model also receives
whatever memory its harness includes in context, even on a keyless GBrain setup.

Access designations decide who reads a page, not which configured providers
process it, and they do not exclude a page from processing that is turned on.
A page with `readable_by`, a folder rule or `visibility: private` is embedded
like every other page, so the configured embedding provider receives its text.
Private facts and takes are embedded on their own, so the provider receives
their text too. When contextual retrieval runs at the synopsis tier, the chat
model also receives the page's title and text (with private fact rows and takes
removed). GBrain cannot tell a local endpoint from a remote one, because a
recipe's base URL can point anywhere. A self-hosted embedding provider (and
synopsis model) on hardware you control keeps restricted text in house for
embedding and contextual retrieval only. Every other enabled provider, such as
a reranker or a chat model, can still receive restricted text, so self-host or
turn off each one that must not. A decision provider follows the same rule.
If you set `decide.egress.private deny`, System One calls to TypeSafe leave out
restricted pages, private facts and conversation text, except for the reranking
slot; an `llm:` decision provider is not covered by that setting.

Reporting back through Wakeshift (off by default, owner opt-in) sends a watched
job's, write request's or cron's id, status and times (and a removed member's
hashed id to forget), never page text, titles or slugs; see
[what leaves the machine](wakeshift.md#what-leaves-the-machine).

Enable paid capabilities and automatic capture only with consent, using the
provider's actual data-handling policy. See [installation capabilities](../../INSTALL_FOR_AGENTS.md#step-2-api-keys)
and [spend controls](../operations/spend-controls.md). A spending cap is not a
promise that no text leaves the machine.

## Sharing and backup limits

Remote access depends on authenticated source/operation grants and visibility
filters. Sources organize memory; they do not isolate agents that share local
files or database credentials. Stdio is local access, not an HTTP client grant.
Read [brains and sources](../architecture/brains-and-sources.md#what-confines-remote-callers-and-what-does-not)
before choosing a sharing topology. Tests cover specific boundaries, not a
universal security guarantee.

A brain that serves several people (two or more enabled members, or config
`access.serves = several`) refuses remote reads from a connection bound to no
member (`requester_scope_required`, after a 14-day grace for connections that
already existed), so a shared bot cannot read everyone's unmarked notes for
whoever is asking. That covers reads only: writes keep their own rules, and a
page that names no readers is still read by every member.
[The refusal and its fix](write-refusals.md#requester_scope_required).

<a id="fence-markers-in-code"></a>
**Fence markers quoted in code.** Since 0.60.97.0 the readers (the fence
parser, projections, repair) ignore a takes or facts fence marker that sits in
inline code or inside a fenced code block, and since 0.60.162.0 a marker
written into a cell is encoded, never live, so documenting the marker no longer
creates a phantom fence (#5395). The remote privacy boundary deliberately does
not follow: `sanitizeRemoteBody` treats a begin marker, quoted or not, as the
start of a protected region. A quoted facts example with both markers shows
only its world-visible rows, a quoted takes example is hidden, and a begin
marker with no end marker hides everything after it from remote readers.

A remote write that sends a whole page (`put_page`, `put_pages`, `capture`,
`commit_page_upload`, `revert_version`) does not delete that text unseen. Text
that equals what one of the writer's reads shows changes nothing. Otherwise the
new text has to hold each line a read can leave out: hidden rows of a quoted
facts example, a facts table too large for one read window, and everything after
a marker with no partner. If one is missing, the write is refused with
`invalid_params`, in the same words whatever the page holds. A live takes fence
and the hidden rows of a live facts fence are put back as before. The brain
owner's own remote writes follow the same rule. `edit_page` changes the text a
read shows and keeps the rest, `append_page` adds to the page, and writes that
send no page text (tags, links, timeline entries, facts, restore) keep it all. A
soft-deleted page with such text refuses a new page under its name until it is
restored or purged. Sync applies the file as its author left it, so it can still
drop text the file dropped.

The boundary only ever changes toward hiding more; a remote reader that cannot
see the tail of a page that quotes the marker is seeing that rule, not a bug. To publish such a page remotely, write the marker
in a form the scanner does not match (split it, or describe it) or move the
mention after the real fence. Pinned by `test/fence-marker-code-context.test.ts`
("remote privacy boundary" and "remote page replacement").

<a id="full-backup"></a>
Markdown export is a portable view of pages, **not a full database backup**.
DB-only facts and pages (extract receipts included, and [facts about pages a connector writes](entity-scoped-facts.md#facts-about-connector-pages)), revision history, the belief ledger (what the brain
had recorded, and when; `gbrain beliefs`), withdrawal state, jobs, settings,
and authentication records may not be recoverable from Markdown. On a brain with
several sources or members, an import of an export puts every page in one source
with no members, tokens or facts, so a page from a personal source comes back
readable by everyone in that source. Use the engine's full backup/restore path
and verify a restore into a separate location:

- **PGLite:** `gbrain backup create --output <absolute path>`, restored with
  `gbrain backup restore` ([isolated local backup guide](in-agent-setup.md#6-back-up-the-complete-local-database)).
  The archive also holds each source's folder as it is on disk and a local attachment store;
  `--skip-source <id>` and `--no-source-files` leave them out.
- **Postgres:** a dump of the brain's database, `pg_dump --format=custom --file <dump> --dbname <database>`,
  restored into a new, empty database with `pg_restore --no-owner --dbname <new database> <dump>`;
  `gbrain init --url <new database>` under a separate `GBRAIN_HOME` then opens it with its
  sources, members, tokens, folder rules and facts. `gbrain backup create` refuses on Postgres,
  also when the address comes from `GBRAIN_DATABASE_URL`, `DATABASE_URL` or `~/.gbrain/.env`.
  The dump holds no files: copy each source's folder, a local attachment store and
  `~/.gbrain/schema-packs` as well.
  The restored brain's sources still name the original's content folders, so keep
  only one of the two brains writing to them. On a new computer, saves wait for the old one until you
  [release it](move-to-postgres.md#lost-computer). For a planned server cutover using a fresh,
  quiesced dump (including updating or removing `GBRAIN_DIRECT_DATABASE_URL`), follow
  [Moving between Postgres servers](move-to-postgres.md#moving-between-postgres-servers);
  for inspecting or rehearsing an older backup copy alongside a live brain, see
  [embedding migrations](../embedding-migrations.md#postgresql-dump-into-a-separate-newly-created-database).

Treat database backups as sensitive. See the [system-of-record contract](../architecture/system-of-record.md).

<a id="deleted-pages"></a>
## Getting a deleted page back

**Say to your agent:** *"I deleted my plan page last week. Can you get it back?"*
The agent tries `gbrain restore notes/plan`, and if the page is already gone it
runs `gbrain pages kept notes/plan` and brings the copy back.

`gbrain delete` hides a page. For 72 hours (`purge.retention_hours`),
`gbrain restore <slug>` undoes that: the page is what it was, with its text, facts,
trust, private mark, tags and links. If another file is at the page's path, often an
older one from Git, the restore changes nothing and says how many lines and saved facts
that file lacks. Move the file out of the folder and run the restore again. After that the nightly cleanup erases the
page, and keeps a copy first:

- `gbrain pages kept` lists the copies, and `gbrain pages kept show <id>` prints one.
- `gbrain pages kept restore <id>` brings the page back with its text, older versions,
  labels, tags, takes, timeline, raw data and attachments. If the name is in use again, nothing is
  overwritten: add `--to <new slug>`. The same goes for the page of a contact, event or mail thread
  that has another page by now. Under its new name the page is yours, and no sync changes it.
- `gbrain pages kept erase <id>` deletes a copy for good.

A folder you import again leaves the page deleted, also after the cleanup: an unchanged file
is skipped, and a changed one is refused by name. Bring the copy back first, or save the
file as the page with `gbrain put <slug> < <file>`; the next import follows it again.

A fact that another note or conversation states too stays when you delete or purge a page: it now
counts as read from that one, with the same readers. To remove a fact wherever it is stated, use
`gbrain forget <id> --purge`.

The facts and links written in its text come back with it. **Links from other pages, facts
that aren't in its text and the older versions of a page over 1 MiB don't come back by themselves yet,** and neither do
takes and timeline entries that others couldn't see. The command counts what stayed behind;
it is in the copy: `gbrain pages kept show <id> --json`. Originals of secrets that gbrain sealed
aren't copied.

A page never comes back more open than it was. If a folder rule or the page it was
made from kept others out, it comes back private, even if that rule is gone by then.
Only the owner can see the copies, on the machine the brain runs on; connected agents
and other people aren't told about them. A database backup contains them, and
`gbrain backup create` says so. A Markdown export doesn't.

A saved chat with a purged page stays out when the chat goes on: `gbrain transcripts ingest`
and `gbrain connectors sync` leave the whole chat out and say so. To have it again, run
`gbrain pages unpurge <slug>` and import the chat again (a connector with `--full`).

A purge you order keeps no copy: `gbrain delete <slug> --purge`,
`gbrain pages purge-deleted`, `gbrain maintain --purge` and a submitted `purge` job.
Older copies under the same name go too. `gbrain forget <id> --purge` cuts the claim
out of every copy in that source. A copy of a page that was made from a purged page
stays, readable only by you.

gbrain sometimes moves a page into another one: when a file is renamed in Git and there
already is a page at the new name, or when it merges a duplicate. The copy of the old page
then belongs to the page that stays, and purging that page removes it too.

Copies take up space until you erase them. An archived source isn't erased by itself
either: `gbrain sources restore <id>` works at any time, and
`gbrain sources purge <id> --confirm-destructive` deletes it for good.

<a id="purge"></a>
## Expire versus purge

A write's [reason](page-history.md#reasons) is stored with the page's history
and, when the page's file reaches Git, in the commit message. A purge removes
the database copies it covers, but a commit already pushed keeps its message
text, just as it keeps the file's earlier contents. Purge records those commits
so no later sync stores the reason again ([purge and
reasons](page-history.md#purge-and-reasons)).

`forget` **expires**: the fact stops being recalled, and its row is struck in
the page's Markdown. No extraction saves the claim again in that source,
whatever visibility it would give it, and `remember` refuses it at the
visibility it was forgotten at. The text stays in the row, the file, page
history and backups.

The struck rows are written first: every page file that carries the claim is
published in one write (one Git commit on a source that commits through
gbrain), and the withdrawal commits with it. A forget waits for the source's
writer like any other write, so while that writer is unavailable the forget is
accepted and pending, and the fact is still recalled. The withdrawal itself is
a database row, and it gets a small file of its own in the source's repository
(`.gbrain/withdrawals/`) with a fingerprint of the claim, never its text. A brain
rebuilt from Git reads those files and still refuses the claim. Some withdrawals
have no such file, for example those on private pages that aren't in Git:
[which ones, and why](../architecture/system-of-record.md#withdrawals-in-git).
Only the database backup has them. A page write or sync of a struck row imports
an expired fact and withdraws nothing by itself.

Automatic extraction (sync import, `put_page`, `extract_facts`, conversation
pages, the sweep) skips a candidate whose exact claim was forgotten or purged in
that source, at either visibility, or that you replaced (`remember` with
`replaces`) since the same page said it,
and still saves the other facts it found about the same entity; the entity and
completion write receipts and the extraction result count the skips as
`withdrawn_skipped`, and a group of only such claims completes with nothing
inserted. A replaced claim is saved again when another page says it, when the
page now gives it a later date, or once its correction was forgotten or ran out.
A conversation page whose new extraction finds only such claims keeps
the facts it already had. Explicitly remembering the forgotten claim still refuses with
`fact_withdrawn`, and a purged one with `purged_content`; so does a purge that
lands after an extraction's facts were prepared. A claim forgotten after an extraction's facts were prepared
refuses that entity's write with `revision_conflict` and a detail naming the
withdrawal; nothing is published. An extraction keyed by its input alone (sync
import or the sweep, which have no request id) recovers on its next run from
such a refusal, and from a batch an older release refused for a forgotten
claim, by re-admitting the retained facts without another model call (at most
three follow-ups per batch, each visible as its own write receipt; the refused
receipts stay as they were). An extraction admitted under a request id replays
its receipt; give it a new `request_id` to extract again.

`gbrain forget <id> --purge` **purges**: an owner-only command on the brain
host that removes the claim from the live stores gbrain controls and returns a
receipt. It is a separate operation (`purge_fact`), never a mode of the
`forget` verb, and no MCP connection can call it; agents get
`trusted_local_only` with the command to give the user.

**Say to your agent:** *"I saved a secret by mistake. Show me what purging fact
42 would remove, then purge it once I confirm."* The agent runs
`gbrain forget 42 --purge --dry-run` and hands the purge itself to you.

What one purge does, in one transaction:

- deletes every fact row with the same normalized claim in the fact's source,
  visibility and entity (`--all-subjects`: every entity), and verbatim take
  copies (consolidated takes, takes with the same claim);
- drops the row (not a strike) from the page's facts or takes fence, from the
  stored page body and from every saved page version, and leaves every other
  line there as it is (a note that quotes the claim stays, and the receipt lists
  the page), then rebuilds that page's chunks; the canonical file is rewritten by the owner and committed as
  `gbrain: purge fact <hash8>` (no claim text in the commit). A purge of a
  fact held on a holding page (`memory/unattributed`, or a folder's
  `<folder>/memory/unattributed`) for an entity with no page also drops every
  copy of the same claim text on that page, whether it is held for another
  entity or has no entity;
- redacts stored write intents that carry the claim (a write that is running
  or recovering blocks the purge with `purge_blocked_pending_recovery` until it
  finishes; retry with the same request id; a write still queued, or deferred
  behind a `gbrain sources refresh`, whose staged body holds the claim is
  cancelled with `purged_content` instead), deletes legacy query-cache rows and drops the fact's
  rewording-review rows (close active matches are returned first as
  `similar_active`);
- hides rows a model derived from the fact (through the derivation edges
  derivers record) and marks them `needs_rederive`; the receipt reports them as
  `retained_inactive`, not as removed text;
- records a text-free tombstone: the claim's fingerprint, its source,
  visibility, entity, request id and reason. Remembering or extracting the same
  normalized claim later is refused or skipped at either visibility
  (`purged_content`), and a stale file, re-sync or revert drops the purged row
  on import. A row with the other visibility is a separate fact that the purge
  did not remove, so an import keeps it. The tombstone applies to the whole brain:
  it refuses a member's save on its own member page too, even when that member
  could never read the purged fact, so a member who saves matching text learns
  that a purge exists.

**The dry run lists everything the purge would delete.** "The same claim"
ignores capitals and punctuation, so purging `Clock drift was -5ms` also
deletes `Clock drift was 5ms`. Under "Would delete", a fact with the same text
says so and one that differs is printed in full, with its date and page row; the
pages it would edit follow. Matching rows in those pages' saved versions go too
and are only counted, and so are uploads in progress that hold the text. A timeline
row linked to the fact is listed with its page, date and text.

On a terminal the CLI prints that dry run and asks you to type the fact's
8-character token. Without a terminal it needs `--yes` and `--request-id` with
the `--expected-revision` that the dry run printed; the dry run prints the whole
command, with `--brain` and `--source`. Without that revision, if anything it
would delete changed since, or if it is another brain, the purge deletes
nothing, prints the new preview with the full command and exits 3: show it to
the user and ask again.
Repeating the command with the same request id returns what `--status` returns for
it, with the same exit code, and deletes nothing more; other input with that id is
refused.
`--match "<text>"` lists candidate ids and never purges. A purge works through its
queued file and Git work for up to 10 seconds before it answers, with or without
a running gbrain server; `--status` only looks. GBrain commits page files only
where Git durability is on. Elsewhere the answer names each file (`last_commit`)
whose last commit still holds the fact, until you commit the changed file.

<a id="purge-text-elsewhere"></a>
**A purge gives two answers.** `fact_deleted` says whether the fact is gone.
`text_elsewhere` says whether its text is gone from every other place, and this
version always answers `incomplete`: it cannot prove that no copy is left. That
is not a failed purge. `--status --request-id <id>` reports both, with an exit
code a script can act on:

| Exit | `completion` | What it means | What to do |
|---|---|---|---|
| 10 | `committed` | the fact is deleted from the database; queued work, such as rewriting its page file, is not done. The message names the page files (`waiting`) that still hold it | run the `--status ... --continue` command the message prints, or look again later when it says a gbrain process does the work |
| 75 | `incomplete`, `incomplete_reason: "temporary"` | an effect failed, a sweep is not done, or a `--match` search was cut short | run the same `--status` command again (with `--continue` for a stalled sweep) |
| 19 | `incomplete`, `incomplete_reason: "search_cut_short"` | the fact is deleted; the search for other copies stopped early, and only a search with the purged text can finish it | do not retry; run the `--status ... --match` command the message prints |
| 19 | `incomplete`, `incomplete_reason: "page_file_present"` | the fact is deleted; a page file that differs from its page still has the text, or this machine can't check it. GBrain left it alone (`held_files`) | take the text out of the file by hand, or preview `gbrain repair file-drift --source <id>`; then run the `--status` command again on the machine that holds the files |
| 19 | `incomplete`, `incomplete_reason: "text_removal_not_supported"` | the fact is deleted; this version cannot remove or rule out every copy of its text | do not retry; look at the places it names |

The message names the places where GBrain found the fact's words, or a mention
of its id (`fact_id=<id>`), and the places it could not check. This helps you
look; it proves nothing. GBrain reads its own tables and the source's Markdown
files. It does not search other sources, Git history, backups, attachments and other files that
are not Markdown, files outside the page folder, logs, or copies on other
machines, and it recognizes other wordings only where they name the id. It never
repeats the purged text, and withholds a file or page name that states it. One
exception: `--status` without `--match` shows the name of a page or file created
after the purge, whatever it says.

- A confirmed purge deletes only what its preview showed. If a linked timeline row
  was added, moved or changed since, it deletes nothing and prints a new preview.
- A request id names one purge. Repeating it returns that purge's result, finishes
  only its own cleanup, and is refused with other input, also in a restored brain.
- A `--reason` that states the fact is refused, because the reason is kept.
- Purge deletes timeline rows linked to the fact. No later write, running
  extraction or restore files them again, also after the page is renamed. The
  entry stays in page text, saved versions and write records: edit it out of
  each named page.
- The same statement saved about someone else is a separate fact and stays. The
  message gives its fact id and whom it is about, or "a private record" when that
  fact is private. `gbrain forget <id> --purge --dry-run` shows the owner whose it
  is. Nothing about it is stored with the purge, and remote callers cannot ask.
- GBrain does not keep the purged wording. To search for it again, add
  `--match "<the fact's text>"` to `--status`.

**The receipt lists residuals first.** Purge removes content from live stores;
it is not physical erasure. Out of its reach, and named in every receipt: the
brain repository's git history (the commits that carry the row are listed,
never rewritten) and every other clone or remote, backups taken before the
purge (a restore brings back the content and an older purge ledger; with the
belief ledger on, `gbrain doctor --only belief_ledger_coverage` asks you to
replay those purges when the restore could not), provider
copies (embedding and decision providers), Markdown exports and compiled
context files, and deleted rows in database pages and the write-ahead log until
vacuum. On PGLite, `--vacuum` compacts the touched tables; on Postgres the
receipt names the `VACUUM` the operator runs, and WAL archives, replicas and
point-in-time recovery stay outside gbrain. Claim text in page prose (outside a
facts fence) is reported as `source_prose`: edit or purge that page. Each store
in the receipt is `deleted`, `retained_inactive`, `unverified` (a probe hit its
time or row bound) or `out_of_reach`; "verified" covers only the swept stores.
The vector probe lists close same-model facts as possible rewordings; it is not
a residual count.

The tombstone fingerprint of a short claim is guessable: anyone who already
knows the claim can confirm it was purged. It never reveals what an unknown
claim said.

`gbrain delete <slug> --purge` purges a whole page the same way. `--dry-run` names
the page and prints the command with its `--expected-revision`; without that, or
when the page changed since, the purge is refused, also with `--force`. It removes
facts filed on
it (tombstoned), its takes, take proposals, open loops, core notices, stored
write intents, its file records with the files that were attached to it
([which files stay](#purge-stored-files)), and the page row with its
chunks, versions, timeline, links and raw data. It also strips derived fact rows
from target entity pages' `## Facts` fences, writes scoped `fact_purges`
tombstones for derived claims with no surviving live input or independent
duplicate claim (leaving unrelated facts, multi-input derivations with live
inputs, and non-purged duplicates intact), and prevents `extract_facts`
reconciliation from resurrecting purged or purge-hidden `needs_rederive` rows;
retention purges and restore-time page-purge replays scrub derived facts the
same way. It records the page's content hash and the hash of every saved
version, so the same content or an older version of it is refused under any slug
until `gbrain pages unpurge <slug>` (which also clears the purge request's
`needs_rederive` marks on facts, and takes the purge back in the purge record,
so a restore from an older backup no longer deletes the page); `gbrain pages purges list` shows the
tombstones, and `gbrain forget --purge --status --request-id <id>` also accepts
a page-purge request id. An edited file imports normally. The page of an email
thread, event, contact, meeting or GitHub item stays gone also when the item
changes or is renamed at its source; `gbrain pages unpurge <slug>` lets it back
in. A page of your own that names the same contact stays as it is. Its response carries
the same store-by-store `receipt` as a fact purge, naming other pages whose
prose still states one of the purged page's facts. A write refused because it
carries purged content, or accepted as a no-op after its purged rows were
dropped, keeps no copy of that content in its stored write request.

Saving a purged page again, with an edit, leaves its purged facts and takes out.
The receipt's `purged_rows_left_out` gives their row numbers, never their text.
To keep them, run `gbrain pages unpurge <slug> --source <id>` before the save, or
run it and save the same content again; everything purged with the page can then
be saved again. A fact purged on its own stays out. Only the local command line and
the owner's own credential hear about that command. Any other remote caller gets
the row numbers and the same words, whether the page or only the fact was purged.

**When a page purge is done.** The answer first says what happened
(`page_deleted: true`, `status: "purged"`), then what is left. Like a fact
purge, it never says that the text is gone everywhere: `text_elsewhere` is
always `incomplete`, and the exit code is 10, 19 or 75, never 0. A backup can also
hold the folder of a source: if the file of a purged page comes back with it, the
restore names that file. Delete it before you connect the folder.

| Exit | `incomplete_reason` | What to do |
|---|---|---|
| 10 | (none, `completion: "committed"`) | run the printed `--status ... --continue` command; it does the queued work and tries a failed step again, with or without a server. A running server finishes the queued work by itself, usually within a minute; the same command without `--continue` checks |
| 75 | `temporary` | the same |
| 19 | `text_removal_not_supported` | nothing: the page, its file and the last commit are clean, and GBrain cannot rule out other copies |
| 19 | `last_commit_not_updated` | the text is still in the last commit (`last_commit`) or staged for the next one (`staged`). Run the printed Git command: it takes out only the purged files and leaves your other changes alone. GBrain commits page files itself only where Git durability is on |
| 19 | `page_file_present` | a file is still at the page's path; delete it if it is the purged page's. Or a file of another page that was edited by hand still has a fact made from the purged one (`held_files`); take it out by hand |
| 19 | `page_folder_not_checked` | Git is missing or could not read the folder (`not_checked` says why), so look there yourself |
| 19 | `attached_file_present` | a file attached to the page is still in the file storage; delete it there with the printed `gbrain files remove` command if no other page uses it. The next purge on this brain tries again too, and then it is no longer listed |
| 19 | `stored_file_kept` | GBrain kept a stored file that may be the only copy (`kept_files`); see [which files stay](#purge-stored-files) |

`--status --continue` never deletes a page or an attached file, and with
`--dry-run` it changes nothing and only says whether there is work to do. A page
purge that kept the
page (`purge_held`) exits 19 too.

<a id="purge-stored-files"></a>
**Which files a page purge deletes.** It deletes the stored files that were
attached to the page with `gbrain files upload` or the `file_upload` tool. It
keeps a file that belongs to your notes folder: one stored with `gbrain files
sync`, `upload-raw`, `mirror` or `redirect` may be the only copy. It also
keeps a file when GBrain can't tell, which is so for every file stored before
this rule existed. The answer names each file it kept in the storage
(`purge.blobs_kept`) with the command that deletes it for good:
`gbrain files remove <storage-path>`. That command refuses a file that a page or
a kept copy of a deleted page still has, and asks first. Files that lie in the
notes folder itself are named under `purge.folder_files`; delete them there.
`gbrain pages kept erase`, `gbrain pages purge-deleted`, `gbrain maintain --purge`
and a submitted `purge` job follow the same rule, and so do `gbrain sources remove`
and `gbrain sources purge`. A purge of many pages and the removal of a source name
the files they kept, or could not delete, in the terminal (standard error), and the
next purge tries the undeleted ones again. `gbrain sources remove <id> --keep-storage`
leaves every stored file and names it.
Before GBrain deletes a file, it checks that no page and no kept copy names it, and
that the storage still holds exactly the bytes that were attached. So a file that
was uploaded again meanwhile, or that lies in another storage than the one it was
attached to, stays. Two brains that share one bucket can't see each
other's pages: give each its own bucket.
`gbrain doctor` names files moved to the storage that are no longer there
(`stored_file_pointers`).

The automatic purge of expired deleted pages does the same for the write journal on a brain without a write owner, in the transaction that deletes the page: the page's timeline entry text, edit diffs and stored write intents are removed from its journal entries, including entries written while the brain had a write owner. A write still pending keeps its intent and then fails on the missing page. Other pages' journal entries that quote the purged text are not swept. An explicit `gbrain delete --purge` now also removes the diff kept in the page's compacted edit receipts.

An owner purge held to keep a derived page private (`derived_origin_parked`)
stays owed until its page is removed or restored: whichever purge later removes
the page, the automatic one included, writes the purge tombstones.

<a id="purge-mirror"></a>
A restore replays every purge newer than the backup from the purge mirror,
`purge-events.jsonl` in gbrain's config directory (`$GBRAIN_HOME/.gbrain`,
else `~/.gbrain`), and a replayed page purge sweeps the same stores as the
live purge. A host that runs each gbrain writer in a home directory it removes
after the run loses that mirror, so run every writer with `GBRAIN_HOME` set to
one durable directory. `gbrain doctor --only purge_mirror` warns when a purge
from the last 30 days has no line in the mirror this process uses.
A replayed fact purge also deletes the fact's linked timeline entries. A replay
deletes only what is proven to be the purged fact: the recorded id, the text and
the time it was made all match. A page needs its recorded lifetime, or its id,
content and the time it was made. So a brain that was used since its backup keeps
what it saved on its own, also when that has the number and text of a purged page
or fact. The purged page itself stays there and is named when its text was changed
since the backup. If its text is unchanged, it goes with everything on it, newer
timeline entries and takes included. Whoever has the old name now, or says the same, keeps theirs. The dry run
of `gbrain beliefs replay-purges` names each page it would delete. An earlier
version did not record when a page was made; for its purges, a replay by hand from
the record file names a page it cannot match by lifetime and leaves it. Your copies of
deleted pages ([above](#deleted-pages)) follow the same rule: the ones the purge dropped go, and a copy of
the purged page with something new written in it stays and is named. The restore names what the text is still in, as a live purge does.
`gbrain backup restore` and `gbrain beliefs replay-purges --apply` exit 0 when
every known purge was applied again. They exit 19 when a person has to look:

- **The backup did not hold the fact.** GBrain cannot say that it is gone. The
  same statement about that entity is refused from then on.
- **The backup holds the same statement, and GBrain cannot tell whether it is the
  purged one.** It deletes nothing and hides that fact until you open its source again. A purge
  recorded by an earlier version stored no ids, so its fact always ends here.
- **The purge may never have finished** (the record holds its start and not its
  end). Nothing is deleted for it. Its fact is hidden, and the source of its fact
  or page is closed until you decide.
- **The purge record is incomplete**: a line is damaged or cut short, or it does
  not hold the purges it was given, or the file that counts them is missing. GBrain
  applies every whole line and names what is wrong. Every source is closed until you open it. Restore again with a whole
  copy of the file, or purge the text again.

<a id="hidden-after-restore"></a>
**After a restore, a source with a hidden fact, or with a page whose purge may not
have finished, is closed** until you open it again. A hidden fact does not show in recall or search. Only you, at the command line on the
brain's own machine, can read the source. Every other connection, agents
connected through MCP and your own remote logins included, can read and change
nothing in it. They are told only that the source is closed after a restore and
that its owner has to open it. Other sources stay open, and nothing derived from
the closed one shows through them.

Your own work goes on as before: you can read and change the source at the command
line, and your jobs, such as embedding, extraction and the nightly cycle, still use
the models you set up. What they make from a closed source is
closed to others too, also when they save it in an open one, as `gbrain think --save`
can. A fact, take or timeline entry made from it closes the whole page it is written
on. All of it reads again once you open the source, unless GBrain saved it as private,
as it does with an answer made from another source.
`gbrain export` leaves the source and what was made from it out and says so.

Run `gbrain beliefs open` at a terminal, for one source (`gbrain beliefs open <id>`)
or for all of them. It shows everything GBrain could not decide, with its words or
the page's title, and the command that deletes each. Then it asks once:

- Delete first what should go, and run the command again.
- Type `open` if the rest may stay. A page and what it says become readable again, but
  a hidden fact or take stays out of search and recall. To use the statement again, save it in other words.
- Anything else leaves the source closed.

Nothing else opens a source. Deleting what is listed doesn't, and neither does a
restart, a sync, an upgrade or another replay. If a restore adds something while you
are asked, nothing opens and you see the new list the next time. Without a
terminal, or in an agent's own terminal, the command refuses.
`gbrain beliefs hidden` shows the same list by number and page, without the words, so
an agent can tell you what is waiting. `gbrain doctor` shows a closed source and the
command. If GBrain can't read whether a source is closed, it treats it as closed.
A restore that leaves nothing undecided closes nothing, and neither does an ordinary
upgrade, sync or purge.

**Update GBrain on every machine that uses the brain before you restore a backup.**
The database itself keeps a source closed, also when an older version of GBrain
works on the same Postgres database. Its sync finishes and changes nothing about it.
That version has no `gbrain beliefs open`: its `gbrain doctor` and `gbrain access
rule list` blame the folder-rule file of the closed source, and other
connections are told to wait for it. That file is fine, so don't change it. It also doesn't hide what was made from the closed source and saved
in an open one. Run this version, or a newer one, to see
why and to open the source. PostgreSQL also writes a warning with the command to
its log. Removing a closed source with `gbrain sources remove` works as before.

On Postgres, a database role that may not read `access_pending_coverage` learns
that a source is closed, but not why. `gbrain beliefs hidden` and `gbrain doctor`
then name the missing permission; see [Folder access
tables](../reference/engines-internals.md#folder-access-tables).

If a line of the purge record is damaged or lost, or the file that counts its
purges is missing, GBrain cannot tell which source such a text was in, so every source of
the backup closes. Look for what you purged after the backup and delete it, then
open them. If you purged nothing, open them right away. GBrain doesn't ask again
unless you restore again with such a record.

**How far a record can speak.** `purge-events.last.json`, next to the record,
counts its purges and says when the last one was written. With both whole, a
restore says "complete as of" that time: a purge made later cannot be known from
the backup. If the original PGLite brain is still at its place, the restore
compares its database too, and applies purges the record lost. A record without
that file exits 19, because later purges could be missing. If you know that none
was made, run the restore at a terminal and confirm it when asked; an agent or
script cannot. The confirmation is stored in the restored brain, so the restore
doesn't close its sources for this. If an earlier run already closed them, open
them with `gbrain beliefs open`. `gbrain doctor` warns when a brain's own record lacks that file; `gbrain
post-upgrade`, a backup or the next purge writes it. When there is no
record and no sign of a purge, the restore exits 0 and warns, with the backup's
date, that whatever was purged since may be back.

<a id="purge-replay-first"></a>
**No purge before the replay.** After a restore, a new page or fact can have the
name or number of one that was purged later. A purge command from before the
restore would then delete the wrong one for good. So GBrain refuses every purge
with `purge_replay_required` while the record beside the brain holds a purge the
database does not know, or when a PostgreSQL database is not the one its last purge
ran in. The refusal prints the replay command. A move to another server or a
failover looks the same and needs that command once. A request id that a restore
already applied is refused for every other purge.

An older PostgreSQL backup, from before this check, restored on a machine without
the purge record looks like a brain that never purged anything. An old purge
command still deletes nothing newer there: each one carries the revision of what
its preview showed, and another page or fact that has the name or number now has
another revision. What was purged after that backup is back, though. Copy
`purge-events.jsonl` and `purge-events.last.json` to that machine and run the replay.

Restoring an archive into the Rust engine
does not search for leftover text.

## Verify in the actual harness

Use a generic, unique test fact: remember it, recall it, correct it, recall the
correction, withdraw it, and confirm active recall no longer returns it. Then
open a new conversation in the intended harness and repeat recall with another
saved test fact. A local CLI test proves local storage, not skill activation or
cross-conversation recall in Grok Bot, Muse, Codex, or Claude Code.
