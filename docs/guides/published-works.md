# Published Works Catalog (`published-works`)

The `published-works` source kind builds a deterministic, keyless, zero-AI catalog of your public videos, podcasts, talks, essays, and blog posts. Every indexed work is stored as a canonical `type: media` page with `visibility: world`, `origin: first_party`, stable pinned slugs, and outgoing source-qualified frontmatter links (`hosted_by`, `authored_by`, `features`, `discusses`) to public entities in your brain.

## Quick Start (Keyless Default)

Register a catalog source and sync it with zero API keys or LLM calls:

```bash
gbrain sources add my-works --kind published-works \
  --owner-slug people/alice-example \
  --youtube-channel @acme-channel
gbrain sync --source my-works
gbrain works list --source my-works
gbrain query "resilient cities"
```

- **Federated by default:** `my-works` participates in ordinary `gbrain query`, `gbrain search`, and authorized MCP reads right away (pass `--no-federated` to isolate it).
- **Zero-AI by default:** `extract_atoms` defaults to `false`. No LLM summaries, tagging, or paid STT run automatically.
- **Dual topology:** Works on keyless repo-less PGLite brains (`--record database`) and Git-backed Postgres or PGLite checkouts (`--record git --dir <checkout>`).

### Say to your agent

- "Set up a published-works catalog for my YouTube channel `@acme-channel`, podcast RSS feed, and blog linked to `people/alice-example`, then sync it."
- "Import my archive file `archive.jsonl` into `my-works` and resume from its checkpoint if it stops early."
- "Attach `episode-transcript.vtt` to that interview page in `my-works`, or remove a video so future syncs do not bring it back."

## Managing Feeds (`gbrain works feeds`)

Add additional feeds to an existing catalog source with explicit per-feed `--ownership`, `--role`, and `--subtype`:

```bash
gbrain works feeds add --source my-works \
  --podcast-feed https://podcasts.apple.com/us/podcast/acme-show/id123456789 \
  --ownership solo --role host --subtype podcast

gbrain works feeds add --source my-works \
  --blog-feed https://acme-example.com/blog \
  --ownership solo --role author --subtype blog

gbrain works feeds list --source my-works
gbrain works feeds remove --source my-works <feed-id> --keep-pages
```

- **YouTube channels & playlists:** Accepts `@handle`, `/channel/UC...`, `/c/...`, `/playlist?list=PL...`, or raw `UC...` / `PL...` IDs. Public RSS works keyless; set `--token-env YOUTUBE_API_KEY` (sent via `X-Goog-Api-Key` header only) to backfill full public playlist history beyond RSS.
- **Podcasts:** Accepts direct public RSS/Atom XML URLs or Apple Podcasts URLs (resolved via the keyless Apple iTunes Lookup API). Closed podcast directories without a public RSS link are refused with instructions to supply the publisher feed.
- **Blogs & newsletters:** Accepts direct RSS/Atom XML URLs or publication homepages carrying `<link rel="alternate" type="application/rss+xml|application/atom+xml">`.

## Single-Link Snapshots & Batch Archive Import

Snapshot a single public URL:

```bash
gbrain works add https://acme-example.com/essays/shipping-fast --source my-works --role author --subtype essay
gbrain works refresh media/essay/2026-03-14-shipping-fast-abcd1234 --source my-works
```

### What a later sync or refresh changes on a saved page

- **Text you edited stays.** Once the words of a page differ from what GBrain saved there, no sync, `works add`, `works import` or `works refresh` replaces them. Frontmatter, spacing, facts and takes, links added with `gbrain link`, the timeline and an attached transcript don't count as edits: the page keeps following its feed, and facts, takes, links, timeline and transcript are carried over. (Frontmatter such as the title comes from the feed.) When a newer version arrives for an edited page, the sync names the page once for that version (`keptEdited` in `--json`). To take GBrain's version instead, run `gbrain works refresh <slug> --source my-works --replace-edited`. `gbrain history <slug>` keeps the edited text, and text you bring back with `gbrain revert` stays. On a page an earlier GBrain saved, nothing may show whether somebody edited it: GBrain then takes the newer version, keeps the earlier text in the history and names the page in the output.
- **An article keeps its full text.** A feed entry with no text, or only the first part of it, updates the title and description and leaves the saved `## Content`. Text fetched from the article's own page is also kept over any shorter feed text. If the author really cut the post, run `gbrain works refresh <slug>`.
- **Guests, topics and tags from an import file stay**, joined with the feed's own, until the next import of that row.
- **Captions that arrive late are picked up.** A video saved without captions is asked for them again 1, 6, 24, 72 and 168 hours after the previous request, at most 10 videos per sync, and then left alone. Captions start no AI work.
- **Character sets:** feeds and article pages in ISO-8859-1, Windows-1252 and other declared character sets are read as such. Pages saved with `�` in place of accented letters are corrected by the next sync or refresh that fetches them.

Batch-import historical archives (`urls`, `jsonl`, or `csv`) with resumable SHA-256 checkpoints:

```bash
gbrain works import archive.jsonl --source my-works --role host --limit 50
gbrain works import archive.jsonl --source my-works --resume <checkpoint-id>
```

An import that reaches `--limit`, its run budget, or a provider rate limit stops and keeps what it finished. Its result names the reason in `partial_reason` (`limit_reached`, `budget_exhausted`, `rate_limited`, or `pending_writes` on a managed brain whose page writes have not committed yet) and the `--resume` command to continue with. A resume reads and attributes the rest of the file as the import began: the checkpoint keeps its `--format`, `--role` and `--on-existing`, so the resume command needs none of them, and one that names a different value is refused with `invalid_params`.

Supported formats:
- **`urls`:** One public URL per line (`#` comments and blank lines ignored).
- **`jsonl`:** One JSON object per line (`url`, optional `role`, `subtype`, `title`, `published_at`, `guests`, `topics`, `tags`; also accepts `yt-dlp --flat-playlist --dump-json` fields `webpage_url`/`id` and `upload_date`).
- **`csv`:** UTF-8 header row (`url` or YouTube Takeout `Video ID`; semicolon-separated `guests` and `topics`).

## Durable Local Transcripts

When upstream captions are unavailable or incomplete, attach a local `.txt`, `.vtt`, or `.srt` transcript:

```bash
gbrain works attach-transcript <slug> --source my-works --file ./episode.vtt
```

(`gbrain works transcript` is an alias for `attach-transcript`.) The normalized transcript is stored inside a GBrain-owned fence (`<!-- gbrain:owner-transcript:start -->`) with `transcript_status: owner_attached`. It survives deleting the local file and takes precedence over provider captions across future retitled re-syncs.

## Who Is Speaking

A transcript that names its speakers (WebVTT `<v Name>` voices, or the podcast namespace's JSON format) is stored as one `Name: words` paragraph per turn. In such a file, words without a name are stored under `Unknown speaker`, never under the owner's name. When a feed offers several transcripts, one in a format that can name speakers is used before SubRip or plain text. Most YouTube captions and SubRip files name nobody; their text is stored as one unattributed paragraph.

Transcripts stored before gbrain kept the names are not changed by an ordinary sync. `gbrain works list --source my-works --json` shows which works have a transcript (`transcript_status`); `gbrain sync --source my-works --full` reads the published ones again, and a file you attached must be attached again. The catalog never extracts facts from its pages. If you ran fact or atom extraction on them yourself, run it again after the transcripts are corrected.

## Authorship, Shared Channels & Adoption

- **Solo feeds (`--ownership solo`):** Feed-level author metadata is checked against your `--owner-slug` page's title and aliases. Mismatches hold the feed (`feed_author_mismatch`) instead of miscrediting third-party content as `first_party`.
- **Shared multi-host channels (`--ownership shared`):** Passing or guest mentions in titles/descriptions never auto-stamp `first_party` or `hosted_by`. First-party attribution requires an owner-curated playlist, unambiguous structured role metadata (`<podcast:person role="host">`), or explicit confirmation via `gbrain works confirm-role <slug> --source my-works --role host`. Unstructured `--match-host` matches queue in `gbrain works status --candidates`.
- **Items that share a link:** When a feed gives several items one link (the show's home page in every episode, or one page with an anchor per entry), each item is told apart by its own id and gets its own page. Such a page has no address of its own, so `gbrain works refresh` leaves it to the feed's next sync.
- **Pre-existing manual pages:** Matching URLs in another source default to `--on-existing skip` (surfaced as adoption candidates in `gbrain works status`). Use `--on-existing alias` or `gbrain works adopt <source>:<slug>` to link without overwriting manual notes.

## Privacy, Secret Isolation & Retraction

- **Public-only linking:** Because catalog pages carry `visibility: world`, only non-private, non-folder-restricted entities from public federated sources are emitted as `[[<source>:<slug>]]` frontmatter links. External descriptions and captions are sanitized and never produce automatic body-derived graph links.
- **Secret-bearing feed rejection:** Feed URLs with userinfo, auth query parameters, or private subscriber path tokens are rejected before anything is stored. `fetch_url` is redacted from exported source config and never written into errors or Markdown.
- **Clean retraction & restore:** `gbrain works remove <slug> --source my-works` deletes the page from working HEAD and active memory, retires extracted facts, and records a durable suppression tombstone that persists across syncs and `--reset-checkpoint`. Run `gbrain works restore <slug> --source my-works` to re-enable ingestion; when the work does not come back on its own, the result carries the command that brings it back as `next` (shell-quoted) and `next_argv`, with the role, subtype, ownership and adoption target the removed work had. Removal affects active memory and working HEAD; prior Git commits and backups may still retain earlier history.
- **Thin clients & member mode:** Registration, sync, and mutations run on the brain host (`thinClient: refuse`). Remote agents read catalog pages via `search` and `get_page`. Under enforced member mode, only `works list` and `works status` are readable, scoped to the member's granted sources.

## Error Codes

### works_source_missing
No active `published-works` source matched. Register one with `gbrain sources add my-works --kind published-works`. Zero writes occurred.

### works_ambiguous_source
More than one `published-works` source is registered and `--source` was omitted. Run `gbrain works list --json` and retry with `--source <id>`.

### works_ambiguous_feed_flags
Multiple feed flags were combined with per-feed ownership, role, or match-host flags on `sources add`. Register one feed or an empty container, then add additional feeds with `gbrain works feeds add --source <id>`.

### works_owner_slug_invalid
The target `--owner-slug` page is missing, private/folder-restricted, lives in a restricted or non-public source, or does not have `type: person`. Publish a public `type: person` page in a federated public source or omit `--owner-slug`.

### works_private_feed_rejected
The supplied URL contains userinfo, auth query parameters, or a private subscriber path token. Pass the publisher's public feed URL instead. Raw URLs and path tokens are never logged.

### works_public_status_unverified
A one-off or imported YouTube URL is unlisted, private, or could not be positively verified as publicly listed. Configure `--token-env` for YouTube Data API verification, ingest via a registered public channel/playlist feed, or pass `--confirm-public` on single-item `gbrain works add`. Zero page bytes were written.

### feed_author_mismatch
A `solo` feed reported an author that disagrees with the owner page's title and aliases. Decide whether the feed should use `--ownership shared`, `--ownership third_party`, or `--confirm-owner`.

### works_feed_not_xml
The feed endpoint returned non-XML content (for example an HTML challenge or login wall). The feed cursor was not advanced. Pass a direct public RSS/Atom XML URL or a homepage with a `<link rel="alternate">` feed link.

### works_podcast_directory_unsupported
The podcast directory URL does not expose a public RSS feed link. Pass the publisher's public RSS feed URL or an Apple Podcasts show URL to `--podcast-feed`.

### works_feed_not_found
Homepage discovery found no public RSS or Atom `<link rel="alternate">` tag. Supply the direct public RSS/Atom XML feed URL instead.

### works_import_file_changed
The import file's SHA-256 changed since the checkpoint passed to `--resume` was created. Restore the original file to resume, or start a fresh import without `--resume`.

### connector_auth_required
The YouTube Data API key read from `--token-env` (default `YOUTUBE_API_KEY`) was rejected or missing. Update the environment variable or omit `--token-env` to use keyless RSS mode.

### rate_limited
An upstream host or YouTube API returned HTTP 429 or quota exceeded. Retry timing was recorded via `recordRateLimit` and healthy feeds preserved their cursors. A `gbrain works import` stops at the first refusal with `partial_reason: rate_limited`; resume it once the quota window resets.

### connector_response_too_large
A feed exceeded the 5 MB limit or a caption track exceeded the 2 MB limit and was held without starving other feeds.

### engine_capability_missing
Published-works sync requires SQL cursor capability (`raw_sql`). Run published-works commands on a PGLite or Postgres brain.
