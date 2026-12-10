# HANDOFF: multi-user Rust lane, round 12 (TAG EMBER-mu-r12)

TL;DR: N4 + CARBON-4 is fixed, green and committed. N5 + CARBON-6 tests are written but not revert-red checked (patch here). CARBON-3/N3/CARBON-7, N1/CARBON-1, N6/N7/CARBON-8, gates and Unit B are not started. This handoff happens at the second context compaction, as the brief requires.

Never merge this branch. It holds only this folder on top of 41efed9b23.

## Briefs
- r12 rotation brief: uploaded artifact 12264.md. Rulings EMBER-mu-r12-fence, EMBER-mu-1c-neon-fix, EMBER-mu-1c-carbon-fix, EMBER-mu-r11-C3-5: 12265.md.
- Older: 12266 (r11), 12267 (r10), 12268 (r9), 12269 (r8), 12270/12271 (Unit B).
- Earlier handoffs: `vorflux/mu-r11-handoff` = 2d7c4f17c7, `vorflux/mu-r8-handoff` = b953cb4813 (state file `scripts/tmp/mu10-r8-state.md`). Carbon report: session transcript 20261210T221851Z-eebd7d7c, message index 148.

## Branches
| Branch | SHA | Rule |
|---|---|---|
| `rust-engine/multiuser` (trunk) | 39bb3153b0 | Do not push until Ember says both Gemini reviewers pass. |
| `vorflux/multiuser-trunk7-backup` | 5cafa46b5b | Never move it. |
| `vorflux/mu-slug-exact` | 41efed9b23 (was 5744e7486f) | ff only. Pushed. |
| `vorflux/mu-unitB` | 9461f3a3c7 | Unit B paused here. |
| `vorflux/mu-r12-handoff` | this branch | Never merge. |

## Environment
- Worktree `/var/tmp/wt-mu16` on `vorflux/mu-slug-exact`. It holds the N5 WIP uncommitted (same as `n5-carbon6-wip.patch`).
- Build: `bun install && bun run rust:build` from repo root. Cargo from `rust/` with `CARGO_TARGET_DIR=/home/ubuntu/.cache/cargo-target/wt-mu16 CARGO_PROFILE_DEV_DEBUG=line-tables-only`.
- Addon: `rust/target/addon/gbrain_engine.linux-x64-glibc.node`, md5 d4417dfed58720823693fad2d5cf0609 (N4 fix). Old addon (5744e7486f code) for revert-red: `/var/tmp/mu16/addon-5744.node`; pass `ADDON=` to arms.sh.
- `arms.sh <tag> <file> [sql embedded served config]`: logs at `/var/tmp/mu16/<tag>-<arm>.log`. The sql arm runs PGLite and PG17 together.
- PG17: `postgres://ubuntu:local-test-cluster@127.0.0.1:5432/gbrain_test` with `GBRAIN_TEST_ALLOW_DATABASE_URL=1`.
- Rules: never run cargo alongside a tally run; no full test.yml; never `git stash`, rebase or force push. Use `rustfmt --edition 2024 <files>` on touched files only; `cargo fmt` drift in relevance_mentions.rs, chronicle_events.rs, link_temporal.rs, writer_status.rs, belief_purge_ledger.rs comes from the base; leave it and name it in READY.

## Item status

### 1. N4 + CARBON-4: DONE, commit 41efed9b23
- Rust `pages.rs`: `resolve_stored_slug` removed. `add_tag_claimed`, `prune_frontmatter_tags`, `remove_tag`, `create_version_opts` read the slug verbatim. `normal_slug` is `pub(crate)`.
- Rust `chunks.rs`: `UpsertChunksOptions.exact_slug` (`exactSlug`). `upsert_chunks` writes the normal form unless set (SQL `validateSlug`). `delete_chunks` reads verbatim.
- Rust `link_queries.rs`: `publish` reads the origin verbatim (SQL `readPageSnapshot` `p.slug = $1`). No exact_slug there: CARBON-4 says exact_slug only where SQL normalizes. Name in READY: the TS member reads the snapshot first through `capitalRead`, so no TS parity case discriminates publish; the Rust test `a_derived_link_origin_is_read_by_its_slug_as_sent` does.
- TS `store-members/chunks.ts`: `exact = currentStoredSlug() === slug ? {exactSlug:true} : {}` spread into `upsertChunks`, the revision-catch `readPageSnapshot`, and (adjacent change, name in READY) the `sealChunks` snapshot read.
- `src/shadow/adapter-digests.generated.ts` regenerated.
- Tests: 8 Rust tests (`tests/stored_slug_writes.rs`), 2 parity cases in `test/engine-parity/slug-normalize.test.ts` (helpers `storeCapitalRow`, `outcome`).
- Revert-red: Rust 7 FAILED / 8 on old code (the held-row positive test passes, by design). TS on old addon: sql 20/0, embedded/served/config 18 pass 2 fail each (`addTag: "ok"`, `createVersion: "ok"`, chunks `[]`, tags `["added"]`, unscoped upsert landing on the capital row).
- Green: Rust stored_slug_writes 8/0, pages 31/0, link_queries 16/0, chunk_queries 5/0, embedding_catalog 5/0, slug_spellings 3/0, vectors 3/0, versions_privacy 6/0, versions_reason 2/0. Clippy `-p gbrain-store --all-targets -D warnings` rc=0. `bun run typecheck` rc=0. slug-normalize (with the N5 case too) sql/embedded/served/config 21/0 each; `test/rust-served-stored-slug-claim.serial.test.ts` 6/0.

### 2. N5 + CARBON-6: WIP, patch `n5-carbon6-wip.patch` (applies on 41efed9b23)
- Rust test `a_held_capital_page_key_is_not_a_stored_slug_scope_for_a_put`: passes now. TODO revert-red: restore the 8d96642879 fallback in `Store::put_page` (pages.rs ~1710): when `!exact_slug && slug != normal_slug(slug) && held_page_keys()` contains `(source, slug)`, set `exact_slug = Some(true)`. Test must fail.
- Parity case "a page key locked under the stored-slug scope is not a scope for a later put..." (seed 'seed-cap-locked', id '90091'). Green on 4 arms. TODO revert-red on the fallback addon (rebuild needed).
- `test/rust-served-stored-slug-claim.serial.test.ts`: `lock` option sends lockPageKeys under `withStoredSlug`; put stays unscoped. TODO: check it fails on the fallback addon; whether it can depends on N6 (owner handling of `stored_slug` on a lockPageKeys frame). If it cannot fail, rewrite or remove under item 5.
- Then commit as a separate N5 commit, ff only.

### 3. CARBON-3 + N3 + CARBON-7: NOT STARTED (analysis done)
- Rust `pages.rs`: `get_tags` (~2030), `get_tags_query` (~2050), `get_versions` (~2280) read the slug verbatim, always. Remove `exact_slug` from `TagsQuery` and `VersionsOptions` (1c added them). Keep `ReadScope.exact_slug` (trunk; used by `read_page_snapshot`).
- TS `store-members/tags.ts` (28-31), `versions.ts` (64-66): drop `currentStoredSlug` gating and unused import.
- CARBON-7, `store-members/pages.ts` putPage catch (~125): read the revision at the key the write addressed, `exactSlug ? slug : normalizeSlug(slug)`, with `exactSlug: true`. `currentRevision` must take an exact flag.
- Parity case plan: capital row 'Notes/Cap-Tags' via `storeCapitalRow` plus twin 'notes/cap-tags'; tag each, createVersion on the capital row. Unscoped getTags/getVersions by the capital slug return the capital row's data; twin its own. Scoped stale put in a transaction throws `PageRevisionConflictError` with currentRevision = capital row's; unscoped stale put reports the twin's. Return booleans.
- Sensitivity: `src/core/entities/evidence/people.ts:295` `exaQueryForPerson` calls `engine.getTags(company.slug, { sourceId })`; `sensitivityOf` at people.ts:220. Tests near `test/dedupe-auto-links.test.ts`, `test/dedupe-classes-evidence.test.ts`. Add: a capital-slug company with a sensitivity tag still blocks.

### 4. N1 + CARBON-1: NOT STARTED
- Reads never consult the claim. Closed allowlist of write members, each with its exact options slot (putPage: args[2] only, plain-record check). Claim runs inside the caller's MemberClaim and write grant. Unlisted members fail closed.
- Oracle-gone test on served env and config arms: same reply whether or not the page exists in the ungranted source.
- Code: `src/core/rust-engine/served/session-calls.ts` (`storedSlugClaimHolds` at the bottom, `runInTransaction`).

### 5. N6 + N7 + CARBON-8: NOT STARTED
- `fake.storedSlug` only when `claimed === true`.
- Each non-txn served or owner-ipc path: honour `stored_slug` with the claim check and include it in `replayHash` (`session.ts` ~386/~606), or refuse with `engine_capability_missing` and test the refusal. Name the choice per path in READY.
- lockPageKeys verifies every key or refuses.
- Remove the `owner-ipc/client.ts` (~395-400) emission if `owner-ipc/server.ts` never reads it.

### 6. Gates: NOT STARTED (for the whole 1c fix set)
- Affected cargo tests; `cargo clippy -p gbrain-store --all-targets -- -D warnings`.
- Targeted TS on 5 arms; `bun run typecheck`; `bun run check:regen-all`; `bun scripts/build-adapter-digests.ts` after any store-members change; maybe `bun test/engine-parity/coverage.ts --write`.
- Tallies via `rust-tally.ts` on the final addon; slug-normalize must be 0 fail on all 5 arms.
- Size vs 39bb3153b0.
- Fence gap (EMBER-mu-r12-fence): `CommitMeta::fence` is not written to the log record. Drop the fence clause, keep the named gap in the predicate doc, name it in READY. No format change.
- READY must carry: head SHA; finding->SHA map N1-N7 and CARBON-1..8 (so far: N4/CARBON-4 -> 41efed9b23); revert-red per finding; N7 choice per path; fence gap; tallies; size.

### 7. Unit B: NOT STARTED
- Plain-merge `vorflux/mu-slug-exact` into `vorflux/mu-unitB`, apply `n3-6-tests-wip.patch` (here), follow EMBER-mu-r11-C3-5 = A and r11 Step 2 rules (2K source-line gate -> DECISION).

## Files here
- `HANDOFF.md` (this file), `arms.sh`, `n5-carbon6-wip.patch`, `n3-6-tests-wip.patch`.
- Logs stay on the machine under `/var/tmp/mu16/`: `n4-red.log`, `n4-green.log`, `n4red-*.log`, `n4g-*.log`, `n4claim-embedded.log`, `clippy-n4.log`, `tc-n4.log`, `build-n4.log`.
