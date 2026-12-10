# PR 11321 handoff 4 (brief EMBER-11321-r3-successor, rulings EMBER-11321-m1)

PR: https://github.com/garrytan/gbrain/pull/11321, branch `vorflux/master-privacy-writes`.
PR head (unchanged, nothing pushed to it): `de3a6013ae6ad519ce01e7a5f1bf6d1cd4bf0606`.
origin/master at handoff: `6867b73e479e978d2b7c987250f09097d9bddb1c`.
This branch = PR head + the work in flight + this directory. Do NOT merge this branch; copy the
`src/` and `test/` changes onto the PR branch and leave `handoff/` out.

## State of each finding

| Finding | Status | Evidence |
|---|---|---|
| 1 specialist-batched#1 (segmented hidden-line scan unbounded, unlimited concurrency) | NOT started. Test written but its fixture is wrong (see below) | red-pglite.txt |
| 2 specialist-batched#2 (owner flag in writerReadPolicyForReads) | NOT started. Both tests PASS on base, so they do not discriminate yet. Re-derive a failing case first | red-pglite.txt |
| 3 red-team#1 bare-name label oracle | ACCEPTED, ruled GZT option A. No code. Pinned by oracle-limits test fc18cfd6b9, named in PR body "Named losses". Record as ruled trade-off in /ship classification | - |
| 4 red-team#2 cross-source citation targets | NOT started. Both tests RED on base (correct reds) | red-pglite.txt |
| 5 red-team#3 append-refusal fallback ignores hold/floor | DONE in `src/core/persistence/page-append.ts`: `storedAppendHidden` fails closed (`() => Promise.resolve(true)`) on catch and fall-through; unused `remoteTargetHidden` import removed | f5-red-pglite/pg (fail on base), f5-green-pglite/pg (pass with fix) |

Revert check for fix 5 = the base worktree run (base code + new test) in a /var/tmp copy; no git stash used.

## Test file `test/hidden-citation-review-m1.test.ts`
- Imports `tailDigestCites` through a namespace cast because get-page-body.ts does not export it yet.
  Once fix 4 exports it, switch back to a named import.
- Finding 1 streaming test: the fixture page totals 6291584 chars, not >10 MiB. Fix the fixture builder.
- Finding 1 concurrency test: only 1 readSegmentTexts call for 12 edits. Probably the edits do not
  produce receipts with a diff on the segmented path, or the scan is cached. Investigate before the fix.
- Not yet registered in `test/postgres-unit-arms.txt` (carbon-fixbatch is at line 85).
- Postgres runs: `source handoff/ship11321/env.sh.example` (fill in local password), then
  `DATABASE_URL="$PG_DATABASE_URL"`. Docker `pr2-pg16` on 127.0.0.1:5550, DB `gbrain_test`.

## Designs still to implement (verified against code)

Fix 2: add `storedWriterReadsAsOwner(engine, authority)` in page-visibility.ts modeled on
`storedWriterReadsHeld`: false unless remote; false for attested (non-array actingFor); bound =
member identity; require `defaultSourceWriterIsOwner(engine, bound)`; no audience -> true, else
`singleMemberAudience(audience) && audience[0] === bound`. Use it only for `owner` in
`writerReadPolicyForReads`. Keep `storedOwnerSpeaksForItself` everywhere else (writerCannotRead
ownerSpeaks, 512 cap page-edit.ts ~449/1553, classificationGuarded, writerReadPolicy, storedOwnerWrite).

Fix 4: resolve each citation candidate in `candidate.targetSourceId ?? sourceId` (resolveCitationTarget,
page-edit.ts ~335, keep it there for its 2 raw-SQL sites). HiddenSlug becomes
`(slug, sourceId) => Promise<boolean>` (tail-digest.ts:27); update every implementation by hand:
hiddenCitations, assertEditCitationsStillReadable, hiddenCitationSources, assertSegmentedCitationsReadable,
ops/persistence.ts redactHiddenCitationDiff, get-page-body.ts tailDigestCites (export it),
tail-digest.ts tailCitesHidden/segmentedRegionTail, page-window/segmented.ts:380.
`writerCannotRead` must refuse a foreign source unless it is in the writer's live read sources
(refactor credentialPrivateSources into a credential-grant reader; derive privatePagesSources and
credentialReadSources from it; no new executeRaw sites). Read side: `callerReadsSource(ctx, sourceId)`
in ops/context.ts next to sourceScopeOpts.

Fix 1: new module `src/core/persistence/segmented-citation-lines.ts` (no page-edit import; page-edit
re-exports). Batched readSegmentTexts by `stageBatchBytes(engine.kind)`, streaming TextDecoder,
bounded line head (~65536), fail-closed on unknown overflowed lines, `opts.any` early stop (both
persistence.ts callers only use `.size > 0`), module-level 4-slot limiter. Check
scripts/page-body-readers-baseline.tsv.

Also: targeted test for src/core/ops/get-page-body.ts (m1 coverage.txt shows changed_tests=0).

## Gates (binding)
page-edit.ts <= 1819 (now 1780); no new module-size rows (cap 1500); raw-SQL baseline rows net <= 0;
no skip/only/todo; index.js only via build:openclaw-plugin; no .pr-body.md; master merge only plain
--no-ff on conflict; one fast-forward push to the PR branch with finished fixes.

## /ship
m1 = pass 1 (state in `handoff/ship11321/m1/`, review_since 2026-12-10T17:58:02Z). The old budget run
and `.git/gstack` state are lost; pass 2 needs a fresh /ship route and the receipt must say so.
gstack not installed on this machine yet (`bash <gstack-checkout>/vorflux/install.sh`).
Preflight `--tests-only` lanes were never run on de3a6013ae.
