# Reference Libraries (External Read-Only Corpora)

GBrain Reference Libraries let you attach large read-only external archives—such as historical
newspaper scans, encyclopedia snapshots, or oral history collections stored in Backblaze B2,
S3-compatible object storage, or a local directory—and query them alongside your personal brain
without bloating personal pages, leaking archive text into personal memory, or depending on
any external server or SSH tunnel.

## Architecture

- **Portable Brain-Host execution:** every Brain Host maintains a private local directory under
  `~/.gbrain/libraries/<library_id>/` (`0700`) containing `catalog.sqlite` (active snapshot pointer,
  manifest metadata, persistent `pin_records`, and bounded LRU excerpt cache metadata) plus
  isolated per-snapshot external-content SQLite FTS5 databases (`snapshots/<snapshot_id>.sqlite`).
- **Strictly read-only storage boundary:** `ReadOnlyLibraryStorage` exposes only `listWithMeta`,
  `headMeta`, strict HTTP 206 `downloadRange`, `downloadStream`, and `downloadBounded`. Write
  and delete operations do not exist on this interface, and `gbrain library attach` refuses any
  bucket/prefix that overlaps GBrain's configured backup destination.
- **Portable content-addressed citations (`cit:v1`):** every citation ID embeds the library slug,
  16-hex prefix of the object's content SHA-256 (never an S3 multipart ETag), adapter ID,
  percent-escaped canonical document key, and exact byte/frame locator. Rebuilding the same archive
  on another machine or switching from local staging to S3/B2 produces byte-identical citation IDs.
- **Zero-LLM, zero-embedding default:** indexing uses SQLite FTS5 with BM25 ranking and a
  deterministic relevance gate—zero embedding API calls and zero LLM calls by default.

**Say to your agent:** *"Inspect this read-only archive bucket and attach it as a GBrain reference library without touching my personal memory."* (uses the bundled [archive-to-library](../../skills/archive-to-library/SKILL.md) skill)

## Quick Start

```bash
# 1. Read-only DBA-free preview (contents, samples, coverage gaps, disk/egress estimates)
gbrain library inspect b2://my-archive-bucket/newspapers \
  --endpoint https://s3.us-west-004.backblazeb2.com \
  --region us-west-004 \
  --credential-ref ARCHIVE_RO --json

# 2. Attach library metadata on the Brain Host
gbrain library attach b2://my-archive-bucket/newspapers \
  --endpoint https://s3.us-west-004.backblazeb2.com \
  --region us-west-004 \
  --slug sf-newspapers-1906 \
  --title "San Francisco 1906 Newspapers" \
  --adapter newspaper-ocr-v1 \
  --credential-ref ARCHIVE_RO

# 3. Build the crash-safe local FTS5 snapshot index and verify status
gbrain library index sf-newspapers-1906 --json
gbrain library status sf-newspapers-1906 --json

# 4. Query normally — attached libraries participate automatically when relevant
gbrain query "earthquake relief committees April 1906" --since 1906-04-19 --until 1906-04-20

# 5. Reopen and cryptographically verify an exact citation from storage or cache
gbrain library cite "cit:v1:sf-newspapers-1906:..."
```

### Archives without a manifest

- A file the adapter can't read, such as a README, is passed over and named in the output
  (`files_without_records` in `--json`). A damaged record in an archive file still stops the index.
- Exact copies of a file are indexed once.
- A run stops at 5,000 requests or 512 MiB of downloads. Run the same command again and it goes on where it
  stopped, or raise the limits with `--max-requests` and `--max-egress-bytes`.
- When files were added, changed or removed, the next run reads the whole archive again.

## MCP & Harness Integration

- `library_list` and `library_cite` are available on `starter` and `full` MCP surfaces; `query`, `search`, and `recall` return `library_evidence` on `core`, `starter`, and `full`.
- `query`, `search`, and `recall` accept optional `libraries`, `include_libraries` (default `true`),
  and stateless follow-up `library_pins`.
- `-word` and `-"a phrase"` in the query leave out archive records that contain them.
- For `query` and `search`, library evidence is returned both in `_meta.retrieval.library_evidence`
  (preserved by lean meta) and as a model-visible text block in `content[]` so harnesses that strip
  `_meta` still see grouped excerpts, OCR caveats, 4-state coverage notices, and follow-up pins.
  For `recall`, `library_evidence` is returned directly as a top-level field in the JSON response
  body (bounded by `recall`'s inline budget).
- Every excerpt is wrapped in an untrusted quotation fence (`gbrain-library-quote`).

## When a library speaks up on its own

`query`, `search` and `recall` look in every library you may read, also when nobody names one. In a big
archive the words of an everyday question meet on some page by chance: "Who is coming to dinner on Friday?"
finds one in any newspaper. So from 200 passages on, a page is quoted unasked only when its words meet far
less often than that by chance, as with "Caruso Carmen opera". When only chance matches are left, the answer
quotes nothing, and the agent gets one `library_maybe_related` notice per session that names the library.

Name the library (`libraries: ["<slug>"]`, or `--libraries '["<slug>"]'` on the CLI) when a question is about
it: that always shows the best passages. A phrase in quotation marks does too.

## Coverage & Freshness Semantics

Library search distinguishes four honest data states from runtime failures. A default search reports a
state only alongside matching passages; name the library (`libraries`, `library_pins` or
`include_libraries: true`, or `--libraries <slug>` on the CLI) to get states when nothing matched:

1. `missing_issue` — the search covers a declared `known_missing_issues` gap. With `since`/`until` that is
   a gap in the window; with no dates and no matches it is any gap in the library.
2. `incomplete_ocr` — the search covers pages with `partial` or `missing_text_layer` OCR, on the same terms.
3. `unknown_inventory` — the corpus has `inventory_complete: false`, the dates fall outside its declared
   bounds, or nothing matched and the search covers uncertain items or a date filter cannot place pages
   with no usable date. A search without a match also reports it when it can't tell: the question or the
   library has text the index can't split into words (Chinese, Japanese, Korean, Thai and similar scripts),
   the question has no word to look up, or pages matched and the relevance check left them all out, for
   example because the question was typed without accents.
4. `searched_no_match` — inventory and OCR are verified complete for everything the search covered, with
   zero matching passages. It is the only state that supports "the archive has nothing on this".

With a named library, a search that fails at runtime reports a degraded notice
(`library_deadline_exceeded` or `library_index_unavailable`) instead of a false "no coverage" claim.
A default search also reports `library_deadline_exceeded`, but stays silent when a library has no usable
index on this host, so missing library evidence there is not proof of no match: retry with
`--libraries <slug>`, or run `gbrain doctor --only libraries --json`. The search deadline
(`libraries.search_timeout_ms`, default 150) starts once the search process is ready. Reopening a citation with `library_cite` returns a structured
error such as `library_range_not_supported`.

## Security, Revocation & Personal Memory Isolation

- **Live cross-process revocation:** `gbrain library grant <slug> member:<id>` (also `group:<id>`
  or `client:<id>`), `gbrain library revoke <slug> <principal>`, and
  `gbrain library disconnect <slug> --yes` update Postgres/PGLite epochs immediately. Every search and
  `library_cite` re-checks authorization live before returning data: `library_cite` fails closed
  with `library_citation_not_found` for unknown, revoked, or disconnected libraries, while
  `query`, `search`, and `recall` collapse unauthorized/unknown/disconnected libraries into
  indistinguishable empty or omitted `library_evidence` so personal results remain unaffected.
- **Saving an excerpt takes an explicit yes:** `remember` refuses fenced or cited library excerpts
  unless the caller passes `promote_from_library: true` with `provenance`. Every other write (pages,
  captures, edits, takes, timeline entries, links, skills) is refused with `library_promotion_forbidden`
  when its text quotes an excerpt from a library that is or was attached here. Notes in the assistant's
  own words with the `cit:v1` id are saved, and the lines that carry the id are left out when gbrain
  takes facts from a page.
- **An excerpt you kept is your own fact:** its page can be edited like any other, conversations that find it
  are saved whole, and it stays when the library is disconnected or your access to it ends.
- **No questions kept for replay:** once a library was attached to a brain, `eval.capture` saves no
  more questions there, because a follow-up question can repeat what an excerpt said.
- **Granting a token or an OAuth client:** `client:<id>` takes the id `gbrain auth list` shows for a
  bearer token, not its name (two tokens can share a name), and the client id for an OAuth client.
- **An owner's connection that sees only part of the brain** (some sources, some slugs, or a tool list
  without `library_list` and `library_cite`) opens only the libraries granted to it. Grant
  `member:<owner>` for every such connection, or `client:<id>` for one. An owner's connection to the
  whole brain needs no grant for `private` and `shared` libraries.
- **Access lost while a request runs:** just before archive text or a storage error goes out, the
  credential, the member and its groups, the people it speaks for, the owner setting and the access
  rules are read again. If the caller no longer has access, nothing from the library is returned.
- **Your saved conversations stay yours:** once a gbrain tool returns a library excerpt in a session,
  what gbrain saves from that session (conversation archive, session-end and compaction capture, dream
  input, session names, Memorable receipts) keeps your messages and everything before the excerpt, and
  replaces the assistant's later replies with a short note, because they can paraphrase the archive. A
  title the harness wrote for such a session is left out too. This covers Claude Code, Codex, OpenClaw,
  Grok, Gemini CLI and Hermes, and Claude.ai and ChatGPT exports. A shell command that filters gbrain's
  output (`gbrain query … | jq …`) hides the excerpt marks, so it counts when it names a library or
  prints its `library_evidence`; one that does neither isn't noticed. Reading a file that merely
  contains the excerpt format changes nothing, and nothing already saved is deleted. When an account
  export doesn't show clearly what a gbrain read returned, gbrain can't check that conversation: on a
  brain that has had a library attached, or when the conversation itself shows library text,
  `gbrain transcripts ingest` doesn't save it and says so.
- **Losing access in OpenClaw:** before each model call the gbrain context engine checks which
  libraries used in the conversation are still readable. For one that was revoked or disconnected it
  removes the excerpts and results that repeat a passage from them, coverage notices, library lists and
  citation ids, the replies written while it was readable plus the first one after, and compaction
  summaries. Listing a library or getting a coverage notice from it counts as using it. Your messages,
  other libraries and later replies stay, and granting access again brings the text back.
  From the first excerpt on, no tool result of the conversation is moved to a context-fold file.
  Notes the assistant wrote in its own words to a file or to another tool stay there. If the check can't
  be answered (the brain is remote, or no `gbrain serve` is running and the brain is on PGLite or has
  members), the library text is left out of that call. If the session's own record can't be read, every
  reply and summary is left out until it can. Conversations that never used a library are not checked.
  A session that read the library over a token, or for another person, also loses the text once anything that
  let people read then is gone: a grant, a token or client, a person, a group membership or an access setting.
  gbrain doesn't know which of them the session used, so any such loss in this brain counts, even if this host can
  still read the library. Start a new conversation to use the library again after that. The same
  goes for text that wasn't checked right after it was read, for example because no `gbrain serve` answered.
  Claude Code, Codex and other clients own their open chat window: gbrain can't remove text already in it.

## Writing Third-Party Adapters

Install custom read-only adapters under `~/.gbrain/library-adapters/<adapter-id>/adapter.json`
matching the strict descriptor schema (`protocol_version`, `adapter_id`, `version`,
`description`, `default_evidence_group`, `default_evidence_group_label`, `command`, and
`entrypoint`), inspect installed adapters with `gbrain library adapters list`, and pin the
computed `digest_sha256` in `trusted-adapters.json` via `gbrain library adapters trust <adapter-id>`.
GBrain runs third-party adapters in a scrubbed-environment subprocess over bounded NDJSON
stdin/stdout IPC (owner-trusted OS subprocess boundary, never exposing `GBRAIN_*`, AWS/B2
credentials, or API keys in child `env`).

## Doctor

Run `gbrain doctor --only libraries --json` to verify that every attached reference library has a
readable `catalog.sqlite`, current `disconnect_epoch`, and intact local snapshot database on this
Brain Host. Missing or epoch-drifted local indexes report a consent-gated (`ask_user`)
`gbrain library index <slug>` fix so agents confirm with the operator before pulling remote archives.
