# PR 11321 handoff (round m1, review pass 1 judged, fix round next)

PR: https://github.com/garrytan/gbrain/pull/11321
Branch: `vorflux/master-privacy-writes`, head `de3a6013ae6ad519ce01e7a5f1bf6d1cd4bf0606` (pushed, ff, MERGEABLE).
Head is a plain `--no-ff` merge of master `c55646b7c3935bb39ede682cf98668e856a80af9` onto `daa3ef47c9`; index.js resolved only by `bun run build:openclaw-plugin`.

## Local checks on de3a6013ae (all green)
- check-master-preserved PASS (0/40); regen-all 26 fresh; module-size, engine-raw-sql, silent-read-catches, function-size, engine-sql ratchets OK.
- typecheck rc=0. verify pass=111 fail=0 skip=1 (first run timed out on a cold typecheck cache, rerun green).
- Targeted, both engines (pg16 on 127.0.0.1:5550): 627 pass, 1 skip, 0 fail, 28 files (`logs/targeted-m.log`, list `logs/targeted-m.txt`).

## CI on de3a6013ae (at handoff, 2026-12-10 18:15 UTC)
- Rust addon required 48610300038: success.
- In progress: Test dispatch 48610274939, E2E 48610280138, macOS 26 48610286053, Test PR 48610300455, Rust engine 48610300131.

## /ship run ship-11321-m1 (state in `ship-m1/`)
- REVIEW_SINCE `2026-12-10T17:58:02Z`; record `ship-m1/record.md`; budget run `ship-20261210T175802-fc6088` (still open; close at Step 22).
- Preflight rc=0 (PR_REVIEW_ROUTE first, rounds=0 cap=2; bump=patch, stamp-at-merge). `--tests-only` lanes NOT run yet on de3a6013ae; pregate requires-remote must be cleared with the new Test dispatch and macOS run IDs.
- Audit rc=0: 42 files, 58 commits; coverage gap: src/core/ops/get-page-body.ts.
- Review pass p1: specialist-batched and red-team collected; `JUDGMENT: ok added=0 promoted=0 folded=0`. Voices (adversarial-native, outside-voice) planned, not rendered. Items 0-6 of Step 9.4 (classify, fix, persist) not run yet.

## Open: five CRITICAL findings (judged, `ship-m1/p1/judged.jsonl`)
1. specialist-batched#1 page-edit.ts:1759: segmented receipt redaction joins the whole page (up to 128/256 MiB); list_write_requests renders up to 100 receipts. Fix: stream segments and keep only hidden-citation line texts; bound concurrent receipt scans.
2. specialist-batched#2 page-visibility.ts:156: writerReadPolicyForReads takes `owner` from storedOwnerSpeaksForItself, which rejects actingFor and slug fences; reads (caller.ts remoteCallerAccess / audienceCallerAccess) take it from the bound identity. Fix: derive owner as reads do (no audience, or a single-member audience naming the owner, and the bound member is the live owner); keep the strict predicate for the dangling-citation exception and the source-cap exemption.
3. red-team#1 page-edit.ts:380: bare-name label exception is an existence oracle. This is the ruled GZT option A trade-off (oracle-limits test, PR body Named losses line). Recommended disposition: Skip per the ruling.
4. red-team#2 page-edit.ts:358: source-qualified wikilinks resolve in the citing source. Fix: carry a structured {sourceId, slug} target and judge it in its declared source with the caller's source grant; else fail closed (hidden) for a cross-source target.
5. red-team#3 page-append.ts:210: storedAppendHidden falls back to remoteTargetHidden (ACL and privacy only) when the stored authority cannot be read; trust-floor and re-derivation hidden citations then leak their digest. Fix: fail closed (treat every cited page as hidden) when the authority is missing.

Each fix needs a failing test first, red/green/revert on PGLite and pg16, then verify, typecheck, targeted suites, push, CI green on the exact head, and review pass 2 (round cap 2).

## Rebuild on a new machine
- `git worktree add <dir> vorflux/master-privacy-writes` then `bun install` (bun >= 1.4.4).
- Postgres: `docker run -d --name pr2-pg16 -p 127.0.0.1:5550:5432 -e POSTGRES_PASSWORD=x pgvector/pgvector:pg16`, create `gbrain_test` with `vector`; tests use `DATABASE_URL=postgres://postgres:x@127.0.0.1:5550/gbrain_test GBRAIN_TEST_ALLOW_DATABASE_URL=1`.
- Any cargo build: `CARGO_TARGET_DIR` on the root disk (it reached 82G), preflight `--timeout 2400`, delete the dir after.
