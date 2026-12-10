# Round-10 HANDOFF: multi-user Rust trunk lane (garrytan/gbrain)

Throwaway branch. NEVER merge it and never cherry-pick from it. Written by the round-10 owner (Vorflux session
d86189ec-51a0-496f-b7cb-6c3fa4f32f47) at its second context compaction, as ruling EMBER-mu-r10 requires.

## TL;DR
- Step 1c is done on `vorflux/mu-slug-exact` = f1c7ce9be9 (range over cf0083b23e below). The served add_tag regression on a
  capital-stored page is fixed. slug-normalize is 18/0 on all 5 arms. Managed tally slug-normalize = 9 equal / 9 stopped.
- Unit B (Step 2) is NOT started on any branch. One draft fix (N3-5) exists only as an untested patch in this directory.
- Trunk `rust-engine/multiuser` = 39bb3153b0 (unchanged). Backup `vorflux/multiuser-trunk7-backup` = 5cafa46b5b (unchanged, never move).

## Step 1c branch: `vorflux/mu-slug-exact`
Range over cf0083b23e, fast-forward only, no merges:
- fd67a6fa8b item 3: seed freshness (seed.rs keeps only the log meta and the store's own open-time records fresh).
- 1278e4bee9 item 1: direct-putPage parity case.
- 8d96642879 Option A plumbing.
- 5dc2a3dc06 "Served writes keep a page's stored capital spelling only when the owner verifies the claim" (fix + digests + new test).
- 51bb7f257c "Format the Rust files this branch touched and fix one clippy lint in the seed tests".
- 88e9e528cf managed tally row: `slug-normalize 8 9` -> `9 9` (the only row that changed; matches Ember's r9 9/9 baseline).
- f1c7ce9be9 full unmanaged tally row: `slug-normalize 8 10` -> `9 9` (the only row that changed; totals 644 files, 4001 equal, 78 stopped).

### Root cause and fix (5dc2a3dc06)
- `src/core/rust-engine/served/session.ts` `runInTransaction` never passed `frame.stored_slug` into the frame options, so the
  stored_slug scope never reached put_page on the served arms. Fix: frameOpts add
  `...(typeof frame.stored_slug === 'string' ? { storedSlug: frame.stored_slug } : {})`.
- `src/core/rust-engine/served/session-calls.ts`: the old claim check needed `access !== null`, read with `includeDeleted: true`,
  accepted `decoded.some(...)` and had no source binding. New `storedSlugClaimHolds(engine, storedSlug, args, access)`:
  `args[0] === storedSlug`; sourceId from the first object arg (default `'default'`); `readPageSnapshot(storedSlug, { sourceId,
  ...(access ? { excludePrivate: true } : {}) })` under `withCallerAccess` (or `withoutCallerAccess` with no access record); true only
  when `snapshot.page.slug === storedSlug` and the page is not deleted; any throw -> false. `excludePrivate` is required: inside a
  write transaction `readPageSnapshot` answers the raw row, so without it a WORLD claim on a private page was honoured.
- `rust/crates/gbrain-store/src/pages.rs`: removed the held-key fallback from `Store::put_page`; `put_page_counting` keeps the slug
  only when `options.exact_slug == Some(true)`.
- `src/core/ops/slug-params.ts`, `src/core/rust-engine/owner-ipc/owner-ops.ts` reverted to 1278e4bee9.
- `src/shadow/adapter-digests.generated.ts` regenerated.
- New `test/rust-served-stored-slug-claim.serial.test.ts` (env + config routes): positive (entitled, WORLD -> 'Notes/Cap'),
  hostile -> normal form ('NOTES/CAP' claiming 'Notes/Cap', private page under WORLD, other source, deleted page, no page),
  no claim -> normal form (plain, locked existing key, locked new key).

### Evidence (final addon md5 52d6463793795da34851d53184e7828f)
| Run | Result |
|---|---|
| slug-normalize sql (PGLite + PG17) / embedded / served / config | 18/0 each |
| claim test served / config | 6/0 each |
| Base 8d96642879 | slug-normalize served/config 17/1 (add_tag "every write by the exact spelling...") |
| session.ts line reverted | slug-normalize served/config 17/1; claim test served 4/2 (positive cases) |
| blind trust (`claimed = storedSlug !== undefined`) | claim test served/config 4/2 (hostile cases) |
| 1278e4bee9 Rust existence fallback | claim served/config 2/4; slug-normalize embedded+served 17/1 (direct putPage normal-form case) |
| 8d96 held-key fallback restored | stays green 6/0, 18/0: unreachable over the served wire because `lockPageKeys` normalizes with `validateSlug` |
| `cargo test -p gbrain-store --lib` | 1961 passed / 0 failed / 6 ignored; seed::tests 33/33 |
| `cargo clippy --all-targets --locked -- -D warnings` | rc=0 (after `seed/tests.rs:1324` lint fix) |
| `cargo fmt --all -- --check` | drift equals trunk drift (relevance_mentions, chronicle_events, link_temporal, writer_status, belief_purge_ledger) |
| `bun run typecheck` | rc=0 |
| `bun scripts/regen-all.ts --check` | 25/25 fresh |
| `check-master-preserved --head HEAD` | 3/858, the same 3 base-owned commits as trunk (2d91f80674, 2bbdedeb92, 7cbe274f50); master grew since the brief's 3/851 |
| Managed tally (GBRAIN_TEST_RUST_MANAGED=1) | slug-normalize 9/9, no other row changed |
| Full unmanaged tally regen | rc=0; only slug-normalize changed (8/10 -> 9/9); no failed-file lines; totals 4001 equal / 78 stopped over 644 files |

Line counts: Option A total vs 1278e4bee9 (src + rust non-test, excl. seed/tests.rs and digests) +111 -28 (under the 150 cap,
includes fmt-only lines). Tests: +144 new, slug-normalize -13 vs 8d96.

## Commands
- Worktrees (detached, never under /code): `/var/tmp/wt-mu14*`; `bun install` in each fresh worktree.
- `CARGO_TARGET_DIR=/home/ubuntu/.cache/cargo-target/wt-mu14`; build the addon with `bun run rust:build` from the repo root.
- Postgres 17 local, role `ubuntu`, password `local-test-cluster`:
  `DATABASE_URL='postgres://ubuntu:local-test-cluster@127.0.0.1:5432/gbrain_test' GBRAIN_TEST_ALLOW_DATABASE_URL=1`.
- One file on all 5 arms: see `arms.sh` in this directory: `arms.sh <tag> <file> [sql embedded served config]`; `ADDON=<path>`
  overrides the addon (also sets GBRAIN_TEST_RUST_ENGINE_ADDON).
- Full tally: `bun test/engine-parity/rust-tally.ts --write` (~85 min). Managed: add `GBRAIN_TEST_RUST_MANAGED=1
  GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_RUST_ENGINE_ADDON=<addon> GBRAIN_TEST_PARITY_TALLY_OUT=<file>`.
- Never run cargo or heavy jobs alongside a tally. Before any /ship or gstack-pregate: `bash /code/garrytan/gstack/vorflux/install.sh`.

## Unit B (Step 2): not started
- Create `vorflux/mu-unitB` from the final Step 1c head. One commit per item, fail-first test, revert check on all 5 arms.
- Finding definitions: `/memory/sessions/20261210T072840Z-6cd2dc83-8691-4a2a-aed5-c5eb1cf8fd55.jsonl`.
- Full map: `unitb-map.md` in this directory (estimate ~185 source lines, excluding C3-5 and NM1/CNEW-1 authority work).
- C3-5 is DECISION FIRST. Name a closing commit or a remaining partial for each PARTIAL id. Size gate ~2K source lines -> DECISION.

### N3-5 probe finding (confirmed) and draft fix (UNTESTED)
- Probe `n3-5-probe.ts`: a cross edit whose old_text ends mid-line (old_text `'public control\n- **2025-06-20** | notes/open'`)
  glued the rest of that line (" — after control") onto the hidden detail line. Stored timeline became
  `...notes/open\n<HIDDEN BULLET>\n  hidden huddle detail — after control\n`, so restoreSourceBlocks stored the hidden block twice.
- Cause: in the cross branch of `src/core/persistence/page-edit.ts` (~545-552) the right piece keeps the line remainder, and the
  hidden middle segment (built in `bodySegments`, ~337-351) starts with '\n' but does not end with one.
- Draft `n3-5-untested.patch`: when the hidden middle does not end in '\n', move the remainder's first line onto the left piece
  (after new_text) and add a '\n' if the middle does not start with one; the right piece becomes the tail. With the patch the probe
  stores `- 06-18 public edited\n- 06-21 after control\n<HIDDEN BULLET>\n  hidden huddle detail\n` and the view is exact.
  The patch adds a parity case to `test/engine-parity/hidden-edit-boundaries.test.ts`. NOT run on any arm, NOT revert-checked.
  Also check the trailing-newline compare in `restoreSourceBlocks` (`timeline-source-blocks.ts:47-75`).

### Other items (from the map)
- N3-4: new `src/core/search/visible-match.ts` `textMatchesQuery(engine, text, query)`; SQL engines use
  `to_tsvector(lang, gbrain_fts_input(x)) @@ websearch_to_tsquery(lang, q)`; Rust needs a napi method over tsearch.rs
  `to_tsvector_in`/`websearch_to_tsquery`/`ts_matches` (pub(crate); precedent `facts/trust.rs:404-412`); replace `queryLexemes` in
  `evidence.ts:153-194`.
- N3-6: `page-append.ts` `regionHoldsHiddenCitation` (~227) hard-codes `remoteTargetHidden(engine, true, ...)` instead of the caller's
  authority; `segmentedRegionTail` (~195) needs the same hidden-citation guard; withhold the digest. Strengthen the regex at
  `test/extract-timeline-member-privacy.test.ts:626` (weak, not vacuous).
- N3-7: valid-time-read.ts ~230 use `e.generation` and rethrow permission_denied; get-page-body.ts ~718-723 join per region;
  pages.ts ~209 skip for body:'none'; new `test/large-pages/segmented-hidden-citation.test.ts`.
- N3-8 stays 8/8. N3-9 test-only at :393 and :431-443. C3-4/6/7/8/9 also apply.
