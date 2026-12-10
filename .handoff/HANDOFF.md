# PR 11321 handoff — carbon r2 fix batch (rotation 2)

Session rotated for context size while holding an UNPUSHED carbon round-2 fix batch.
RULING EMBER-11321-carbon-r2-fix governs. Read the prior sections of this file only for
history; everything below is current state.

## Current state (all verified on this machine)

- IMPORTANT — ACCIDENTAL EARLY PUSH: while parking this handoff, a chained push command also
  pushed the PR branch. origin/vorflux/master-privacy-writes is at `663f9ac82e` (the r2
  fix commit on base `5038f3c258`, which contains master `8556fe5801`). This violated the
  "push ONCE after all checks" ruling; it was NOT undone (un-push needs a force push, which
  the standing rules forbid). Verification therefore runs on the already-pushed head; any
  failure must be fixed forward with a follow-up commit. CI on 663f9ac82e must be watched
  and its run IDs reported.
- Local head == pushed head: `663f9ac82e`. The full r2 diff vs `5038f3c258` is
  `.handoff/fix-round.patch` (for reference; already pushed).
- All six r2 MUSTs implemented:
  - MUST 1 (persistence.ts): diffCited computed on MARKER-STRIPPED diff content; stale
    revision + (hiddenLines non-empty OR mid-block hunk) blanks whole; stale+clean serves
    master bytes. midBlockHunks = a hunk quoting an indented continuation with no citation
    bullet earlier in the same hunk.
  - MUST 2+5 (page-visibility.ts writerReadPolicyForReads): ONE shared helper building the
    writer's READ policy with every widening remoteCallerAccess gives a read (owner privacy
    relaxation hidePrivate=false, lineage, owner_reads_restricted opt-in, audience member
    pages, credential private-pages grant), computed ALS-free (no resolveExcludePrivatePages,
    no ambient caller record). writerCannotRead uses it; the blanket floorless-owner guard
    exemption is GONE (the guard now covers the owner per-page); only the 512-source CAP is
    skipped for storedOwnerSpeaksForItself.
  - MUST 3 (timeline-citations.ts): TIMELINE_LINE_CUT_RE/_CN admit every prefix incl.
    pre-digit and date-hyphen cuts; new TIMELINE_LINE_SEP_RE/_CN decide mid-header vs
    at-separator seeding in carryStep (page-edit.ts).
  - MUST 4 (link-extraction.ts + page-edit.ts): ENTITY_REF_RE/SAME_DIR_MD_RE/
    extractMarkdownLinks extended (case-insensitive dirs/.md, angle brackets, ?query);
    resolveCitationTarget delegates to extractBodyLinks + engine-backed resolver
    (resolve/resolveBasenameMatches) + live-page existence. No second grammar.
  - MUST 6: test coverage in test/carbon-fixbatch.test.ts "carbon r2 fix batch" describe:
    (a) segmented admission refusal, (b) publication re-check via direct call of
    assertEditCitationsStillReadable inside engine.transaction on the stored row (loaded with
    journal getWriteRequest(engine, principal, requestId)), (c) receipt diff redaction.
- Test state: the whole carbon-fixbatch file (r1 12 tests + r2 5 tests + shape test) is
  GREEN on PGLite AND Postgres (117 tests across the 8 privacy suites: 116 pass, 0 fail in
  the last full run; the one Postgres MUST-6 failure was a harness issue, fixed by the
  `$1::text::jsonb` cast in setReaders — rerun confirmed green on both engines).
- CRITICAL harness knowledge (do not rediscover):
  - The tests run under `sync.write_through=false`; a putPage-based readers change rides
    the pending-write queue and its access derivation can land LATE and clobber newer
    state. The r2 tests use the `setReaders` helper (frontmatter jsonb_set +
    page_readers set + settle poll). ALWAYS use `$1::text::jsonb` for the jsonb param —
    `JSON.stringify` into `::jsonb` double-encodes on Postgres (CLAUDE.md JSONB trap).
  - The publication path for a queued segmented edit does NOT reliably reach
    assertSegmentedCitationsReadable via the consumer in tests; MUST 6(b) therefore calls
    assertEditCitationsStillReadable directly (the production call site) in a transaction.
  - page_readers on PGLite is derived from frontmatter; direct UPDATEs of page_readers
    alone get reverted. Set frontmatter too.
- Size: page-edit.ts 1738 lines; ratchet row bumped to 1738 (+454 vs master, 238 over the
  1500 cap) with the itemized note. Source net vs master is under the ~950 DECISION line.

## Remaining work before the ONE push (in order)

1. RED-FIRST: in a worktree at `5038f3c258`, copy in test/carbon-fixbatch.test.ts +
   test/timeline-line-shape.test.ts from `663f9ac82e` and run them: all five r2 tests must
   be RED there for the expected reasons (r1 tests are also red there — they are proven
   against 8fadd19c64, see below).
2. ISOLATED REVERT CHECKS for the six r2 fixes (PGLite is enough; the r1 precedent):
   revert one fix at a time and only its test may go red. File-level reverts that stay
   isolated: `git checkout 5038f3c258 -- src/core/ops/persistence.ts` (MUST 1),
   `src/core/timeline-citations.ts` (MUST 3 + shape test), `src/core/link-extraction.ts`
   (MUST 4; note page-edit.ts imports extractBodyLinks so keep that import intact).
   MUST 2+5 (page-visibility.ts) and MUST 4/6 (page-edit.ts) share files — revert via
   targeted edits: restore the blanket citationGuardApplies exemption for MUST 2; restore
   writerReadPolicySql+resolveExcludePrivatePages in writerCannotRead for MUST 5; restore
   the ']('-only resolution at the three MUST-6 call sites individually
   (hiddenCitations, assertEditCitationsStillReadable, assertSegmentedCitationsReadable)
   and prove each alone turns a test red. ALWAYS `git checkout 663f9ac82e -- <file>` after.
3. `bun run verify` (expect all green, 1 intentional skip; if typecheck times out in the
   pool it is the stale tsbuildinfo — run one standalone full tsc first), standalone full
   typecheck, `check:regen-all` (the link-extraction grammar edits may regen artifacts —
   if so, regen with bun 1.4.4 at /var/tmp/bun144/bun-linux-x64 and amend),
   `check:openclaw-plugin`, no-undo (scripts/check-master-preserved.ts),
   the #11305 hand check (may show only docs/protocol/MEMORY_VERBS_v1.md and the PR's own
   regenerated plugins/gbrain-context-engine/index.js).
4. If origin/master moved past 8556fe5801: ONE more `--no-ff` merge of the newest master.
   Keep the segmented.ts resolution (master part 5 + the MUST 1 walk-back) and the
   sorted generated files.
5. The r2 fix commit is ALREADY PUSHED (accidental early push, see above). If master moved
   past 8556fe5801, land the extra merge as one `--no-ff` merge commit pushed on top; do
   NOT force-push, do NOT rebase. Never push the `.handoff/` directory.
6. Watch CI on the exact head (Test workflow, Rust addon required, Rust engine, Rust
   master preservation, Semgrep, Scale tier, README quick start, Doc deletion guard,
   TLA+ specs, Fix-wave gate). Report run IDs.
7. Update the PR body: extend What changed/Testing for the r2 fixes, keep the three
   judgment-call lines in Agent notes, update the ratchet numbers (1738/+454/233→238).
8. Send READY (head, red-to-green table for MUST 1-6 both engines, isolated revert
   results, size, CI run IDs). Then HOLD for the carbon re-check of the fix range.

## Red-first baselines (already proven, do not redo)

- r1 fixes: red on 8fadd19c64, green on 2b9d9572ae, both engines, isolated reverts run.
- MUST 1..6 of ROUND 1 are covered by the "carbon fix batch" describe; ROUND 2 adds the
  "carbon r2 fix batch" describe plus the extended MUST 3 (7 offsets) and MUST 4 (9 shapes).

## Environment

- bun 1.4.4 at /var/tmp/bun144/bun-linux-x64/bun (put first on PATH; the plugin must be
  regenerated under 1.4.4 if regen is needed).
- Postgres container (recreate when the machine restarts):
  `docker run -d --name pr2-pg -p 127.0.0.1:5549:5432 -e POSTGRES_PASSWORD=x pgvector/pgvector:pg17`
  then CREATE DATABASE gbrain_test; CREATE EXTENSION vector.
- Test invocation: `PATH=... DATABASE_URL="postgres://postgres:x@127.0.0.1:5549/gbrain_test"
  GBRAIN_TEST_ALLOW_DATABASE_URL=1 bun test <files>` (both engines; omit for PGLite only).
- bun `-t` takes ONE regex; multiple -t flags do not OR — use `pattern1|pattern2`.
