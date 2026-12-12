# master-privacy-reads evidence (PR i)

Fail-first proof for the hidden-citation read leak on garrytan/gbrain master (05ec8436a9bde6ae72a18e6aea8e06f931b1a721).

## Fail-first table (red on origin/master, green on the fix head; PGLite and real Postgres)

| Surface | origin/master | fix head |
|---|---|---|
| get_page full | red: hidden citation text returned | green: filtered |
| get_page window | red | green: filtered |
| get_page section | red | green: filtered |
| get_page grep | red | green: no hidden match (the grep term itself stays the caller's echoed input) |
| get_page #line= anchor | red | green: filtered |
| get_page as_of (valid time) | red | green: filtered |
| get_versions include_body (real two-version page) | red | green: filtered, array non-empty, public control text kept |
| get_chunks | red | green: fully hidden chunks dropped |
| get_chunks split continuation chunks | red: continuation chunk leaked (no dated header) | green: dropped |
| get_page around_chunk_id chunk_only fallback | red: raw stored chunk text | green: no hidden text |
| keyword search (hidden word) | red | green: no hidden word |
| keyword multi-term oracle ('public hidden' vs 'public absent') | red: different answers | green: identical answers, FTS (stemmed and 1-2 char terms) semantics |
| recall hidden word / public word | red | green: no hidden word; public word still finds the page |
| assemble_evidence delivered windows | red | green: filtered |
| segmented get_page window/markdown/section/grep/as_of | red: citation and continuation leaked | green: typed refusal body_hidden_citation, no leak |
| segmented get_page body:'none' tail digest | hash oracle over hidden text | green: digest withheld |
| append_page expected_tail_sha256 with hidden citation in tail | hash oracle | green: refused |
| Facts fence rows before world rows (overlay alignment) | byte-compare | green: byte-identical for authorized callers |

Guard surfaces that already refuse on master (stale-member writes) live in PR (ii).

## Byte-identity proof for callers who may read the cited page

`wire-replay.ts` replays 23 surfaces (adding get_timeline and chronicle_day) (full/wire/section/grep/#line=/as_of/versions/chunks/split chunks/around/keyword/keyword-multi/short-keyword/recall hidden/recall public/known_as_of/known versions diff/segmented window/segmented markdown/segmented as_of/Facts-fence window) for three callers (owner, trusted local CLI, allowed member) against ONE persistent synthetic fixture database per backend, captured on origin/master 427f5b2504 (`pglite/`, `postgres/` baseline.json) and compared on the fix head.

Result on the fix head: `WIRE_IDENTICAL backend=pglite cases=69` and `WIRE_IDENTICAL backend=postgres cases=69`. The only normalization removes elapsed-timing fields (ms numbers); every content byte matches.

Notes:
- The cited page in the fixture names readers (`readable_by`) without `visibility: private`: on master, `visibility: private` hides a page from every member, even one listed in `readable_by` (observed fact, unchanged by the fix).
- Baselines are synthetic only (owner-example / reader-example / unlisted-example members).

## Logs

`logs/` holds the independent per-surface baseline runs (red) and the fixed-code runs plus the wire compares.
## Timeline rows (added after the merge of origin/master 427f5b2504)

Red on origin/master (PGLite and Postgres, logs/privacy-timeline-baseline*.log), green on the head:
- (a) hidden source entry absent from get_timeline, MCP and CLI as, slug and text; a reader who can open the source keeps every entry;
- (b) limit 1 with the newest entry hidden returns the newest visible one;
- (c) a limit over the visible count with hidden entries interleaved returns all visible and none hidden;
- (d) the default limit with more than 100 newer hidden entries still returns the visible ones;
- (e) an after/before window with a limit hides its hidden entries too; chronicle_day and chronicle_since hide hidden source mentions before their limit.

## Bare-word sources: master vs head (`bareword-replay.ts`, outputs in `bareword/`)

Same fixtures, same reads and writes, fresh brain per run, on master ffab42f2bb and the PR head (TS identical to 38a02e6920). Bare-word (no '/') sources: a private root, a quarantined root, a soft-deleted private root, a soft-deleted quarantined root, a missing word, `life-chronicle:event:<private root>`, and the labels `meeting`, `manual`, `phone call with the team`. Callers: owner, allowed member, unlisted member, local CLI. Reads: get_page (full, default, window, section, grep, anchor, as_of, edit view, timeline entries), get_versions (body, diff), get_chunks, get_timeline, chronicle_day/since/on_this_day/last_seen, keyword search, recall; writes by the unlisted writer (edit_page old_text on each bare-word line, a spanning edit, an append citing the private root) and label-only saves by owner, allowed and unlisted (edit, append, put), then every read again.

| Backend | Result |
|---|---|
| PGLite | BARE_IDENTICAL 164/164 |
| Postgres | BARE_IDENTICAL 164/164 |
| PGLite, head with bare words hidden only when the page exists (revert check) | BARE_DIFFERS 40/164 |

Rerun: `PRIVACY_REPO=<checkout> PRIVACY_BACKEND=pglite|postgres [PRIVACY_DB_URL=<fresh db>] PRIVACY_OUT=<out.json> bun bareword-replay.ts`, then `bun bareword-replay.ts compare <master.json> <head.json>`.
