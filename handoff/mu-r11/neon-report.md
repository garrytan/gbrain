VERDICT: FAIL
Tag: EMBER-mu-1c-pair | Review target: `git diff 39bb3153b0 f1c7ce9be9` (`origin/vorflux/mu-slug-exact` at `f1c7ce9be90f6104b2ac90bc48ef5f4d323976b6`).

### (a) Can a hostile served client bypass `storedSlugClaimHolds`? (`served/session-calls.ts:422-433`)
Yes (MUST finding N1). `args.find(...)` at `session-calls.ts:426` reads `sourceId` from the first object arg after `args[0]`. For `putPage(slug, pageInput, opts)`, a hostile client puts `sourceId: 'default'` inside `args[1]` (`PageInput` has no `deny_unknown_fields` at `pages.rs:260`) while targeting `args[2] = { sourceId: 'team' }`. The claim checks `'default'` (live), passes, and `putPage` creates a new capital-slug row `'Notes/Cap'` in `'team'` (proven live on served env and config, even with `access: WORLD`).

| Attack vector | Outcome on `f1c7ce9be9` | Matches reference? |
|---|---|---|
| Another source: `args[2].sourceId='team'` only | Refused (stores `notes/cap`) | Yes |
| Another source: `args[1].sourceId='default'` + `args[2].sourceId='team'` | Allowed (creates `Notes/Cap` in `team`) | No (N1 MUST) |
| Source caller lacks grant for (member key on read member, `opts.sourceId` absent) | Narrowed: probes `'default'` without `withMemberClaim` (`session-calls.ts:428`) | No (reads outside grant) |
| Deleted page (`Notes/Gone`) | Refused (`deleted_at` check, `session-calls.ts:431`) | Yes |
| Private page / outside policy (`Notes/Secret`, `access: WORLD`) | Refused (`excludePrivate: true` applied in `pages.ts:35`) | Yes |
| Case-folded twin (`Notes/Twin` + `notes/twin` live; claim `NOTES/TWIN` vs `Notes/Twin`) | `NOTES/TWIN` refused (`notes/twin`); `Notes/Twin` allowed | Yes |
| Non-NFC / lookalike (`notes/cafe\u0301` vs NFC, `Notes/I`, `Unicode/\u0130`, `Full/\uff21`) | Unstored forms refused (`snapshot.page.slug === storedSlug`); exact stored forms allowed | Yes |
| `args[0]` not write target (e.g., `lockPageKeys([[key]])`, `updateSlug(old, new)`) | `lockPageKeys` refused (locks `notes/cap`, N7); `cbcall` still leaks unverified `stored_slug` (N6) | Partial |
| Race between claim read and write (two txns, B deletes before A commits) | Refused at commit by OCC (`The transaction lost its commit...`); same-txn delete before put refused | Yes (OCC catches cross-txn) |

### (b) Frame field optionality & no-field byte identity
- Optional: yes. Both `served/client.ts:470` and `owner-ipc/client.ts:400` omit `stored_slug` when `currentStoredSlug()` is `undefined`, and `session-calls.ts:153` omits it on `cbcall` when absent.
- No-field path: frames, replies, and stored rows are byte-identical for normal slugs; capital slugs previously refused (`engine_capability_missing`) and now serve the stored row (by design), except for byte-diffs in (d).
- Clients now sending `stored_slug` where they did not before: `served/client.ts:467-470` and `owner-ipc/client.ts:395-400` whenever `withStoredSlug` is active (including `persistence/consumer.ts:1177-1180`, which only added a comment but already calls `inStoredSlugScope`). `owner-ipc/server.ts` never reads `stored_slug`, and `served/session.ts` only reads it inside `frame.txn !== undefined` (line 386), silently dropping it on non-txn calls (`withStoredSlug('Notes/Cap', () => client.putPage(...))` writes `notes/cap`).

### (c) Removing `pages.rs` held-key fallback & judging `resolve_stored_slug`
- Removing the `8d96642879` `held_page_keys` fallback in `pages.rs` is safe for embedded and served/config arms; no caller relies on it (embedded uses `withStoredSlug` -> `exactSlug: true` at `store-members/pages.ts:122-123`; served uses verified `stored_slug` -> `withStoredSlug` at `session-calls.ts:247`).
- `resolve_stored_slug` (`pages.rs:600-605`) does NOT match SQL (MUST finding N4). It is an unscoped fallback to `normal_slug`: for `addTag`/`removeTag`/`pruneFrontmatterTags`/`createVersion`/`deleteChunks`, SQL matches `slug = $1` verbatim (never falls back to lowercase), whereas Rust mutates/deletes the lowercase twin when the capital spelling is absent. For `upsertChunks`, SQL runs `validateSlug(slug)` first (`engine-sql/chunks.ts:84`, normalizing unless `withStoredSlug`), whereas `chunks.rs:1452` uses `resolve_stored_slug` unscoped and writes to `'Notes/Cap'` instead of `'notes/cap'`.

### (d) Output byte-differences vs PGLite and Postgres 17 (all empirically verified)
- `getTags('Notes/Cap')` unscoped (`store-members/tags.ts:29`): SQL returns `["tag-cap"]`; Rust embedded & served return `["tag-lower"]`. Even scoped `withStoredSlug('Notes/Cap', () => client.getTags('Notes/Cap'))` returns `["tag-lower"]` on served (non-txn drop).
- `getVersions('Notes/Cap')` unscoped (`store-members/versions.ts:65`): SQL returns `["Notes/Cap"]`; Rust embedded & served return `["notes/cap"]` (and scoped non-txn served returns `["notes/cap"]`).
- `addTag('Notes/Lower-Only', 'sneaky')` / `createVersion('Notes/Lower-Only')` when only `notes/lower-only` exists (`pages.rs:2118,2256`): SQL throws `addTag failed: page "Notes/Lower-Only" (source=default) not found` / `createVersion failed: ...`; Rust succeeds and mutates/versions `notes/lower-only`.
- `removeTag` / `deleteChunks` on `'Notes/Lower-Only'` (`pages.rs:2199`, `chunks.rs:1600`): SQL no-ops; Rust removes tags and wipes chunks on `notes/lower-only`.
- `upsertChunks('Notes/Cap', ...)` unscoped when both exist (`chunks.rs:1452`): SQL writes to `notes/cap`; Rust writes to `Notes/Cap`.
- `putPage('Notes/Cap', ..., { expectedRevision: bad })` under `withStoredSlug` (`store-members/pages.ts:125`): SQL `RevisionConflictError` reports `Notes/Cap`'s revision; Rust calls `currentRevision(brain, slug.toLowerCase(), sourceId)` and reports `notes/cap`'s revision.
- `addTimelineEntry`, `getTimeline`, `putRawData`, `getRawData`: matched SQL on all tested cases.

### (e) `seed.rs` freshness narrowing (`956e302791`, `fd67a6fa8b`, `1278e4bee9`)
Incorrect (MUST finding N2). At `seed.rs:416-418`, `own_open.map(|open| record.origin.host_id == open.host_id).unwrap_or(record.origin.writer_id.is_empty())` drops the `writer_id.is_empty()` check whenever `own_open` is `Some` (always true in multi-user mode). A member write (`writer_id = "member:alice"`) on the same host touching an `open_time` key (`config:chunk_strategy`) is accepted as fresh (proven live via `cargo test`). When `own_open` is `None`, `.unwrap_or(...)` accepts any foreign host's empty-`writer_id` records. Also `seed.rs:399-401` blindly skips `commit_log::meta_key()` without checking `trimmed_through.is_none() && lineage.is_empty()`; retention can trim every log record (`commit_log.rs:28-31`) without logging the trim, so a store whose real writes were trimmed and hard-deleted counts as fresh and can be seeded over lost history.

### (f) Test strength & revert matrix
- Revert results across PGLite + PG17 + embedded (`pg+emb`), served env (`senv`), served config (`scfg`), and claim test (`claim`):
  - Revert `served/session.ts:386`: `pg+emb` 18/0, `senv` 17/1, `scfg` 17/1, `claim` 4/2 (catches regression).
  - Blind trust in `session-calls.ts:246`: `pg+emb`/`senv`/`scfg` 18/0, `claim` 4/2 (catches regression).
  - Revert `store-members/pages.ts:122`: `pg+emb` 17/1, `senv` 17/1, `scfg` 17/1, `claim` 4/2 (catches regression).
  - Revert `seed.rs` to `956e302791`: `cargo test` fails `a_committed_log_record_of_a_real_write_refuses_the_seed` and `a_put_then_hard_deleted_page_refuses_the_seed`; revert to `39bb3153b0` fails `a_fresh_commit_log_store_...`.
  - Revert `cbcall` (`session-calls.ts:150-153`, `served/client.ts:332-336`) + `owner-ipc/client.ts:395-400`: ALL arms 18/0, `claim` 6/0 (unguarded).
  - Revert `store-members/tags.ts:29` + `versions.ts:65`: ALL arms 18/0, `claim` 6/0 (unguarded).
- Test that cannot fail (MUST finding N5): `test/rust-served-stored-slug-claim.serial.test.ts:137-143` (`locked existing key`, `locked new key`) claims to fail if a server reads a held lock as a claim, but cannot fail on restoring `8d96642879` `pages.rs` because served `lockPageKeys` normalizes before locking.
- Concrete test that DOES prove the `pages.rs` fallback removal: a `gbrain-store` unit test calling `begin_transaction(false)` -> `hold_page_keys([PageKeyHint { source_id: "default", slug: "Notes/Cap", incarnation: None }], false)` -> `put_page("Notes/Cap", &input, &PutPageOptions::default())` and asserting `out["slug"] == "notes/cap"`. Verified: PASSES at `f1c7ce9be9`, FAILS (`left: "Notes/Cap"`) with `8d96642879` `pages.rs` restored.

### Findings
1. **N1 [MUST]** `src/core/rust-engine/served/session-calls.ts:426` — `args.find` picks `sourceId` from `args[1]` (`PageInput`), letting a hostile served client create a capital-slug row in another source (`team`) by citing a page in `default`. Fix: inspect the member's exact options parameter slot (e.g. `args[2]` for `putPage`) from a closed member allowlist, and apply `withMemberClaim` / grant source checks inside `storedSlugClaimHolds`.
2. **N2 [MUST]** `rust/crates/gbrain-store/src/seed.rs:399-401,416-422` — `own_open.map(...).unwrap_or(writer_id.is_empty())` skips `writer_id.is_empty()` in multi-user mode (member write passes as fresh) and skips `host_id` when `own_open` is `None`; `meta_key()` is skipped without checking `trimmed_through.is_none() && lineage.is_empty()`. Fix: require `record.origin.writer_id.is_empty() && own_open.is_some_and(|open| record.origin.host_id == open.host_id)` and decode `LogMeta` to reject non-empty `lineage` or `Some` `trimmed_through`.
3. **N3 [MUST]** `src/core/rust-engine/store-members/tags.ts:29-31`, `versions.ts:65-66`, `pages.ts:125` — `getTags`/`getVersions` gate `exactSlug` on `currentStoredSlug()`, returning the lowercase twin's tags/versions on unscoped reads and non-txn served calls; `pages.ts:125` reads `currentRevision` with `slug.toLowerCase()`, returning the wrong revision on conflict. Fix: always pass `exactSlug: true` in `getTags`/`getVersions` to match SQL verbatim `WHERE slug = $1`, and pass `exactSlug ? slug : slug.toLowerCase()` with `{ exactSlug }` to `currentRevision`.
4. **N4 [MUST]** `rust/crates/gbrain-store/src/pages.rs:600-605,2118,2170,2199,2256`, `chunks.rs:1452,1600`, `link_queries.rs:693` — `resolve_stored_slug` falls back to `normal_slug` (mutating/deleting `notes/lower-only` where SQL throws not-found or no-ops on `addTag`/`removeTag`/`pruneFrontmatterTags`/`createVersion`/`deleteChunks`) and ignores scope in `upsertChunks` (writing `Notes/Cap` where unscoped SQL writes `notes/cap`). Fix: match `slug` verbatim in the first five methods; pass scope-gated `exact_slug` (like `PutPageOptions`) into `upsert_chunks` and `publish`.
5. **N5 [MUST]** `test/rust-served-stored-slug-claim.serial.test.ts:137-143` — `locked existing key` / `locked new key` cannot fail when the `8d96642879` `pages.rs` held-key fallback is restored (contradicting header lines 13-16); `cbcall`, `owner-ipc/client.ts`, and `tags.ts`/`versions.ts` hunks also have zero failing tests on revert. Fix: add the `gbrain-store` `hold_page_keys` + unscoped `put_page` unit test above, plus parity/claim tests for `getTags`, `getVersions`, `addTag`-miss, `upsertChunks`, `putPage` conflict, `cbcall`, and non-txn served calls.
6. **N6 [NOTE]** `src/core/rust-engine/served/session-calls.ts:150-153,227-229` — `fake.storedSlug` is set before `storedSlugClaimHolds` runs and never cleared on `claimed === false`, forwarding unverified `stored_slug` on `cbcall`. Fix: expose `stored_slug` on `cbcall` only when `claimed === true`.
7. **N7 [NOTE]** `src/core/rust-engine/served/session.ts:375-388,606-609`, `owner-ipc/client.ts:395-400` — non-txn served calls and v2 `owner-ipc` calls silently drop `stored_slug`, `replayHash` omits it, and `lockPageKeys` in a served txn locks `notes/cap` instead of `Notes/Cap` because `args[0]` is an array. Fix: either handle `stored_slug` on non-txn calls, `replayHash`, and `lockPageKeys` (verifying each key), or remove dead `owner-ipc/client.ts` emission and document the txn-only scope.

### Commands run & environment
- Built addon (`CARGO_TARGET_DIR=/home/ubuntu/.cache/cargo-target/gemini-neon-mu-1c`, scratch worktree `/var/tmp/mu-1c-neon-wt`, `/code` untouched): `cargo build --release -p gbrain-napi --target x86_64-unknown-linux-gnu` -> md5 `52d6463793795da34851d53184e7828f`.
- Started PostgreSQL 17.10 + pgvector 0.8.2 (`gbrain_test`); ran `slug-normalize.test.ts` on PGLite+PG17+embedded (18/0, 9 equal / 9 stopped), served env (18/0), served config (18/0); `rust-served-stored-slug-claim.serial.test.ts` (6/0); `cargo test -p gbrain-store --lib seed` (380/0).
- Ran live attack & byte-diff probe scripts across PGLite, PG17, Rust embedded, served env/config, plus hunk-revert matrix and temporary Rust probes (worktree cleaned up after).
- Could not run: full `cargo test -p gbrain-store --lib` (1961 tests), `clippy`, `typecheck`, `check:regen-all`, `check-master-preserved` (not run; focused time on neon priorities, PG17, live probes, and revert verification).
- Model: `gemini-4-neon` (Gemini NEON reviewer).
