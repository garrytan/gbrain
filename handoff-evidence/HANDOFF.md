# PR 11321 handoff — session rotation (EMBER-r152-sweep163-rotate)

Branch: `vorflux/master-privacy-writes`, head `f79069348c32f84d7c151306a8bc0057cc7ffd66` (pushed, ff).
Backup branch: `vorflux/pr11321-handoff` (this tree; `handoff-evidence/` holds the round logs and probe scripts).
Repo: garrytan/gbrain, PR https://github.com/garrytan/gbrain/pull/11321.

## Done, with commit SHAs

### Carbon r7 MUSTs (round EMBER-11321-r8-fix), commit `8a4052eba9`
- MUST 1 (`page-edit.ts` cut-open header seeding): the cut holds pre-pipe bytes (`Cut.awaitPipe`) and seeds the source past the pipe when a later row brings it; a pipe-free line names no page. Red/green/revert-red on PGLite + Postgres (`r8-red-pglite.txt`, `r8-green-*`, `r8-revert-must1.txt`).
- MUST 2 (tail-digest on-behalf-of oracle): both read-side grades answer through the canonical `ownerSpeaksForItself` over the caller-access record; `roomDeclaration` threaded onto `OperationContext` (contract.ts, dispatch.ts). Five forms tested. Red/green/revert-red both engines (`r8-revert-must2.txt`).
- MUST 3 (row-boundary dash fixture): rewritten as a >2-row line whose dash is the row's final byte, row byte ranges asserted. Green on b7c108dded sources; red on the isolated resume revert both engines (`r8-revert-must3.txt`).
- NIT 1: page-edit.ts ceiling raised per round with note clauses (now 1843, see below). NIT 2: `ownerSpeaksForItselfOnRead` removed.

### Carbon r8 MUST 1 (separator strip), commit `c2152556fd`
`stripSourceSeparators` shared by carryStep and extendCut; a multi-char separator (`||`, `|—`, `|-`) arriving on a later row, or split across one while the source is empty, never begins the seeded source. Red/green/revert-red both engines (`r9-*.txt`).

### Full-CI four failures (EMBER-11321-fullci-4fail), commit `4297e09942`
All four PR-caused (master 68a33cd44d green locally on each; bisect logs in `bisect*.log`):
1. cold-read module graph: `segmentedRegionTail` moved from `persistence/page-append.ts` to `page-body/tail-digest.ts` (the read path's import no longer loads page-mutations/journal/WAL repair).
2. member-read-access:281 privacy leak: the credential's private-pages grant removed from the shared `writerReadPolicy` (the publication gate keeps the readers test); grades still gather it in `writerReadPolicyForReads`.
3+4. timeline edits refused: a bare-word citation source with no live page is a provenance label (never reaches the missing-page rule). Root commits bisected to `2b9d9572ae` (graph, gate) and `fbb6f3e645` (missing==unreadable).

### Capy r3 findings (EMBER-11321-capy-r3), commit `fc18cfd6b9`
- GZS (alias leak, HIGH): a bare name a rename alias resolves stays a citation of its canonical page (`resolveCitationTarget` consults `resolveSlugWithAlias` before the live-page check). Red on `4297e09942`, green after, red on revert, both engines (`capy-*.txt`).
- GZT (bare-name oracle): pinned as ruled (option A) by a dedicated test: folder/link probes missing==unreadable, only a bare probe differs. PR body carries the exact "Named losses" line (added via REST, read back verified).
- GZV (ambient grant): the gate (`authorizePageVisibility`) renders under an explicit empty private-pages grant; `renderWriterReadPolicy` passes an explicit empty grant; grades keep the writer's own grant. Red on `4297e09942` (foreign scope 'allowed' vs 'page_not_found'), green after, red on revert.

### verify follow-ups (EMBER-11321-verify-438dcf), commit `f79069348c` — items (a)-(d)
- (a) The probe catch is annotated `silent-read-ok` (one optimization read; the gate keeps its own fail-closed reads); the stale baseline row is pruned — net −1 silent catch.
- (b) `segmentedRegionTail`'s raw-SQL ratchet row moved page-append→tail-digest with the code, net 0 (`engine-raw-sql-baseline.tsv`).
- (c) The bare-word live-page probe now calls `engine.getPage(slug, { sourceId })` (soft-deleted→null, source-scoped) — no sixth raw statement, ratchet not raised.
- (d) `page-prepare.ts` trimmed back to master's 1500 (stray blank line); the 1501 TSV row withdrawn.
- Full local `bun run verify`: 111 pass / 0 fail / 1 skip. A2 targeted set both arms: exit 0 (`r11-a2.txt`).

## Open

- GZT trade-off: documented, ruled (option A), pinned by test; Ember answers Minder. Do not widen the oracle silently — the pin test names the ruled limits.
- CI on head `f79069348c`: **Rust engine run 48561133669 FAILED** — one test, "shadow follow on Postgres > writes inside a transaction (no pre-read) > a fact check the child accepts but never finishes takes coverage away when the call times out" (404 pass / 1 fail, timing-shaped, 2.7 s; the PR touches no rust/ or shadow-follow code). Job: https://github.com/garrytan/gbrain/actions/runs/48561133669. Triage first as a flake (rerun); root-cause only if it repeats.
- Test (cheap tier) run 48561134148 was still in progress at rotation; Rust addon required run 48561133805 completed success.
- Master moves `plugins/gbrain-context-engine/index.js` on nearly every commit; the next newest-master merge regenerates it with `bun run build:openclaw-plugin` (bun ≥ 1.4.4, not 1.4.2) and `check:openclaw-plugin`. The conflict blocks the pull_request lanes until merged.
- E2E and macOS lanes green on 438dcf3672 (48543414455, 48543416151).

## A successor on a new machine must rebuild
- Worktree: `git worktree add <dir> -b vorflux/master-privacy-writes f79069348c` (fresh `bun install` — do not share node_modules).
- Postgres arm: `docker run -d --name pr2-pg -p 127.0.0.1:5549:5432 -e POSTGRES_PASSWORD=x pgvector/pgvector:pg17`, then `CREATE DATABASE gbrain_test` + `CREATE EXTENSION vector`; run tests with `DATABASE_URL="postgres://postgres:x@127.0.0.1:5549/gbrain_test" GBRAIN_TEST_ALLOW_DATABASE_URL=1`.
- Test-first discipline for any new fix: red on the current head, green after, red on an isolated revert (copy file to /var/tmp, sed, run, restore — never git stash).
- The `/var/tmp` run logs and probe scripts from this session are preserved in `handoff-evidence/` on the backup branch.
