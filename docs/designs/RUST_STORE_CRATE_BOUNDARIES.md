# Rust store crate boundaries: the gbrain-store split plan

Status: **plan, not built.** The owner approved it on Dec 5, 2026: the physical split of
`rust/crates/gbrain-store` waits until the Rust engine work branch (`rust-engine/main`) is on
master. Until then, nothing moves. A CI check
(`rust/scripts/check-store-boundaries.mjs`) stops new imports across the boundaries below, so
the split does not grow while it waits.

Every number here was measured on `origin/rust-engine/main` at `d840700ca2` (Dec 5, 2026,
2:29 PM PST) unless a row is marked otherwise. The branch tree and master had the same 151
top-level store modules then; the multi-user trunk merge added 18 more, and both maps and the
counts in sections 4 and 7's Appendix A were regenerated on this branch (Dec 7, 2026) from the
merged tree with the check's own `--allowlist` and `--edges` dumps.

## 1. Why split, and why wait

`gbrain-store` is one crate of 537 files and about 288,000 lines. One crate means one
compile unit: a one-line change in the job queue recompiles the keyword index, and nothing
stops a page read from reaching into the repair scans. Domain crates give faster incremental
builds and boundaries the compiler enforces.

The split waits because about a dozen PRs bring `rust-engine/main` to master over the next
ten days. Moving 537 files under them would turn each one into a conflict. The check below
holds the line without moving any file.

## 2. The domains

Eight domain crates. `gbrain-store` stays as a thin facade crate on top that keeps today's
public API (`Store`, `OpenOptions`, the re-exports and the `test-probes` feature), so
`gbrain-napi`, its only Rust dependent, does not change.

| Domain | Crate | Lines today | May import |
|---|---|---:|---|
| core | `gbrain-store-core` | 12,188 | nothing in the store |
| pages | `gbrain-store-pages` | 35,755 | core |
| access | `gbrain-store-access` | 27,248 | core, pages |
| links | `gbrain-store-links` | 15,012 | core, pages, access |
| search | `gbrain-store-search` | 33,927 | core, pages, access |
| facts | `gbrain-store-facts` | 61,942 | core, pages, access, links, search |
| sync | `gbrain-store-sync` | 25,440 | core, pages, access, links, search, facts |
| ops | `gbrain-store-ops` | 74,437 | every domain |

"May import" is transitive and is the target, not today's state (section 4). Every crate may
import `core`; that is why the check never flags an import into `core`.

### 2.1 What each domain owns

The machine-readable copy is `rust/scripts/store-boundaries/domains.tsv`. A new top-level
module needs a row there; the check fails until it has one.

| Domain | Owns | Modules |
|---|---|---|
| core | The storage substrate: the `Kv` trait and its redb, fjall and OCC backends, key layout and keyspace catalog, errors, time and ids (`Env`), store format, jsonb helpers, transactions, the write journal, config, snapshots, verify, and the three page hooks. After the split it also holds `StoreCore` (below). | `(root)`, `call_context`, `clock_floor`, `commit_log`, `commit_profile`, `config`, `counter_op`, `diverged_tail`, `env`, `error`, `fence`, `fingerprint_fixture`, `fjall_kv`, `follower`, `format`, `journal`, `jsonb_exact`, `jsonb`, `keyed_index`, `keys`, `keyspaces`, `kv`, `leases`, `lock_skips`, `occ_kv`, `open_writes`, `page_columns`, `page_index`, `page_projection`, `primary`, `redb_kv`, `relations`, `replica`, `snapshot`, `swap_fence`, `takeover`, `test_support`, `transactions`, `verify`, `write_origin`, `write_watch` |
| pages | Pages and the sources they live in: page records, segmented bodies, aliases and renames, versions and withdrawals, raw files, derived generations, extraction state, salience, the page write guards, list reads, and the delete cascade lists. | `alias_fanout_reads`, `aliases`, `cascade`, `cycle_window`, `derivation_walks`, `extract_bookkeeping`, `extraction`, `field_usage`, `generations`, `label_door`, `large_page`, `list_reads`, `meeting_pages`, `moved_page_reads`, `page_body`, `page_extraction_state`, `page_mutation_reads`, `page_ops`, `page_withdrawals`, `pages`, `purge_version_bodies`, `raw_files`, `reason_tombstones`, `salience`, `schema_detect`, `slug_spelling_repair`, `slug_spellings`, `source_cr_mode`, `sources`, `version_prune`, `write_guards`, `write_misc` |
| access | Who may read and write: trust tiers and write provenance, the write gate, access rules, policies and members, owner-only sources and marks, guest data, the secret store, shared skills, and write receipts and attribution. | `access_derive`, `access_flag`, `access_key_split`, `access_member_links`, `access_members`, `access_migrations`, `access_policy`, `access_read_log`, `access_record`, `access_rules`, `federation_exposure`, `guest_marks`, `guest_promotions`, `guest_sources`, `owner_only_marks`, `owner_only`, `page_visibility`, `read_shared`, `scope`, `secret_store`, `shared_skill_catalog`, `shared_skill_members`, `shared_skill_publication`, `trust`, `write_attribution`, `write_receipt`, `write_scope`, `write_trust` |
| links | The graph: links and graph reads, derived links, edge proposals, code edges, mentions, entity identities and identity reviews, wanted links. | `code_edges`, `edge_proposals`, `entity_identities`, `file_claims`, `identity_auto`, `identity_reviews`, `link_queries`, `link_slug_reads`, `links`, `mention_state`, `remote_links`, `wanted_links` |
| search | Retrieval: chunks, the keyword index and postings, embeddings and the embedding ledger, vector search, retrieval feedback. | `chunk_queries`, `chunks`, `embedding_catalog`, `embedding_install`, `embeddings`, `keyword`, `legacy_postings`, `page_embedding_budget`, `retrieval_feedback`, `search`, `vectors` |
| facts | Memory over time: facts and their supersession chains, takes, timeline and the Life Chronicle reads, the chronicle ledger, dream state, contradictions, ontology, sessions, and the remember and forget reads. | `chronicle_ledger`, `chronicle_reads`, `chronicle_state`, `concept_rebuild`, `contradictions`, `dream_config`, `dream_reads`, `dream`, `drift_conflicts`, `facts`, `handover_reads`, `memory_mutation_reads`, `ontology`, `question_reads`, `session_state`, `tail_reads`, `takes`, `timeline_queries`, `timeline` |
| sync | Bringing data in: the shadow seed from another engine, page import, restore safety, engine migration, the Git-gap census, content setup. | `content_setup`, `engine_migration`, `git_gap_census`, `import_members`, `restore`, `seed`, `synopsis_tier` |
| ops | Running the brain: the persistence coordinator tables, the job queue, the repair scans, telemetry, chat usage and budgets, stats, eval capture and harness reads, and the typed CLI reads. | `budget_ledger`, `chat_usage`, `cli_reads`, `consumers`, `eval_capture`, `eval_harness_catalog`, `eval_harness_reads`, `jobs`, `persistence`, `repair_attribution`, `repair_failed_writes`, `repair_fence_scans`, `repair_plan_scans`, `repair_scans`, `repair_secret_spans`, `repair_twin_merge`, `repair_versions`, `stats`, `telemetry`, `volunteer_events` |

Three modules are larger than some domains and split by submodule during their domain's
step: `cli_reads` (typed CLI reads, 13,000 lines; each read moves to the domain it reads),
`seed` (shadow seed, 21,800 lines; per-relation importers stay in sync, shared row codecs
move to their owners) and `persistence` (33,800 lines).

## 3. Dependency map

The target graph, drawn as its transitive reduction (an arrow means "depends on", and
depending on a crate includes what it depends on):

```mermaid
graph TD
  napi[gbrain-napi] --> facade[gbrain-store facade]
  facade --> ops[gbrain-store-ops]
  ops --> sync[gbrain-store-sync]
  sync --> facts[gbrain-store-facts]
  facts --> links[gbrain-store-links]
  facts --> search[gbrain-store-search]
  links --> access[gbrain-store-access]
  search --> access
  access --> pages[gbrain-store-pages]
  pages --> core[gbrain-store-core]
```

`links` and `search` are peers: neither may import the other.

## 4. Today's cross-domain imports

Today the store is one dense graph: every pair of domains imports in both directions. The
allowlist (`rust/scripts/store-boundaries/allowlist.tsv`) records **687 module pairs** with
**3,462 import sites**. Counts of module pairs per domain pair (row imports column; **bold**
means against the target order):

| From \ to | pages | access | links | search | facts | sync | ops |
|---|---|---|---|---|---|---|---|
| core | **22** | **11** | **2** | **10** | **1** | **2** | **6** |
| pages | · | **33** | **21** | **20** | **30** | **2** | **20** |
| access | 35 | · | **7** | **3** | **22** | **2** | **18** |
| links | 27 | 1 | · | **5** | **13** | **1** | **6** |
| search | 29 | 5 | **3** | · | **10** | **1** | **1** |
| facts | 44 | 31 | 16 | 9 | · | **1** | **21** |
| sync | 23 | 14 | 6 | 8 | 8 | · | **11** |
| ops | 51 | 16 | 20 | 11 | 27 | 1 | · |

| Kind | Module pairs | Import sites | Lands in |
|---|---:|---:|---|
| Allowed direction | 382 | 2,269 | A crate dependency (`dep`), or a dev-dependency when only tests use it (`dev-dep`). |
| Against the order, the importer is in `core` | 42 | 147 | The facade (wiring): `Store::open` and the hook lists are built where every domain is visible. |
| Against the order, only types or constants imported | 18 | 38 | `core`: the type moves down so both sides can see it. |
| Against the order, only pure Postgres-semantics helpers (and types) imported | 26 | 43 | `core`: the helper moves down (`cli_reads::pg_text`, `pg_jsonb`, `pg_case`, `timeline_queries::timestamptz_text`, `jsonb_field_text`, `dream::int4`, `jsonb_check`, `facts::like`). |
| Against the order, other functions imported | 191 | 801 | The facade (the call moves up), or a hook trait in `core` that the higher crate implements and the facade registers. |
| Against the order, tests only | 28 | 73 | The facade crate's tests, which see every domain. |

Appendix A lists every pair with the crate it lands in.

### 4.1 The patterns behind the back edges

Most of the 300 pairs against the order follow four patterns. The split step for a domain
fixes the pattern once rather than pair by pair.

- **Delete cascade.** `cascade` names every family a page or source delete removes, so it
  imports almost every domain. It becomes a hook list in `core` (`trait PageRemoval`), filled
  by each domain crate and registered by the facade at open.
- **Write stamping.** `pages`, `aliases` and `page_ops` call `trust`, `write_trust`,
  `write_receipt`, `owner_only_marks` and `guest_sources` inside a page write. The facade's
  `put_page` runs the page write and the stamps in one transaction; the shared record types
  (`TrustTier`, `TrustPolicy`, `ActorColumns`) move to `core`.
- **Privacy reads.** `facts` holds `PrivacyPolicy`, `page_hidden`, `OwnerOnlyCache` and the
  `facts::privacy` module, which pages, links and search all read. They move to `access`, so
  these edges become allowed ones (`facts` and the others may import `access`; `pages`
  callers move up to the facade).
- **Postgres text helpers.** `cli_reads::pg_text` (Postgres `lower()`, `->>`, `timestamptz::text`
  and match rules) is imported at 94 sites across every domain, and a few more pure helpers
  live in `timeline_queries`, `dream` and `facts`. They have no `Store` access and move to
  `core`. The rest of `cli_reads` (in `ops`) splits by read: each typed read moves to the
  domain it reads.

### 4.2 What the check cannot see

The check reads imports: `use` lines and `crate::`, `super::` and `self::` paths, including
paths inside attribute strings such as `#[serde(deserialize_with = "crate::jsonb::...")]`.
It does not see:

- **Calls to `Store` methods.** Every domain adds methods to `Store` through `impl Store`
  blocks (407 blocks in 382 files, about 2,500 methods). A call such as `self.put_page(...)`
  in `facts` is a dependency on `pages` with no import. A name match finds about 900 such
  call sites across domains in 210 module pairs, many in tests. The split surfaces them as
  compile errors, and section 5 says where they go.
- **Imports inside a module pair already on the allowlist.** The check works on module
  pairs, not items, so a new item imported along an existing pair passes. This keeps the
  Rust engine PRs green; a finer check would fail them.
- **Macro-generated paths** other than `$crate`, which is skipped.

## 5. Keeping `impl Store` working

Rust allows inherent methods on a type only in the crate that defines it. Today 382 files
add methods to `Store`; after the split that is a compile error. The plan:

1. `core` defines `StoreCore`: the fields every domain uses (`kv`, `env`, `info`, `bound`,
   `dir`, `writes`, the open flags) and a typed extension slot for domain state, filled once
   at open. Domain state that `Store` holds today moves there: the vector cache (`search`),
   the keyword builder and prefold hint (`search`), and the write trust context slot
   (`access`).
2. Each domain crate turns its `impl Store` blocks into one extension trait implemented for
   `StoreCore`, for example `pub trait PageStore { fn put_page(&self, ...) }` in
   `gbrain-store-pages`. A trait impl on a foreign type is legal in the crate that defines
   the trait.
3. The facade's `Store` wraps `StoreCore` (`Deref`) and its prelude re-exports every
   extension trait, so `store.put_page(...)` keeps compiling in `gbrain-napi` with one added
   `use gbrain_store::prelude::*;`.
4. A method that crosses domains against the order (a page write that stamps trust) moves to
   the facade as an inherent method on `Store`.
5. `pub(crate)` items used across domains become `pub` in a `#[doc(hidden)] pub mod
   internal` of their crate, so the public API does not grow by accident.

## 6. Split order

The split starts with **the first PR after `rust-engine/main` is on master**, that is after
Rust part 9 lands, expected between Dec 11 and Dec 16, 2026. Then one PR per crate, bottom
up, because an extracted crate cannot depend on `gbrain-store`:

| Step | Crate | Before it moves, cut the pairs against the order that leave it |
|---:|---|---:|
| 1 | `gbrain-store-core` (with `StoreCore` and the hook traits) | 50 |
| 2 | `gbrain-store-pages` | 126 |
| 3 | `gbrain-store-access` | 51 |
| 4 | `gbrain-store-links` and `gbrain-store-search` (independent, either order) | 25 and 15 |
| 5 | `gbrain-store-facts` | 22 |
| 6 | `gbrain-store-sync` | 11 |
| 7 | `gbrain-store-ops`; `gbrain-store` is now only the facade | 0 |

Each step changes no behaviour: the Rust unit tests, the engine parity suite and the CLI
parity test stay green, and the step deletes the allowlist rows its crate no longer needs.
Once a domain is its own crate, Cargo enforces its boundary, and the check covers only what
is still in `gbrain-store`. After step 7 the check retires.

## 7. The check

`rust/scripts/check-store-boundaries.mjs` runs first in the `checks` job of
`.github/workflows/rust-engine.yml`, the path-filtered Rust workflow, in under a second with
the runner's Node and no Rust toolchain. It:

1. reads every `.rs` file of `rust/crates/gbrain-store/src`, blanks comments, strings and
   char literals, and finds each import and the top-level module it comes from (inline
   `mod` blocks, `#[path]`, `#[cfg(test)]`, bare paths and renamed re-exports in `lib.rs`, and
   `r#` identifiers are followed; names a glob re-export brings in are not tracked);
2. maps both ends to domains with `domains.tsv`;
3. fails on a cross-domain import whose module pair is not in `allowlist.tsv`, and on a
   top-level module with no domain. The failure names the file, line, item and both
   domains.

`--self-test` runs the fixtures under `rust/scripts/store-boundaries/fixtures`: `good` must
pass, and each `bad-*` fixture must fail with exactly the findings in its `EXPECTED` file
(a new `use`, a path in a `for` loop inside an inline module, a serde attribute string, a
module with no domain). `test/rust-engine-store-boundaries.test.ts` runs the same fixtures
plus a fail-first case: a new cross-domain import fails, and adding its pair to the
allowlist makes it pass.

**Why the allowlist is a union.** It is built from the `rust-engine/main` head, not master,
so the PRs that bring that branch to master pass with no edits. Master also has a little
store code the branch head does not (one pair: `keyed_index` → `page_body`, marked † in
Appendix A), so the allowlist is the union of both trees. Regenerate it with:

```bash
node rust/scripts/check-store-boundaries.mjs --root <tree> --allowlist
```

on each tree (a directory holding `rust/crates/gbrain-store` and
`rust/scripts/store-boundaries/*.tsv`), then sort and merge the outputs. The check prints a
note, not a failure, for allowlist rows no import uses, so a PR that removes an import never
fails.

**Adding a pair.** If a change needs a new cross-domain import, first try to move the code
into the domain that owns it or take the item from `core`. If the plan agrees with the new
edge, add the pair to `allowlist.tsv` and its row to Appendix A in the same PR.

## Appendix A: every cross-domain import today

One row per module pair. "Sites" counts import sites; "(test)" means only test code
imports it; † marks a pair found only on master (`origin/master` at `29663f434c`). "Lands
in" says where the import goes after the split: `dep A → B` is a crate dependency,
`dev-dep` a test-only dependency, `facade` the `gbrain-store` facade crate, `core` the
`gbrain-store-core` crate. Regenerated on this branch after the multi-user trunk merge: 18
top-level modules joined `domains.tsv` and 7 module pairs joined the allowlist.

### core → pages (22 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `(root)` | `page_body` | 3False | page_body::purge_record::backfill_source_index, page_body::purge_record::judge_at_open | facade (wiring) |
| `(root)` | `sources` | 1False | sources::seed_default_source | facade (wiring) |
| `journal` | `pages` | 6False | pages::PageInput, pages::PutPageOptions, pages::put_page_counting, pages::read_page, +2 | facade (wiring) |
| `journal` | `sources` | 2False | sources::DEFAULT_SOURCE, sources::require_source | facade (wiring) |
| `jsonb` | `pages` | 3 (test)False | pages::PageInput, pages::PutPageOptions, pages::ReadScope | facade tests |
| `keyed_index` | `alias_fanout_reads` | 1 (test)False | alias_fanout_reads::TitleQuery | facade tests |
| `keyed_index` | `page_body` | 10True | page_body::MANIFEST, page_body::STAGING_TEXT, page_body::from_hex | facade (wiring) |
| `keyed_index` | `page_ops` | 1 (test)False | page_ops::DuplicateQuery | facade tests |
| `keyed_index` | `pages` | 14False | pages::PageFilters, pages::PageInput, pages::PageRecord, pages::PutPageOptions, +3 | facade (wiring) |
| `keyed_index` | `sources` | 1 (test)False | sources::SourceInput | facade tests |
| `page_columns` | `aliases` | 1False | aliases::page_columns | facade (wiring) |
| `page_columns` | `extraction` | 1False | extraction::page_columns | facade (wiring) |
| `page_columns` | `page_body` | 1False | page_body::page_columns | facade (wiring) |
| `page_columns` | `pages` | 5False | pages::PageFilters, pages::PageInput, pages::PageRecord, pages::PutPageOptions, +1 | facade (wiring) |
| `page_columns` | `salience` | 1False | salience::page_columns | facade (wiring) |
| `page_index` | `page_ops` | 1False | page_ops::reindex_page | facade (wiring) |
| `page_index` | `pages` | 5False | pages::PageInput, pages::PageRecord, pages::PutPageOptions, pages::read_page, +1 | facade (wiring) |
| `page_projection` | `pages` | 3False | pages::PageInput, pages::PageRecord, pages::PutPageOptions | facade (wiring) |
| `primary` | `page_body` | 2 (test)False | page_body::purge_record::repair_done_key | facade tests |
| `swap_fence` | `pages` | 2 (test)False | pages::PageInput, pages::PutPageOptions | facade tests |
| `transactions` | `pages` | 29 (test)False | pages::PageInput, pages::next_id | facade tests |
| `transactions` | `sources` | 1False | sources | facade (wiring) |

### core → access (11 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `(root)` | `access_flag` | 5False | access_flag::AssumedFlagRead::wrap, access_flag::FlaggingWriter, access_flag::record_scan_done, access_flag::scan_at_open, +1 | facade (wiring) |
| `(root)` | `access_key_split` | 1False | access_key_split::split_token_secret_from_member_links | facade (wiring) |
| `(root)` | `owner_only_marks` | 8False | owner_only_marks::AssumedHeldRead::wrap, owner_only_marks::DroppedMirrorRead::wrap, owner_only_marks::NATIVE_VERSION, owner_only_marks::check_mirror_at_open, +3 | facade (wiring) |
| `(root)` | `shared_skill_members` | 1False | shared_skill_members::seed_state | facade (wiring) |
| `(root)` | `trust` | 4False | trust::WriteTrust | facade (wiring) |
| `(root)` | `write_scope` | 2False | write_scope::ScopeGuardWriter::new, write_scope::WriteScope | facade (wiring) |
| `(root)` | `write_trust` | 6False | write_trust::WriteContextSlot, write_trust::WriteContextSlot::default, write_trust::stamp_context::open | facade (wiring) |
| `config` | `access_flag` | 3False | access_flag::RESTRICTIONS_PRESENT_KEY, access_flag::assumed_config | facade (wiring) |
| `page_columns` | `trust` | 1False | trust::page_columns | facade (wiring) |
| `transactions` | `access_members` | 1 (test)False | access_members::AccessMemberInsert | facade tests |
| `transactions` | `scope` | 3False | scope::OWNER_MEMBER_KEY, scope::Scope | facade (wiring) |

### core → links (2 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `keyed_index` | `link_queries` | 7False | link_queries::ApplyTemporalInput, link_queries::CoverageScope, link_queries::GraphScope, link_queries::KeysForOriginInput, +3 | facade (wiring) |
| `keyed_index` | `links` | 2 (test)False | links::AddLinkOptions, links::RemoveLinkOptions | facade tests |

### core → search (10 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `(root)` | `chunks` | 1False | chunks::fold_format_1_stats | facade (wiring) |
| `(root)` | `keyword` | 27False | keyword::Builder, keyword::Builder::start, keyword::IndexingWriter::new, keyword::KeywordIndexReport, +16 | facade (wiring) |
| `(root)` | `legacy_postings` | 2False | legacy_postings::DROPPED_AT_FORMAT, legacy_postings::delete_all | facade (wiring) |
| `(root)` | `vectors` | 4False | vectors::VectorCache, vectors::VectorCache::default | facade (wiring) |
| `journal` | `chunks` | 1False | chunks::read_chunks | facade (wiring) |
| `keyed_index` | `chunks` | 2 (test)False | chunks::ChunkInput, chunks::UpsertChunksOptions | facade tests |
| `keyed_index` | `embeddings` | 5False | embeddings::bump_generation, embeddings::has_chunk_vector, embeddings::is_generation_key | facade (wiring) |
| `keyed_index` | `keyword` | 2False | keyword::pg_lower | facade (wiring) |
| `page_index` | `keyword` | 1False | keyword::reindex_page | facade (wiring) |
| `verify` | `keyword` | 1False | keyword | facade (wiring) |

### core → facts (1 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `(root)` | `facts` | 1False | facts::key_split::split_take_purges_from_loop_mutes | facade (wiring) |

### core → sync (2 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `(root)` | `seed` | 6False | seed::MANIFEST, seed::RESEED_STEPS, seed::carry_over_format_5, seed::mark_seeded_at_open, +1 | facade (wiring) |
| `snapshot` | `seed` | 5False | seed::DigestInput, seed::MANIFEST, seed::SeedManifest, seed::SeedRow, +1 | facade (wiring) |

### core → ops (6 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `(root)` | `persistence` | 1False | persistence::projection_queue::compact_format_2_jobs | facade (wiring) |
| `fingerprint_fixture` | `cli_reads` | 2 (test)False | cli_reads::pg_text::is_pg_space, cli_reads::pg_text::lower_char | facade tests |
| `journal` | `persistence` | 2False | persistence::fill_request_columns, persistence::guard_deferred_transition | facade (wiring) |
| `jsonb_exact` | `cli_reads` | 7False | cli_reads::pg_jsonb::Jsonb, cli_reads::pg_jsonb::self, cli_reads::pg_text::fm_text, cli_reads::pg_text::jsonb_map_text, +2 | facade (wiring) |
| `page_projection` | `persistence` | 1False | persistence::queue_page_projection | facade (wiring) |
| `transactions` | `jobs` | 3 (test)False | jobs::CredentialBinding, jobs::CredentialKind::Token, jobs::TokenInsert | facade tests |

### pages → access (33 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `aliases` | `trust` | 3False | trust::TrustPolicy, trust::TrustTable, trust::TrustTier | core (type moves down) |
| `aliases` | `write_trust` | 1False | write_trust::stamp_context::open | facade (call moves up) |
| `cascade` | `guest_marks` | 1False | guest_marks::remove_page_rows | facade (call moves up) |
| `cascade` | `guest_promotions` | 1False | guest_promotions::remove_page_rows | facade (call moves up) |
| `cascade` | `guest_sources` | 3False | guest_sources::read_guest_row, guest_sources::remove_source_rows, guest_sources::source_is_guest | facade (call moves up) |
| `cascade` | `secret_store` | 5False | secret_store::SecretEntryInsert, secret_store::SecretOccurrenceInsert, secret_store::remove_page_rows, secret_store::remove_source_rows, +1 | facade (call moves up) |
| `cascade` | `trust` | 4False | trust::WriteTrust, trust::WriteTrust::default, trust::label_guards::remove_page_rows, trust::remove_source_rows | facade (call moves up) |
| `extraction` | `guest_sources` | 1False | guest_sources::source_is_guest | facade (call moves up) |
| `generations` | `access_flag` | 1 (test)False | access_flag::RESTRICTIONS_PRESENT_KEY | facade tests |
| `label_door` | `trust` | 4False | trust::TrustTier::parse, trust::label_guards::LabelGuardRecord, trust::label_guards::self, trust::proposals::lower_page_prior_tiers | facade (call moves up) |
| `list_reads` | `owner_only` | 2False | owner_only::OwnerOnlyForm, owner_only::OwnerOnlySources | core (type moves down) |
| `list_reads` | `trust` | 7False | trust::belief_events::EVENT, trust::belief_events::EVENTS, trust::belief_events::EventRecord, trust::belief_events::part_key, +3 | facade (call moves up) |
| `page_body` | `trust` | 1False | trust::tier_reads::all_versions | facade (call moves up) |
| `page_mutation_reads` | `access_rules` | 2False | access_rules::AccessRuleRecord, access_rules::folder_rules | facade (call moves up) |
| `page_mutation_reads` | `owner_only` | 1False | owner_only::OwnerOnlySources | core (type moves down) |
| `page_ops` | `secret_store` | 3False | secret_store::page_occurrence_ids, secret_store::purge_for_deleted_pages | facade (call moves up) |
| `page_ops` | `trust` | 4False | trust::TrustPolicy, trust::TrustTier, trust::write_gate::delete_slug_holds | facade (call moves up) |
| `page_withdrawals` | `trust` | 1False | trust::withdrawals::under_subject | facade (call moves up) |
| `pages` | `access_flag` | 1False | access_flag::mark_restricted | facade (call moves up) |
| `pages` | `guest_sources` | 4False | guest_sources::GuardOp, guest_sources::cap_at, guest_sources::guard_page | facade (call moves up) |
| `pages` | `owner_only_marks` | 1False | owner_only_marks::mark_before_delete | facade (call moves up) |
| `pages` | `trust` | 27False | trust::OriginStamp, trust::StampRow, trust::TrustTable, trust::TrustTier, +6 | facade (call moves up) |
| `pages` | `write_receipt` | 4False | write_receipt::ActorColumns, write_receipt::RevisionReceipt, write_receipt::VersionReceipt, write_receipt::stamp_revision | facade (call moves up) |
| `pages` | `write_scope` | 1False | write_scope::grant::page_upsert | facade (call moves up) |
| `pages` | `write_trust` | 4False | write_trust::stamp_context::current | facade (call moves up) |
| `salience` | `trust` | 2False | trust::TrustPolicy, trust::TrustTier | core (type moves down) |
| `sources` | `guest_sources` | 1False | guest_sources::refuse_local_path_on_guest | facade (call moves up) |
| `sources` | `owner_only` | 5False | owner_only::owner_only_config | facade (call moves up) |
| `sources` | `owner_only_marks` | 8False | owner_only_marks::held, owner_only_marks::hold | facade (call moves up) |
| `sources` | `trust` | 2False | trust::write_gate::remove_source_holds | facade (call moves up) |
| `write_misc` | `guest_sources` | 1False | guest_sources::refuse_local_path_on_guest | facade (call moves up) |
| `write_misc` | `owner_only` | 1False | owner_only::owner_only_config | facade (call moves up) |
| `write_misc` | `owner_only_marks` | 1False | owner_only_marks::hold | facade (call moves up) |

### pages → links (21 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `cascade` | `code_edges` | 3False | code_edges::remove_chunk_rows, code_edges::remove_page_rows, code_edges::remove_source_rows | facade (call moves up) |
| `cascade` | `edge_proposals` | 1False | edge_proposals::remove_page_rows | facade (call moves up) |
| `cascade` | `entity_identities` | 1False | entity_identities::remove_page_rows | facade (call moves up) |
| `cascade` | `link_queries` | 2False | link_queries::link_temporal::remove_page_rows, link_queries::remove_source_rows | facade (call moves up) |
| `cascade` | `mention_state` | 2False | mention_state::remove_page_rows, mention_state::remove_source_rows | facade (call moves up) |
| `cascade` | `wanted_links` | 1False | wanted_links::remove_page_rows | facade (call moves up) |
| `extract_bookkeeping` | `links` | 1False | links::no_nul | facade (call moves up) |
| `generations` | `links` | 11False | links::no_nul | facade (call moves up) |
| `label_door` | `links` | 2False | links::in_links, links::no_nul | facade (call moves up) |
| `list_reads` | `link_queries` | 1False | link_queries::all_links | facade (call moves up) |
| `meeting_pages` | `links` | 1False | links::no_nul | facade (call moves up) |
| `moved_page_reads` | `links` | 1False | links::no_nul | facade (call moves up) |
| `page_body` | `links` | 4False | links::no_nul | facade (call moves up) |
| `page_ops` | `links` | 4False | links::in_links, links::no_nul | facade (call moves up) |
| `page_ops` | `mention_state` | 1False | mention_state::scrub_purged_entries | facade (call moves up) |
| `pages` | `links` | 5False | links::no_nul, links::remove_page_links | facade (call moves up) |
| `raw_files` | `links` | 3False | links::no_nul | facade (call moves up) |
| `salience` | `links` | 1False | links::no_nul | facade (call moves up) |
| `slug_spelling_repair` | `link_slug_reads` | 1False | link_slug_reads::source_pages | facade (call moves up) |
| `slug_spellings` | `link_slug_reads` | 1False | link_slug_reads::source_pages | facade (call moves up) |
| `sources` | `link_slug_reads` | 1False | link_slug_reads::source_pages | facade (call moves up) |

### pages → search (20 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `aliases` | `embeddings` | 1False | embeddings::reset_page_vectors | facade (call moves up) |
| `cascade` | `chunks` | 3 (test)False | chunks::ChunkInput, chunks::UpsertChunksOptions, chunks::read_chunks | facade tests |
| `cascade` | `embeddings` | 2False | embeddings::remove_chunk_rows, embeddings::remove_page_rows | facade (call moves up) |
| `cascade` | `retrieval_feedback` | 5False | retrieval_feedback::EventPageInput, retrieval_feedback::RatingBatchInput, retrieval_feedback::RatingTargetInput, retrieval_feedback::RetrievalEventInput, +1 | facade (call moves up) |
| `cascade` | `vectors` | 2False | vectors::remove_chunk_rows, vectors::remove_page_rows | facade (call moves up) |
| `extraction` | `embeddings` | 1False | embeddings::signature_key | facade (call moves up) |
| `list_reads` | `chunks` | 2False | chunks::keyed_chunks, chunks::segmented | facade (call moves up) |
| `list_reads` | `keyword` | 5False | keyword::plainto_tsquery_simple, keyword::sql_like, keyword::to_tsvector_simple, keyword::trgm_word_similarity, +1 | facade (call moves up) |
| `page_body` | `chunk_queries` | 3 (test)False | chunk_queries::ChunkReadScope, chunk_queries::FrozenHit, chunk_queries::FrozenHitsInput | facade tests |
| `page_body` | `chunks` | 29False | chunks::ChunkRecord, chunks::EmbedState, chunks::SegmentChunkInput, chunks::SegmentPlace, +12 | facade (call moves up) |
| `page_body` | `embeddings` | 3False | embeddings::put_chunk_vector, embeddings::read_chunk_vector, embeddings::text_hash | facade (call moves up) |
| `page_ops` | `chunks` | 6False | chunks::ChunkInput, chunks::ChunkInput::default, chunks::UpsertChunksOptions::default, chunks::read_chunks | facade (call moves up) |
| `page_ops` | `retrieval_feedback` | 1False | retrieval_feedback::scrub_purged_slugs | facade (call moves up) |
| `page_ops` | `search` | 1False | search::slug_matches_hard_exclude | facade (call moves up) |
| `pages` | `chunks` | 11False | chunks::ChunkInput, chunks::SAFE_FENCE_CHUNKER_VERSION, chunks::UpsertChunksOptions, chunks::UpsertChunksOptions::default, +3 | facade (call moves up) |
| `pages` | `embeddings` | 1False | embeddings::clear_page_signature | facade (call moves up) |
| `pages` | `keyword` | 5False | keyword::TRGM_SIMILARITY_THRESHOLD, keyword::check_page_vector, keyword::check_sealed_page_vector, keyword::sql_ilike, +1 | facade (call moves up) |
| `pages` | `search` | 1False | search::slug_matches_hard_exclude | facade (call moves up) |
| `sources` | `chunks` | 1False | chunks::read_chunks | facade (call moves up) |
| `sources` | `retrieval_feedback` | 2False | retrieval_feedback::remove_source_rows | facade (call moves up) |

### pages → facts (30 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `alias_fanout_reads` | `facts` | 2False | facts::PrivacyPolicy, facts::page_hidden | facade (call moves up) |
| `aliases` | `facts` | 5False | facts::OwnerOnlyCache, facts::PrivacyPolicy, facts::purge_probe::EachRow, facts::purge_probe::ProbeCell, +1 | core (type moves down) |
| `cascade` | `chronicle_state` | 2False | chronicle_state::remove_page_rows, chronicle_state::remove_source_rows | facade (call moves up) |
| `cascade` | `facts` | 4False | facts::loops::remove_source_rows, facts::reconcile::remove_page_rows, facts::remove_source_rows, facts::rename_slug_rows | facade (call moves up) |
| `cascade` | `takes` | 6False | takes::nudges::TakeNudgeFilter, takes::nudges::TakeNudgeInput, takes::nudges::remove_source_rows, takes::proposals::remove_source_rows, +2 | facade (call moves up) |
| `generations` | `dream` | 3False | dream::int4, dream::jsonb_check | core (helper moves down) |
| `generations` | `facts` | 9False | facts::FactRecord, facts::purge::DerivationRef, facts::purge_plan::PurgeProbeArgs, facts::purge_probe::EachRow, +4 | facade (call moves up) |
| `generations` | `takes` | 4False | takes::fk_failed, takes::read_take | facade (call moves up) |
| `generations` | `timeline` | 1False | timeline::TimelineRecord | core (type moves down) |
| `label_door` | `facts` | 3False | facts::chronicle_depth, facts::declared_slugs, facts::privacy_allows | facade (call moves up) |
| `label_door` | `timeline_queries` | 1False | timeline_queries::jsonb_field_text | core (helper moves down) |
| `list_reads` | `facts` | 8False | facts::PrivacyPolicy, facts::page_hidden, facts::privacy::page_access_allowed, facts::privacy::page_folder_rules_allowed, +1 | facade (call moves up) |
| `list_reads` | `takes` | 2False | takes::all_takes, takes::real_out | facade (call moves up) |
| `page_body` | `facts` | 10False | facts::fact_normalize, facts::purge_plan::derivation_fold, facts::purge_probe::EachRow, facts::purge_probe::ProbeCell, +2 | facade (call moves up) |
| `page_mutation_reads` | `facts` | 6False | facts::PrivacyPolicy, facts::page_hidden, facts::page_hidden_with | facade (call moves up) |
| `page_ops` | `facts` | 6False | facts::OwnerOnlyCache, facts::PrivacyPolicy, facts::expire_gone_page_facts, facts::loops::remove_for_slugs | facade (call moves up) |
| `page_ops` | `takes` | 1False | takes::proposals::remove_for_slugs | facade (call moves up) |
| `page_withdrawals` | `facts` | 2False | facts::purge_ledger::FactPurgeInsert, facts::purge_ledger::purges_under_subject | facade (call moves up) |
| `page_withdrawals` | `timeline_queries` | 1False | timeline_queries::timestamptz_text | core (helper moves down) |
| `pages` | `facts` | 14False | facts::PrivacyPolicy, facts::PrivacyPolicy::default, facts::caller_version_hidden, facts::live_labelled, +3 | facade (call moves up) |
| `pages` | `timeline` | 1False | timeline::remove_page_timeline | facade (call moves up) |
| `pages` | `timeline_queries` | 1False | timeline_queries::remove_event_projections | facade (call moves up) |
| `raw_files` | `facts` | 10False | facts::PrivacyPolicy, facts::page_hidden, facts::purge_plan::PurgeProbeArgs, facts::purge_probe::EachRow, +3 | facade (call moves up) |
| `salience` | `facts` | 2False | facts::OwnerOnlyCache, facts::PrivacyPolicy | core (type moves down) |
| `salience` | `takes` | 5False | takes::TakeRecord, takes::all_takes, takes::page_takes, takes::real, +1 | facade (call moves up) |
| `schema_detect` | `facts` | 1False | facts::like | core (helper moves down) |
| `sources` | `facts` | 1False | facts::source_rows | facade (call moves up) |
| `sources` | `timeline_queries` | 1False | timeline_queries::jsonb_field_text | core (helper moves down) |
| `write_guards` | `facts` | 1False | facts::privacy::EDGE_SPACE | core (type moves down) |
| `write_misc` | `facts` | 1False | facts::privacy::access_readers | facade (call moves up) |

### pages → sync (2 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `generations` | `seed` | 1False | seed::raise_counter | facade (call moves up) |
| `list_reads` | `import_members` | 1 (test)False | import_members::PageOriginRefresh | facade tests |

### pages → ops (20 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `cascade` | `eval_capture` | 1False | eval_capture::calibration_profiles::remove_source_rows | facade (call moves up) |
| `cascade` | `persistence` | 1False | persistence::remove_notifier_source_rows | facade (call moves up) |
| `cascade` | `volunteer_events` | 2False | volunteer_events::VolunteerEventInput, volunteer_events::remove_source_rows | facade (call moves up) |
| `generations` | `cli_reads` | 11False | cli_reads::doctor_facts_trust::timeline_entries, cli_reads::entities::arrow_text, cli_reads::pg_jsonb, cli_reads::pg_text::jsonb_text, +2 | facade (call moves up) |
| `generations` | `telemetry` | 1False | telemetry::pg_timestamptz_text | facade (call moves up) |
| `list_reads` | `cli_reads` | 6False | cli_reads::entities::arrow_text, cli_reads::pg_text::btrim, cli_reads::pg_text::fm_text, cli_reads::pg_text::jsonb_value, +2 | facade (call moves up) |
| `meeting_pages` | `cli_reads` | 3False | cli_reads::pg_text::fm_text, cli_reads::pg_text::jsonb_text, cli_reads::pg_text::pg_lower | core (helper moves down) |
| `page_body` | `cli_reads` | 5False | cli_reads::pg_text::jsonb_text, cli_reads::pg_text::pg_lower | core (helper moves down) |
| `page_body` | `persistence` | 6False | persistence::EffectClaim, persistence::EffectSettle, persistence::InstallClaim, persistence::PublicationEffectsSpec, +2 | facade tests |
| `page_ops` | `cli_reads` | 2False | cli_reads::pg_text::pg_lower, cli_reads::reads::retired | facade (call moves up) |
| `page_ops` | `eval_capture` | 1False | eval_capture::remove_retrieved_slugs | facade (call moves up) |
| `page_ops` | `persistence` | 3False | persistence::identity_downgrade_open, persistence::list_op_checkpoint_records_in, persistence::origin_parked | facade (call moves up) |
| `page_ops` | `volunteer_events` | 1False | volunteer_events::scrub_purged_slugs | facade (call moves up) |
| `purge_version_bodies` | `cli_reads` | 1False | cli_reads::pg_text::pg_lower | core (helper moves down) |
| `sources` | `cli_reads` | 1False | cli_reads::pg_text::jsonb_text | core (helper moves down) |
| `sources` | `eval_capture` | 2False | eval_capture::remove_source_retrieved_slugs | facade (call moves up) |
| `sources` | `jobs` | 1False | jobs::remove_oauth_source_rows | facade (call moves up) |
| `sources` | `persistence` | 5False | persistence::TopologyWrite, persistence::delete_op_checkpoint_in, persistence::list_op_checkpoint_records_in, persistence::parse_timestamptz, +1 | facade (call moves up) |
| `sources` | `volunteer_events` | 2False | volunteer_events::remove_source_rows | facade (call moves up) |
| `write_guards` | `persistence` | 1False | persistence::is_source_claimed | facade (call moves up) |

### access → pages (35 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `access_flag` | `pages` | 4False | pages::PageInput, pages::PageRecord, pages::PutPageOptions, pages::read_page | dep access → pages |
| `access_policy` | `pages` | 3False | pages::PageInput, pages::PutPageOptions, pages::all_pages | dep access → pages |
| `access_policy` | `sources` | 1False | sources::read_source | dep access → pages |
| `access_read_log` | `pages` | 3False | pages::all_pages, pages::next_id, pages::read_page_by_id | dep access → pages |
| `federation_exposure` | `pages` | 2False | pages::PageRecord, pages::versions_of | dep access → pages |
| `guest_marks` | `pages` | 2False | pages::PageRecord, pages::read_page | dep access → pages |
| `guest_promotions` | `pages` | 6False | pages::PageInput, pages::PageRecord, pages::PutPageOptions, pages::next_id, +2 | dep access → pages |
| `guest_promotions` | `sources` | 1 (test)False | sources::SourceInput | dev-dep access → pages |
| `guest_sources` | `pages` | 2False | pages::read_page, pages::read_page_by_id | dep access → pages |
| `guest_sources` | `sources` | 2False | sources::SourceInput, sources::read_source | dep access → pages |
| `owner_only` | `generations` | 3False | generations::DerivationInputsArgs, generations::has_inputs, generations::lineage_reaches | dep access → pages |
| `owner_only` | `pages` | 5False | pages::PageInput, pages::PageRecord, pages::read_page_by_id | dep access → pages |
| `owner_only` | `sources` | 2False | sources::all_sources, sources::read_source | dep access → pages |
| `owner_only_marks` | `generations` | 3False | generations::DerivationInputsArgs, generations::derived_closure | dep access → pages |
| `owner_only_marks` | `pages` | 5False | pages::PageInput, pages::PageRecord, pages::PutPageOptions, pages::read_page, +1 | dep access → pages |
| `owner_only_marks` | `sources` | 7 (test)False | sources::DEFAULT_SOURCE, sources::SourceInput, sources::read_source, sources::source_key | dev-dep access → pages |
| `page_visibility` | `pages` | 2False | pages::read_page, pages::scope_sources | dep access → pages |
| `read_shared` | `sources` | 1False | sources::all_sources | dep access → pages |
| `secret_store` | `page_body` | 2False | page_body::read_body_state | dep access → pages |
| `secret_store` | `pages` | 4False | pages::PageRecord, pages::read_page, pages::read_page_by_id | dep access → pages |
| `secret_store` | `sources` | 1False | sources::read_source | dep access → pages |
| `shared_skill_catalog` | `sources` | 1False | sources::all_sources | dep access → pages |
| `shared_skill_members` | `sources` | 1False | sources::all_sources | dep access → pages |
| `shared_skill_publication` | `sources` | 2False | sources::all_sources | dep access → pages |
| `trust` | `cascade` | 2 (test)False | cascade::remove_source_rows | dev-dep access → pages |
| `trust` | `generations` | 1False | generations::page_marked | dep access → pages |
| `trust` | `page_body` | 3False | page_body::purge_scan::page_is_segmented, page_body::segmented_reference | dep access → pages |
| `trust` | `pages` | 49False | pages::PageInput, pages::PageRecord, pages::PutPageOptions, pages::PutPageOptions::default, +9 | dep access → pages |
| `trust` | `sources` | 17False | sources::SourceInput, sources::all_sources, sources::read_source, sources::require_source, +1 | dep access → pages |
| `trust` | `version_prune` | 1False | version_prune::PAGE_INLINE_MAX_BYTES | dep access → pages |
| `write_attribution` | `pages` | 5False | pages::PageInput, pages::PutPageOptions, pages::VersionRecord, pages::read_page, +1 | dep access → pages |
| `write_attribution` | `sources` | 1 (test)False | sources::SourceInput | dev-dep access → pages |
| `write_scope` | `page_body` | 2False | page_body::BODY | dep access → pages |
| `write_scope` | `pages` | 4False | pages, pages::PageInput, pages::PutPageOptions, pages::put_page_in | dep access → pages |
| `write_scope` | `sources` | 2False | sources::SourceInput, sources::read_source | dep access → pages |

### access → links (7 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `access_read_log` | `links` | 1False | links::no_nul | facade (call moves up) |
| `guest_marks` | `links` | 1False | links::no_nul | facade (call moves up) |
| `guest_promotions` | `links` | 1False | links::no_nul | facade (call moves up) |
| `guest_sources` | `links` | 1False | links::no_nul | facade (call moves up) |
| `owner_only_marks` | `links` | 2False | links::AddLinkOptions, links::in_links | facade (call moves up) |
| `trust` | `link_queries` | 3False | link_queries::all_links, link_queries::link_temporal::transitions_owned_by, link_queries::origin_links | facade (call moves up) |
| `trust` | `links` | 17False | links::LinkRecord, links::no_nul, links::out_links | facade (call moves up) |

### access → search (3 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `owner_only` | `keyword` | 1 (test)False | keyword::KeywordOptions | facade tests |
| `owner_only_marks` | `keyword` | 1 (test)False | keyword::KeywordOptions | facade tests |
| `trust` | `embeddings` | 1False | embeddings::signature_key | facade (call moves up) |

### access → facts (22 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `federation_exposure` | `facts` | 2False | facts::names_no_readers_or_rules, facts::privacy_allows | facade (call moves up) |
| `guest_promotions` | `concept_rebuild` | 1 (test)False | concept_rebuild::StatedKindLists | facade tests |
| `guest_promotions` | `facts` | 2False | facts::OwnerOnlyCache, facts::PrivacyPolicy | core (type moves down) |
| `owner_only` | `facts` | 5False | facts::FactQuery, facts::InsertFactsArgs, facts::concept_inputs, facts::read_fact | facade (call moves up) |
| `owner_only` | `takes` | 1False | takes::read_take | facade (call moves up) |
| `owner_only` | `timeline_queries` | 1False | timeline_queries::jsonb_field_text | core (helper moves down) |
| `owner_only_marks` | `facts` | 3False | facts::InsertFactArgs, facts::InsertFactsArgs, facts::ROW | core (type moves down) |
| `owner_only_marks` | `takes` | 3False | takes::TakeInput, takes::page_takes | facade (call moves up) |
| `owner_only_marks` | `timeline` | 4False | timeline::AddTimelineOptions, timeline::TimelineInput, timeline::TimelineRecord, timeline::remove_entry | facade (call moves up) |
| `page_visibility` | `facts` | 4False | facts::PrivacyPolicy, facts::page_hidden, facts::privacy_allows, facts::stamped_rules | facade (call moves up) |
| `trust` | `facts` | 74False | facts::FactRecord, facts::FenceContext, facts::InsertFactArgs, facts::InsertFactsArgs, +35 | facade (call moves up) |
| `trust` | `memory_mutation_reads` | 4False | memory_mutation_reads::RemoteFloor, memory_mutation_reads::WithdrawalClaimQuery, memory_mutation_reads::floor_hides, memory_mutation_reads::source_fact | facade (call moves up) |
| `trust` | `takes` | 15False | takes::TakeRecord, takes::all_takes, takes::not_null, takes::page_takes, +3 | facade (call moves up) |
| `trust` | `timeline` | 3False | timeline::TimelineRecord | core (type moves down) |
| `trust` | `timeline_queries` | 1False | timeline_queries::jsonb_field_text | core (helper moves down) |
| `write_attribution` | `facts` | 5False | facts::InsertFactArgs, facts::OwnerOnlyCache, facts::PrivacyPolicy, facts::hidden_by_policy, +1 | facade (call moves up) |
| `write_attribution` | `takes` | 2False | takes::TakeInput, takes::take_at | facade (call moves up) |
| `write_attribution` | `timeline` | 4False | timeline::AddTimelineOptions, timeline::TimelineInput, timeline::TimelineOptions, timeline::TimelineRecord | core (type moves down) |
| `write_scope` | `facts` | 4False | facts::FactRecord, facts::fact_key | facade (call moves up) |
| `write_scope` | `takes` | 3False | takes::TakeRecord, takes::read_take, takes::take_at | facade (call moves up) |
| `write_scope` | `timeline` | 2 (test)False | timeline::AddTimelineOptions, timeline::TimelineInput | facade tests |
| `write_trust` | `facts` | 1False | facts::FenceContext | core (type moves down) |

### access → sync (2 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `owner_only` | `seed` | 1 (test)False | seed::SeedRow | facade tests |
| `owner_only_marks` | `seed` | 4False | seed::MANIFEST, seed::row_mark_dropped | facade (call moves up) |

### access → ops (18 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `access_members` | `jobs` | 1False | jobs::bind_token_member | facade (call moves up) |
| `access_read_log` | `telemetry` | 2False | telemetry::int4_param, telemetry::parse_timestamp | facade (call moves up) |
| `guest_sources` | `cli_reads` | 1False | cli_reads::import::config_says_guest | facade (call moves up) |
| `read_shared` | `cli_reads` | 1False | cli_reads::pg_text::btrim | core (helper moves down) |
| `scope` | `jobs` | 4 (test)False | jobs::CredentialBinding, jobs::CredentialKind::Token, jobs::TokenGrantColumns, jobs::TokenInsert | facade tests |
| `secret_store` | `cli_reads` | 1False | cli_reads::pg_text::timestamptz_text | core (helper moves down) |
| `secret_store` | `repair_secret_spans` | 1False | repair_secret_spans::page_stores | facade (call moves up) |
| `shared_skill_members` | `cli_reads` | 2False | cli_reads::entities::arrow_text | facade (call moves up) |
| `shared_skill_publication` | `cli_reads` | 1False | cli_reads::pg_text::jsonb_text | core (helper moves down) |
| `shared_skill_publication` | `jobs` | 1False | jobs::cycle_lock_ids | facade (call moves up) |
| `shared_skill_publication` | `persistence` | 2False | persistence::activation_blocker, persistence::pending_skill_revisions | facade (call moves up) |
| `trust` | `cli_reads` | 8False | cli_reads::doctor_facts_trust::timeline_entries, cli_reads::entities::arrow_text, cli_reads::pg_text::fm_text, cli_reads::pg_text::jsonb_value | facade (call moves up) |
| `trust` | `eval_capture` | 1False | eval_capture::decide_proposals::ReviewQueueOp | core (type moves down) |
| `trust` | `persistence` | 2False | persistence::all_requests, persistence::parse_timestamptz | facade (call moves up) |
| `write_attribution` | `persistence` | 1False | persistence::uuid_param | facade (call moves up) |
| `write_scope` | `cli_reads` | 1False | cli_reads::pg_text::jsonb_text | core (helper moves down) |
| `write_scope` | `jobs` | 4False | jobs::LockAcquire, jobs::LockHolder, jobs::live_lock_token, jobs::lock_key | facade (call moves up) |
| `write_scope` | `persistence` | 3False | persistence::brain_managed_in, persistence::is_brain_mode_key | facade (call moves up) |

### links → pages (27 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `code_edges` | `pages` | 8False | pages::PageInput, pages::PageRecord, pages::PutPageOptions, pages::ReadScope, +3 | dep links → pages |
| `code_edges` | `sources` | 2False | sources::SourceInput, sources::read_source | dep links → pages |
| `edge_proposals` | `extraction` | 1False | extraction::links_extracted_at_us | dep links → pages |
| `edge_proposals` | `pages` | 4False | pages::PageRecord, pages::next_id, pages::read_page_by_id | dep links → pages |
| `entity_identities` | `alias_fanout_reads` | 1False | alias_fanout_reads::reject_nul | dep links → pages |
| `entity_identities` | `pages` | 3False | pages::PageRecord, pages::read_page, pages::read_page_by_id | dep links → pages |
| `identity_auto` | `pages` | 2False | pages::PageRecord, pages::read_page_by_id | dep links → pages |
| `identity_reviews` | `alias_fanout_reads` | 1False | alias_fanout_reads::reject_nul | dep links → pages |
| `identity_reviews` | `pages` | 3False | pages::PageRecord, pages::all_pages, pages::read_page | dep links → pages |
| `identity_reviews` | `sources` | 1False | sources::read_source | dep links → pages |
| `link_queries` | `generations` | 5False | generations::atom_reads::held_atom_inputs, generations::needs_rederive::page_marked | dep links → pages |
| `link_queries` | `page_body` | 2False | page_body::segmented_body_flags, page_body::truth_lead | dep links → pages |
| `link_queries` | `pages` | 28False | pages::PageRecord, pages::all_pages, pages::clean, pages::find_in_scope, +4 | dep links → pages |
| `link_queries` | `sources` | 6False | sources::DEFAULT_SOURCE, sources::SourceRecord, sources::all_sources, sources::read_source | dep links → pages |
| `link_slug_reads` | `aliases` | 1False | aliases::read_slug_alias | dep links → pages |
| `link_slug_reads` | `pages` | 2False | pages::PageRecord, pages::read_page | dep links → pages |
| `links` | `generations` | 1False | generations::needs_rederive::page_marked | dep links → pages |
| `links` | `pages` | 7False | pages::PageRecord, pages::clean, pages::double_option, pages::next_id, +2 | dep links → pages |
| `links` | `sources` | 2False | sources::DEFAULT_SOURCE, sources::all_sources | dep links → pages |
| `mention_state` | `aliases` | 5False | aliases::delete_page_derived_aliases, aliases::delete_source_derived_aliases, aliases::insert_derived_alias_row, aliases::source_derived_alias_rows | dep links → pages |
| `mention_state` | `page_body` | 1False | page_body::purge_scan::page_is_segmented | dep links → pages |
| `mention_state` | `pages` | 4False | pages::PageRecord, pages::all_pages, pages::read_page, pages::read_page_by_id | dep links → pages |
| `mention_state` | `sources` | 2False | sources::all_sources, sources::read_source | dep links → pages |
| `remote_links` | `pages` | 3False | pages::PageRecord, pages::read_page, pages::read_page_by_id | dep links → pages |
| `wanted_links` | `cascade` | 1 (test)False | cascade::remove_source_rows | dev-dep links → pages |
| `wanted_links` | `pages` | 7False | pages::PageInput, pages::PageRecord, pages::PutPageOptions, pages::all_pages, +3 | dep links → pages |
| `wanted_links` | `sources` | 2False | sources::SourceInput, sources::read_source | dep links → pages |

### links → access (1 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `link_queries` | `trust` | 8False | trust::TrustPolicy, trust::TrustTier, trust::activation_suppressed, trust::valid_time::AmendmentsQuery | dep links → access |

### links → search (5 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `code_edges` | `chunks` | 2 (test)False | chunks::ChunkInput, chunks::UpsertChunksOptions | facade tests |
| `link_queries` | `chunk_queries` | 1False | chunk_queries::safe_chunks | facade (call moves up) |
| `link_queries` | `chunks` | 9False | chunks::SAFE_FENCE_CHUNKER_VERSION, chunks::in_live_body, chunks::read_chunks, chunks::read_segment_view, +2 | facade (call moves up) |
| `link_queries` | `keyword` | 4False | keyword::FtsConfig::parse, keyword::parser::is_alnum_char, keyword::pg_lower, keyword::to_tsvector_in | facade (call moves up) |
| `link_queries` | `search` | 1False | search::slug_matches_hard_exclude | facade (call moves up) |

### links → facts (13 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `code_edges` | `dream` | 2False | dream::jsonb_check | core (helper moves down) |
| `code_edges` | `takes` | 3False | takes::fk_failed, takes::int4, takes::not_null | facade (call moves up) |
| `code_edges` | `timeline_queries` | 1False | timeline_queries::jsonb_field_text | core (helper moves down) |
| `edge_proposals` | `dream` | 1False | dream::int4 | core (helper moves down) |
| `entity_identities` | `facts` | 2False | facts::PrivacyPolicy, facts::page_hidden | facade (call moves up) |
| `identity_reviews` | `facts` | 2False | facts::PrivacyPolicy, facts::page_hidden | facade (call moves up) |
| `link_queries` | `facts` | 11False | facts::OwnerOnlyCache, facts::PrivacyPolicy, facts::page_hidden | facade (call moves up) |
| `link_queries` | `takes` | 4False | takes::fk_failed | facade (call moves up) |
| `link_queries` | `timeline_queries` | 1False | timeline_queries::jsonb_field_text | core (helper moves down) |
| `links` | `facts` | 3False | facts::PrivacyPolicy, facts::page_hidden | facade (call moves up) |
| `mention_state` | `facts` | 4False | facts::like, facts::purge_probe::ProbeCell, facts::purge_probe::ProbeRow | core (helper moves down) |
| `remote_links` | `facts` | 3False | facts::PrivacyPolicy, facts::page_hidden, facts::privacy_allows | facade (call moves up) |
| `wanted_links` | `facts` | 2False | facts::PrivacyPolicy, facts::page_hidden | facade (call moves up) |

### links → sync (1 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `link_queries` | `seed` | 1False | seed::raise_counter | facade (call moves up) |

### links → ops (6 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `identity_reviews` | `cli_reads` | 3False | cli_reads::entities::is_collapsed, cli_reads::entities::is_retired, cli_reads::pg_text::timestamptz_text | facade (call moves up) |
| `identity_reviews` | `persistence` | 1False | persistence::projection_queue::parse_timestamptz | facade (call moves up) |
| `link_queries` | `cli_reads` | 4False | cli_reads::pg_text::fm_text, cli_reads::pg_text::is_pg_space, cli_reads::pg_text::pg_lower, cli_reads::pg_text::timestamptz_text | core (helper moves down) |
| `link_queries` | `persistence` | 2False | persistence::activation_started_us, persistence::queued_jobs | facade (call moves up) |
| `link_queries` | `stats` | 1False | stats::EntityTypeFilter | core (type moves down) |
| `mention_state` | `cli_reads` | 2False | cli_reads::pg_text::fm_value, cli_reads::pg_text::pg_lower | core (helper moves down) |

### search → pages (29 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `chunk_queries` | `aliases` | 1False | aliases::contextual_retrieval_mode | dep search → pages |
| `chunk_queries` | `generations` | 2False | generations::needs_rederive::page_marked | dep search → pages |
| `chunk_queries` | `page_body` | 1False | page_body::segmented_body_bytes | dep search → pages |
| `chunk_queries` | `pages` | 26False | pages::PageInput, pages::PageRecord, pages::PageText, pages::PutPageOptions, +6 | dep search → pages |
| `chunk_queries` | `sources` | 3False | sources::DEFAULT_SOURCE, sources::read_source | dep search → pages |
| `chunks` | `cascade` | 5False | cascade::remove_chunk_rows, cascade::tests::FIRED | dep search → pages |
| `chunks` | `pages` | 13False | pages::PageInput, pages::PageRecord, pages::PageText, pages::PutPageOptions, +5 | dep search → pages |
| `chunks` | `sources` | 2False | sources::DEFAULT_SOURCE, sources::read_source | dep search → pages |
| `embedding_catalog` | `aliases` | 1False | aliases::contextual_retrieval_mode | dep search → pages |
| `embedding_catalog` | `pages` | 4False | pages::all_pages | dep search → pages |
| `embedding_catalog` | `sources` | 1False | sources::all_sources | dep search → pages |
| `embedding_install` | `pages` | 1False | pages::read_page_by_id | dep search → pages |
| `embeddings` | `aliases` | 2False | aliases::contextual_retrieval_mode, aliases::seed_cr_state | dep search → pages |
| `embeddings` | `generations` | 1False | generations::needs_rederive::page_marked | dep search → pages |
| `embeddings` | `page_body` | 3False | page_body::segmented_body_bytes, page_body::segmented_reference | dep search → pages |
| `embeddings` | `pages` | 9False | pages::PageInput, pages::PageRecord, pages::PutPageOptions, pages::all_pages, +2 | dep search → pages |
| `embeddings` | `sources` | 4False | sources::DEFAULT_SOURCE, sources::all_sources, sources::read_source | dep search → pages |
| `embeddings` | `version_prune` | 1False | version_prune::PAGE_INLINE_MAX_BYTES | dep search → pages |
| `keyword` | `generations` | 3False | generations::needs_rederive::page_marked | dep search → pages |
| `keyword` | `page_body` | 8False | page_body::BODY, page_body::BodyFlipInput, page_body::ManifestRow, page_body::SegmentTextInput, +3 | dep search → pages |
| `keyword` | `page_ops` | 1 (test)False | page_ops::PurgeOptions | dev-dep search → pages |
| `keyword` | `pages` | 77False | pages::PageInput, pages::PageRecord, pages::PutPageOptions, pages::PutPageOptions::default, +8 | dep search → pages |
| `keyword` | `sources` | 8False | sources::DEFAULT_SOURCE, sources::SourceInput, sources::read_source | dep search → pages |
| `legacy_postings` | `pages` | 2 (test)False | pages::PageInput, pages::PutPageOptions | dev-dep search → pages |
| `page_embedding_budget` | `pages` | 4False | pages::PageInput, pages::PutPageOptions, pages::read_page, pages::read_page_by_id | dep search → pages |
| `retrieval_feedback` | `pages` | 3False | pages, pages::PageInput, pages::PutPageOptions | dep search → pages |
| `vectors` | `generations` | 4False | generations::needs_rederive::MarkRederiveArgs, generations::needs_rederive::page_marked, generations::take_hidden_by_rederive | dep search → pages |
| `vectors` | `pages` | 8False | pages::PageInput, pages::PageRecord, pages::PutPageOptions, pages::read_page, +2 | dep search → pages |
| `vectors` | `sources` | 3False | sources::SourceInput, sources::read_source | dep search → pages |

### search → access (5 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `chunk_queries` | `trust` | 2False | trust::TrustPolicy, trust::TrustTier | dep search → access |
| `keyword` | `owner_only` | 1 (test)False | owner_only::OwnerOnlyForm::Closed | dev-dep search → access |
| `keyword` | `trust` | 2False | trust::TrustTier, trust::activation_suppressed | dep search → access |
| `keyword` | `write_scope` | 2 (test)False | write_scope::WriteScope::default | dev-dep search → access |
| `vectors` | `trust` | 4False | trust::TrustPolicy::parse, trust::TrustTier, trust::activation_suppressed, trust::write_gate::ReceiptFields | dep search → access |

### search → links (3 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `keyword` | `links` | 1 (test)False | links::AddLinkOptions | facade tests |
| `retrieval_feedback` | `links` | 1False | links::no_nul | facade (call moves up) |
| `vectors` | `links` | 2False | links::AddLinkOptions, links::no_nul | facade (call moves up) |

### search → facts (10 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `chunk_queries` | `facts` | 8False | facts::OwnerOnlySources, facts::PrivacyPolicy, facts::like, facts::page_hidden, +2 | facade (call moves up) |
| `chunk_queries` | `timeline_queries` | 2False | timeline_queries::jsonb_field_text | core (helper moves down) |
| `chunks` | `facts` | 2False | facts::OwnerOnlyCache::default, facts::PrivacyPolicy | core (type moves down) |
| `embedding_catalog` | `facts` | 1False | facts::source_rows | facade (call moves up) |
| `embeddings` | `takes` | 4False | takes::TakeRecord, takes::all_takes, takes::read_take, takes::write_take | facade (call moves up) |
| `keyword` | `facts` | 3False | facts::OwnerOnlySources, facts::PrivacyPolicy, facts::page_hidden_with | facade (call moves up) |
| `keyword` | `timeline` | 15False | timeline::AddTimelineOptions, timeline::AddTimelineOptions::default, timeline::TimelineInput, timeline::TimelineInput::default, +2 | facade (call moves up) |
| `vectors` | `facts` | 2False | facts::OwnerOnlyCache, facts::PrivacyPolicy | core (type moves down) |
| `vectors` | `takes` | 5False | takes::TakeInput, takes::TakeRecord, takes::all_takes, takes::private_take, +1 | facade (call moves up) |
| `vectors` | `timeline` | 1False | timeline::latest_entry_micros | facade (call moves up) |

### search → sync (1 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `chunks` | `import_members` | 1False | import_members::smallint | facade (call moves up) |

### search → ops (1 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `keyword` | `cli_reads` | 6False | cli_reads::entities::is_retired, cli_reads::pg_text::is_pg_space, cli_reads::pg_text::pg_lower | facade (call moves up) |

### facts → pages (44 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `chronicle_ledger` | `page_body` | 2False | page_body::segmented_body_bytes, page_body::truth_lead | dep facts → pages |
| `chronicle_ledger` | `pages` | 4False | pages::PageRecord, pages::all_pages, pages::read_page, pages::read_page_by_id | dep facts → pages |
| `chronicle_ledger` | `sources` | 1False | sources::read_source | dep facts → pages |
| `chronicle_reads` | `page_body` | 1False | page_body::truth_lead | dep facts → pages |
| `chronicle_reads` | `pages` | 5False | pages::PageInput, pages::PageRecord, pages::PutPageOptions, pages::all_pages, +1 | dep facts → pages |
| `chronicle_state` | `page_body` | 1False | page_body::truth_lead | dep facts → pages |
| `chronicle_state` | `pages` | 5False | pages::PageInput, pages::PageRecord, pages::PutPageOptions, pages::read_page, +1 | dep facts → pages |
| `chronicle_state` | `sources` | 1False | sources::read_source | dep facts → pages |
| `concept_rebuild` | `aliases` | 4False | aliases::count_alias_rows, aliases::read_slug_alias, aliases::renamed_to | dep facts → pages |
| `concept_rebuild` | `generations` | 2False | generations::derivation_inputs::inputs_of, generations::needs_rederive::marked_at | dep facts → pages |
| `concept_rebuild` | `pages` | 5False | pages::PageRecord, pages::all_pages, pages::next_id, pages::read_page, +1 | dep facts → pages |
| `concept_rebuild` | `raw_files` | 2False | raw_files::all_file_records, raw_files::raw_rows_of | dep facts → pages |
| `dream_reads` | `pages` | 7False | pages::PageInput, pages::PageRecord, pages::PutPageOptions, pages::all_pages, +3 | dep facts → pages |
| `drift_conflicts` | `pages` | 1False | pages::read_page | dep facts → pages |
| `drift_conflicts` | `sources` | 1False | sources::read_source | dep facts → pages |
| `facts` | `alias_fanout_reads` | 1False | alias_fanout_reads::alias_row_exists | dep facts → pages |
| `facts` | `aliases` | 11False | aliases::contextual_retrieval_mode, aliases::count_alias_rows, aliases::page_alias_rows, aliases::probe_page_aliases, +3 | dep facts → pages |
| `facts` | `cascade` | 5 (test)False | cascade::remove_source_rows, cascade::rename_slug_rows | dev-dep facts → pages |
| `facts` | `generations` | 17False | generations::ActivationInput, generations::DerivationInputsArgs, generations::GenerationKey, generations::GenerationView, +11 | dep facts → pages |
| `facts` | `page_body` | 20False | page_body::body_storage_columns, page_body::derivation_sweep::note_scope_entry, page_body::live_facts_slot_rows, page_body::purge_probe::count_page_texts, +13 | dep facts → pages |
| `facts` | `page_ops` | 2False | page_ops::PurgeOptions::default, page_ops::write_changed | dep facts → pages |
| `facts` | `pages` | 132False | pages::PageInput, pages::PageInput::default, pages::PageRecord, pages::PageText::null, +9 | dep facts → pages |
| `facts` | `raw_files` | 4False | raw_files::FileRecord, raw_files::probe_files, raw_files::purge::count_detached_named, raw_files::raw_records_of | dep facts → pages |
| `facts` | `sources` | 34False | sources::SourceInput, sources::SourceRecord, sources::all_sources, sources::read_source, +2 | dep facts → pages |
| `handover_reads` | `pages` | 2False | pages::PageRecord, pages::all_pages | dep facts → pages |
| `memory_mutation_reads` | `pages` | 2False | pages::PageInput, pages::read_page | dep facts → pages |
| `memory_mutation_reads` | `sources` | 1False | sources::read_source | dep facts → pages |
| `ontology` | `generations` | 1False | generations::fact_hidden_by_rederive | dep facts → pages |
| `ontology` | `pages` | 3False | pages::next_id, pages::read_page_by_id | dep facts → pages |
| `ontology` | `sources` | 1False | sources::all_sources | dep facts → pages |
| `question_reads` | `pages` | 2False | pages::PageRecord, pages::read_page | dep facts → pages |
| `tail_reads` | `generations` | 2False | generations::needs_rederive::is_marked | dep facts → pages |
| `tail_reads` | `pages` | 5False | pages::PageRecord, pages::all_pages, pages::read_page, pages::read_page_by_id, +1 | dep facts → pages |
| `takes` | `cascade` | 2 (test)False | cascade::remove_source_rows | dev-dep facts → pages |
| `takes` | `extraction` | 1False | extraction::guest_sources | dep facts → pages |
| `takes` | `generations` | 6False | generations::GenerationKey, generations::held_for, generations::take_hidden_by_rederive | dep facts → pages |
| `takes` | `pages` | 13False | pages::PageInput, pages::PageRecord, pages::PutPageOptions, pages::all_pages, +3 | dep facts → pages |
| `takes` | `sources` | 3False | sources::SourceInput, sources::read_source | dep facts → pages |
| `timeline` | `generations` | 2False | generations::DerivationInputsArgs, generations::timeline_hidden_by_rederive | dep facts → pages |
| `timeline` | `pages` | 11False | pages::PageInput, pages::PageInput::default, pages::PageRecord, pages::PutPageOptions, +6 | dep facts → pages |
| `timeline` | `sources` | 3False | sources::DEFAULT_SOURCE, sources::SourceInput | dep facts → pages |
| `timeline_queries` | `generations` | 1False | generations::timeline_hidden_by_rederive | dep facts → pages |
| `timeline_queries` | `pages` | 12False | pages::PageInput, pages::PageRecord, pages::PutPageOptions, pages::all_pages, +3 | dep facts → pages |
| `timeline_queries` | `sources` | 2False | sources::DEFAULT_SOURCE, sources::all_sources | dep facts → pages |

### facts → access (31 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `concept_rebuild` | `access_policy` | 1False | access_policy::kept_rule_ids | dep facts → access |
| `concept_rebuild` | `guest_marks` | 1False | guest_marks::read_mark | dep facts → access |
| `concept_rebuild` | `guest_promotions` | 1False | guest_promotions::page_promoted | dep facts → access |
| `concept_rebuild` | `secret_store` | 1False | secret_store::page_holds_last_original | dep facts → access |
| `concept_rebuild` | `trust` | 2False | trust::label_guards::read, trust::write_gate::source_hold_slugs | dep facts → access |
| `dream_reads` | `access_rules` | 2 (test)False | access_rules::AccessRuleRecord, access_rules::PendingCoverageRecord | dev-dep facts → access |
| `facts` | `access_flag` | 1False | access_flag::RESTRICTIONS_PRESENT_KEY | dep facts → access |
| `facts` | `access_policy` | 6False | access_policy::AccessRuleChanges, access_policy::AccessRuleInsert, access_policy::kept_rule_ids, access_policy::kept_rules, +1 | dep facts → access |
| `facts` | `access_rules` | 13False | access_rules::AccessRuleRecord, access_rules::PendingCoverageRecord, access_rules::folder_rules, access_rules::has_exact_prefix, +4 | dep facts → access |
| `facts` | `guest_sources` | 4False | guest_sources::GuardOp::Insert, guest_sources::GuardOp::Update, guest_sources::GuardTable::Facts, guest_sources::guard_row | dep facts → access |
| `facts` | `owner_only` | 6False | owner_only::OwnerOnlyForm, owner_only::OwnerOnlySources | dep facts → access |
| `facts` | `owner_only_marks` | 1False | owner_only_marks::mark_row_before_delete | dep facts → access |
| `facts` | `secret_store` | 2False | secret_store::page_occurrence_ids, secret_store::purge | dep facts → access |
| `facts` | `trust` | 65False | trust::OriginStamp, trust::StampRow, trust::TrustPolicy, trust::TrustTable, +34 | dep facts → access |
| `facts` | `write_receipt` | 3False | write_receipt::WriteReceipt, write_receipt::float_distinct | dep facts → access |
| `memory_mutation_reads` | `owner_only` | 2False | owner_only::OwnerOnlyForm, owner_only::fact_owner_only | dep facts → access |
| `memory_mutation_reads` | `trust` | 1False | trust::TrustPolicy | dep facts → access |
| `ontology` | `trust` | 2False | trust::TrustTier, trust::WriteTrust | dep facts → access |
| `tail_reads` | `trust` | 1False | trust::TrustPolicy | dep facts → access |
| `takes` | `guest_sources` | 5False | guest_sources::GuardOp::Insert, guest_sources::GuardOp::Update, guest_sources::GuardTable::Takes, guest_sources::guard_row, +1 | dep facts → access |
| `takes` | `owner_only` | 2False | owner_only::OwnerOnlyForm, owner_only::row_owner_only | dep facts → access |
| `takes` | `owner_only_marks` | 1False | owner_only_marks::mark_row_before_delete | dep facts → access |
| `takes` | `trust` | 8False | trust::RowTrust, trust::TrustPolicy, trust::TrustTable, trust::TrustTier, +3 | dep facts → access |
| `takes` | `write_receipt` | 3False | write_receipt::WriteReceipt, write_receipt::float_distinct | dep facts → access |
| `timeline` | `guest_sources` | 9False | guest_sources::GuardOp::Insert, guest_sources::GuardOp::Update, guest_sources::GuardTable::TimelineEntries, guest_sources::guard_row, +1 | dep facts → access |
| `timeline` | `owner_only` | 2False | owner_only::OwnerOnlyForm, owner_only::row_owner_only | dep facts → access |
| `timeline` | `owner_only_marks` | 3False | owner_only_marks::mark_row_before_delete, owner_only_marks::timeline_rows | dep facts → access |
| `timeline` | `trust` | 9False | trust::RowTrust, trust::TrustPolicy, trust::TrustTable, trust::TrustTier, +3 | dep facts → access |
| `timeline` | `write_receipt` | 2False | write_receipt::WriteReceipt | dep facts → access |
| `timeline` | `write_trust` | 6 (test)False | write_trust::WRITE_PRINCIPAL_ID, write_trust::WRITE_PRINCIPAL_KIND, write_trust::WRITE_REQUEST, write_trust::WriteAttribution, +1 | dev-dep facts → access |
| `timeline_queries` | `owner_only` | 1False | owner_only::row_owner_only | dep facts → access |

### facts → links (16 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `concept_rebuild` | `edge_proposals` | 1False | edge_proposals::person_decided_proposal_names | dep facts → links |
| `concept_rebuild` | `entity_identities` | 1False | entity_identities::record | dep facts → links |
| `concept_rebuild` | `link_queries` | 1False | link_queries::link_temporal::all_transitions | dep facts → links |
| `concept_rebuild` | `links` | 7False | links::LinkRecord, links::NEXT_LINK_ID, links::check_link, links::in_links, +3 | dep facts → links |
| `contradictions` | `links` | 2False | links::no_nul, links::out_links | dep facts → links |
| `dream` | `links` | 1False | links::no_nul | dep facts → links |
| `dream_config` | `links` | 1False | links::no_nul | dep facts → links |
| `facts` | `links` | 78False | links::LinkRecord, links::in_links, links::no_nul, links::origin_page_links, +1 | dep facts → links |
| `facts` | `mention_state` | 3False | mention_state::body_storage, mention_state::count_for_target, mention_state::purge_probe_rows | dep facts → links |
| `facts` | `wanted_links` | 1False | wanted_links | dep facts → links |
| `memory_mutation_reads` | `links` | 1False | links::no_nul | dep facts → links |
| `ontology` | `links` | 1False | links::no_nul | dep facts → links |
| `session_state` | `links` | 1False | links::no_nul | dep facts → links |
| `takes` | `links` | 2False | links::no_nul | dep facts → links |
| `timeline` | `links` | 2False | links::missing, links::no_nul | dep facts → links |
| `timeline_queries` | `links` | 3False | links::no_nul | dep facts → links |

### facts → search (9 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `concept_rebuild` | `chunks` | 2False | chunks::segmented | dep facts → search |
| `facts` | `chunk_queries` | 2False | chunk_queries::ChunkReadScope, chunk_queries::PageReadPolicy | dep facts → search |
| `facts` | `chunks` | 13False | chunks::ChunkInput, chunks::ChunkRecord, chunks::UpsertChunksOptions, chunks::clear_chunks, +4 | dep facts → search |
| `facts` | `embeddings` | 2False | embeddings::clear_signature, embeddings::signature_key | dep facts → search |
| `facts` | `keyword` | 26False | keyword::FtsConfig, keyword::TsQuery, keyword::deep_spawns, keyword::or_of_lexemes, +7 | dep facts → search |
| `tail_reads` | `chunk_queries` | 4False | chunk_queries::ChunkReadScope, chunk_queries::PageReadPolicy, chunk_queries::safe_chunks, chunk_queries::served | dep facts → search |
| `tail_reads` | `chunks` | 2False | chunks::read_chunks, chunks::read_segment_view | dep facts → search |
| `takes` | `embeddings` | 3False | embeddings::remove_take_vector | dep facts → search |
| `takes` | `keyword` | 2False | keyword::TRGM_WORD_SIMILARITY_THRESHOLD, keyword::trgm_word_similarity | dep facts → search |

### facts → sync (1 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `chronicle_ledger` | `seed` | 2False | seed::require_page, seed::require_source | facade (call moves up) |

### facts → ops (21 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `chronicle_ledger` | `cli_reads` | 1False | cli_reads::entities::arrow_text | facade (call moves up) |
| `chronicle_ledger` | `persistence` | 2False | persistence::projection_queue::parse_timestamptz | facade (call moves up) |
| `concept_rebuild` | `cli_reads` | 1False | cli_reads::entities::bounded_body_prefix | facade (call moves up) |
| `concept_rebuild` | `persistence` | 1False | persistence::op_checkpoint_exists | facade (call moves up) |
| `concept_rebuild` | `telemetry` | 2False | telemetry::TIMESTAMP_END_US, telemetry::TIMESTAMP_MIN_US | core (type moves down) |
| `dream_config` | `cli_reads` | 1False | cli_reads::pg_text::jsonb_text | core (helper moves down) |
| `dream_reads` | `persistence` | 1False | persistence::parse_timestamptz | facade (call moves up) |
| `drift_conflicts` | `cli_reads` | 1False | cli_reads::pg_text::fm_text | core (helper moves down) |
| `drift_conflicts` | `persistence` | 2False | persistence::all_requests, persistence::extra_bool | facade (call moves up) |
| `facts` | `cli_reads` | 14False | cli_reads::export::jsonb_timestamptz, cli_reads::pg_text::jsonb_text, cli_reads::pg_text::pg_lower, cli_reads::pg_text::timestamptz_text, +1 | facade (call moves up) |
| `facts` | `eval_capture` | 10False | eval_capture::calibration_profiles::purge_probe_rows, eval_capture::count_retrieved_slug, eval_capture::decide_proposals::all_proposals, eval_capture::decide_proposals::purge_decide_proposals, +5 | facade (call moves up) |
| `facts` | `jobs` | 6False | jobs::purge_probe_attachment_rows, jobs::purge_probe_inbox_rows, jobs::purge_probe_job_rows, jobs::purge_probe_message_rows, +2 | facade (call moves up) |
| `facts` | `persistence` | 18False | persistence::all_effects, persistence::all_requests, persistence::effects::EffectRecord, persistence::effects::effect_entries_for_test, +7 | facade (call moves up) |
| `facts` | `stats` | 1False | stats::purge_probe_rows | facade (call moves up) |
| `facts` | `telemetry` | 1False | telemetry::purge_probe_rows | facade (call moves up) |
| `facts` | `volunteer_events` | 2False | volunteer_events::count_for_slug, volunteer_events::purge_probe_rows | facade (call moves up) |
| `memory_mutation_reads` | `cli_reads` | 1False | cli_reads::pg_text::fm_text | core (helper moves down) |
| `session_state` | `persistence` | 1False | persistence::parse_timestamptz | facade (call moves up) |
| `takes` | `cli_reads` | 3False | cli_reads::entities::arrow_text, cli_reads::pg_text::fm_text, cli_reads::pg_text::jsonb_value | facade (call moves up) |
| `takes` | `persistence` | 3False | persistence::all_requests, persistence::projection_queue::parse_timestamptz, persistence::uuid_param | facade (call moves up) |
| `takes` | `telemetry` | 4False | telemetry::parse_timestamp, telemetry::pg_timestamptz_text | facade (call moves up) |

### sync → pages (23 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `content_setup` | `sources` | 1False | sources::read_source | dep sync → pages |
| `engine_migration` | `generations` | 1False | generations::needs_rederive::migration_marks | dep sync → pages |
| `engine_migration` | `pages` | 4False | pages::all_pages, pages::read_page_by_id | dep sync → pages |
| `git_gap_census` | `pages` | 2False | pages::PageRecord, pages::all_pages | dep sync → pages |
| `git_gap_census` | `sources` | 2False | sources::read_source | dep sync → pages |
| `import_members` | `aliases` | 1False | aliases::contextual_retrieval_mode | dep sync → pages |
| `import_members` | `pages` | 9False | pages::PageInput, pages::PageRecord, pages::PutPageOptions, pages::assert_origin_unclaimed, +5 | dep sync → pages |
| `import_members` | `sources` | 2False | sources::read_source, sources::source_key | dep sync → pages |
| `restore` | `pages` | 7False | pages::PageInput, pages::PageRecord, pages::PutPageOptions, pages::claimed_origin, +1 | dep sync → pages |
| `restore` | `sources` | 4False | sources::SourceInput, sources::SourceRecord, sources::all_sources, sources::source_key | dep sync → pages |
| `seed` | `aliases` | 12False | aliases::DerivedAliasValue, aliases::SlugAliasRecord, aliases::read_slug_alias, aliases::remove_page_alias, +7 | dep sync → pages |
| `seed` | `extraction` | 2False | extraction::ExtractionRecord, extraction::seed_record | dep sync → pages |
| `seed` | `generations` | 10False | generations::ID_COUNTER, generations::SeedGeneration, generations::remove_generation, generations::remove_item, +3 | dep sync → pages |
| `seed` | `page_body` | 2False | page_body::purge_record::repair_done_key, page_body::seed_body_state | dep sync → pages |
| `seed` | `page_ops` | 2 (test)False | page_ops::DuplicateQuery, page_ops::SourceOption | dev-dep sync → pages |
| `seed` | `pages` | 52False | pages::NEXT_PAGE_ID, pages::NEXT_VERSION_ID, pages::PageInput, pages::PageRecord, +12 | dep sync → pages |
| `seed` | `purge_version_bodies` | 2 (test)False | purge_version_bodies::PurgeVersionBodyQuery | dev-dep sync → pages |
| `seed` | `raw_files` | 9False | raw_files::FileRecord, raw_files::FileSpec, raw_files::NEXT_FILE_ID, raw_files::RawRecord, +4 | dep sync → pages |
| `seed` | `salience` | 1False | salience::seed_record | dep sync → pages |
| `seed` | `sources` | 11False | sources::DEFAULT_SOURCE, sources::SourceInput, sources::SourceRecord, sources::SyncCheckpointAdvance, +2 | dep sync → pages |
| `synopsis_tier` | `pages` | 1False | pages::all_pages | dep sync → pages |
| `synopsis_tier` | `source_cr_mode` | 1False | source_cr_mode::source_modes | dep sync → pages |
| `synopsis_tier` | `sources` | 1False | sources::all_sources | dep sync → pages |

### sync → access (14 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `engine_migration` | `trust` | 1False | trust::withdrawals::WITHDRAWAL | dep sync → access |
| `restore` | `guest_marks` | 1 (test)False | guest_marks::GuestMarkInsert | dev-dep sync → access |
| `restore` | `shared_skill_publication` | 1False | shared_skill_publication::publication_activated | dep sync → access |
| `restore` | `write_scope` | 1False | write_scope::grant::topology_change | dep sync → access |
| `seed` | `access_flag` | 1False | access_flag::SCAN_DONE | dep sync → access |
| `seed` | `guest_marks` | 3False | guest_marks::MarkRecord, guest_marks::remove_mark, guest_marks::seed_mark | dep sync → access |
| `seed` | `guest_promotions` | 16False | guest_promotions::Holder, guest_promotions::NEXT_GUEST_PROMOTION_ID, guest_promotions::PromotionRecord, guest_promotions::page_promoted, +5 | dep sync → access |
| `seed` | `guest_sources` | 2False | guest_sources::remove_row, guest_sources::seed_row | dep sync → access |
| `seed` | `owner_only` | 8 (test)False | owner_only::OwnerOnlyForm::Closed, owner_only::OwnerOnlyForm::Fn, owner_only::OwnerOnlySources::read, owner_only::row_owner_only | dev-dep sync → access |
| `seed` | `owner_only_marks` | 34False | owner_only_marks::MIRROR_MARKER, owner_only_marks::MIRROR_VERSION, owner_only_marks::any_marked, owner_only_marks::drop_seed_row_hold, +12 | dep sync → access |
| `seed` | `shared_skill_members` | 2False | shared_skill_members::STATE, shared_skill_members::state_key | dep sync → access |
| `seed` | `trust` | 20False | trust::RowTrust, trust::TrustTier, trust::WriteTrust, trust::allow_rules::AllowRuleRecord, +13 | dep sync → access |
| `seed` | `write_receipt` | 3False | write_receipt::ActorColumns, write_receipt::VersionReceipt, write_receipt::WriteReceipt | dep sync → access |
| `seed` | `write_trust` | 1 (test)False | write_trust::WRITE_TRUST_TIER | dev-dep sync → access |

### sync → links (6 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `git_gap_census` | `links` | 1False | links::out_links | dep sync → links |
| `seed` | `code_edges` | 9False | code_edges::EdgeLookup, code_edges::EdgeRecord, code_edges::Table, code_edges::Table::Chunk, +3 | dep sync → links |
| `seed` | `entity_identities` | 5False | entity_identities::IdentityFilter, entity_identities::IdentityRecord, entity_identities::SeedIdentity, entity_identities::remove_identity, +1 | dep sync → links |
| `seed` | `link_queries` | 16False | link_queries::link_temporal::EvidenceInput, link_queries::link_temporal::ManualRelationship, link_queries::link_temporal::ManualRow, link_queries::link_temporal::ManualWriteInput, +9 | dep sync → links |
| `seed` | `links` | 10False | links::LinkRecord, links::LinkScope, links::NEXT_LINK_ID, links::check_link, +2 | dep sync → links |
| `seed` | `wanted_links` | 5False | wanted_links::ID_COUNTER, wanted_links::WantedRecord, wanted_links::remove_wanted, wanted_links::seed_wanted | dep sync → links |

### sync → search (8 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `git_gap_census` | `chunks` | 1False | chunks::segmented | dep sync → search |
| `import_members` | `chunks` | 6False | chunks::ChunkInput, chunks::ChunkRecord, chunks::UpsertChunksOptions, chunks::embedding_dimensions, +1 | dep sync → search |
| `import_members` | `embeddings` | 4False | embeddings::put_chunk_vector, embeddings::read_chunk_vector, embeddings::remove_chunk_vector, embeddings::text_hash | dep sync → search |
| `import_members` | `search` | 1 (test)False | search::SearchOptions::default | dev-dep sync → search |
| `seed` | `chunks` | 12False | chunks::ChunkRecord, chunks::EmbedState, chunks::GetChunksOptions, chunks::NEXT_CHUNK_ID, +2 | dep sync → search |
| `seed` | `embeddings` | 7False | embeddings::InvalidateOptions, embeddings::StaleChunkOptions, embeddings::TakeEmbeddingInput, embeddings::put_take_vector, +2 | dep sync → search |
| `seed` | `keyword` | 2 (test)False | keyword::fold_pending | dev-dep sync → search |
| `seed` | `search` | 1 (test)False | search::SearchOptions::default | dev-dep sync → search |

### sync → facts (8 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `engine_migration` | `facts` | 7False | facts::FactRecord, facts::doctor::every_fact, facts::loops::all_rows, facts::loops::mutes::SUPPRESSION_COLUMNS, +3 | dep sync → facts |
| `git_gap_census` | `facts` | 4False | facts::privacy_allows, facts::source_rows | dep sync → facts |
| `seed` | `chronicle_ledger` | 4False | chronicle_ledger::ChronicleRowInput, chronicle_ledger::SeededLedgerRow, chronicle_ledger::remove_ledger_row, chronicle_ledger::seed_ledger_row | dep sync → facts |
| `seed` | `chronicle_state` | 3 (test)False | chronicle_state::ChronicleLedgerRow, chronicle_state::ChronicleRowKey | dev-dep sync → facts |
| `seed` | `facts` | 51False | facts::COUNTER, facts::FactQuery, facts::FactRecord, facts::InsertFactArgs, +27 | dep sync → facts |
| `seed` | `takes` | 21False | takes::EvidenceInput, takes::NEXT_TAKE_ID, takes::ResolveTakeInput, takes::TakeInput, +7 | dep sync → facts |
| `seed` | `timeline` | 14False | timeline::NEXT_TIMELINE_ID, timeline::TimelineInput, timeline::TimelineOptions, timeline::TimelineRecord, +3 | dep sync → facts |
| `seed` | `timeline_queries` | 1 (test)False | timeline_queries::timestamptz_text | dev-dep sync → facts |

### sync → ops (11 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `engine_migration` | `cli_reads` | 2False | cli_reads::doctor_facts_trust::timeline_entries | facade (call moves up) |
| `git_gap_census` | `cli_reads` | 2False | cli_reads::entities::arrow_text, cli_reads::pg_text::jsonb_value | facade (call moves up) |
| `git_gap_census` | `persistence` | 2False | persistence::all_effects, persistence::list_op_checkpoint_records_in | facade (call moves up) |
| `restore` | `jobs` | 3False | jobs::live_client_ids, jobs::live_job_count, jobs::quarantine_jobs | facade (call moves up) |
| `restore` | `persistence` | 4 (test)False | persistence::ClaimStamp, persistence::PublicationEffectsSpec, persistence::TopologyChangeInsert, persistence::WriteRequestInsert | facade tests |
| `seed` | `cli_reads` | 3 (test)False | cli_reads::export::ExportPageKeyQuery, cli_reads::pg_jsonb | facade tests |
| `seed` | `eval_capture` | 36False | eval_capture::calibration_profiles::LatestProfileSpec, eval_capture::calibration_profiles::NEXT_ID, eval_capture::calibration_profiles::ProfileRecord, eval_capture::calibration_profiles::remove_profile, +30 | facade (call moves up) |
| `seed` | `eval_harness_catalog` | 3 (test)False | eval_harness_catalog::TextScanQuery | facade tests |
| `seed` | `jobs` | 28False | jobs::ExpireScope, jobs::LogInsert, jobs::SeedLog, jobs::SeedReservation, +23 | facade (call moves up) |
| `seed` | `persistence` | 4False | persistence::JobRecord, persistence::SeedJob, persistence::read_page_job, persistence::seed_job | facade (call moves up) |
| `seed` | `telemetry` | 3False | telemetry::RollupRecord, telemetry::remove_rollup, telemetry::self | facade (call moves up) |

### ops → pages (51 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `chat_usage` | `pages` | 1False | pages::next_id | dep ops → pages |
| `cli_reads` | `alias_fanout_reads` | 1False | alias_fanout_reads::reject_nul | dep ops → pages |
| `cli_reads` | `aliases` | 8False | aliases::alias_row_slugs, aliases::alias_row_targets, aliases::alias_rows, aliases::all_alias_rows, +3 | dep ops → pages |
| `cli_reads` | `extraction` | 4False | extraction::guest_sources, extraction::links_extracted_at_us, extraction::owes_link_extraction, extraction::version_us | dep ops → pages |
| `cli_reads` | `generations` | 9False | generations::fact_hidden_by_rederive, generations::page_marked, generations::timeline_hidden_by_rederive | dep ops → pages |
| `cli_reads` | `page_body` | 19False | page_body::ManifestRow, page_body::body_storage_columns, page_body::has_published_facts_slot, page_body::health::Derivation, +10 | dep ops → pages |
| `cli_reads` | `page_extraction_state` | 1False | page_extraction_state::all_states | dep ops → pages |
| `cli_reads` | `page_ops` | 2False | page_ops::restorable_atoms, page_ops::retrievals::last_retrieved_us | dep ops → pages |
| `cli_reads` | `pages` | 83False | pages::PageInput, pages::PageRecord, pages::PutPageOptions, pages::VersionRecord, +6 | dep ops → pages |
| `cli_reads` | `raw_files` | 3False | raw_files::all_file_records, raw_files::page_raw_rows, raw_files::raw_rows_of | dep ops → pages |
| `cli_reads` | `sources` | 31False | sources::DEFAULT_SOURCE, sources::SourceRecord, sources::SourceRow, sources::all_sources, +2 | dep ops → pages |
| `eval_capture` | `cascade` | 1 (test)False | cascade::remove_source_rows | dev-dep ops → pages |
| `eval_capture` | `pages` | 12False | pages::PageInput, pages::PutPageOptions, pages::next_id, pages::read_page, +2 | dep ops → pages |
| `eval_capture` | `sources` | 3False | sources::SourceInput, sources::require_source | dep ops → pages |
| `eval_harness_catalog` | `aliases` | 2False | aliases::DerivedAliasValue | dep ops → pages |
| `eval_harness_catalog` | `page_ops` | 1 (test)False | page_ops::SourceOption | dep ops → pages |
| `eval_harness_catalog` | `pages` | 7False | pages::PageInput, pages::PutPageOptions, pages::SEARCH_TIMELINE | dep ops → pages |
| `jobs` | `pages` | 1False | pages::read_page | dep ops → pages |
| `jobs` | `sources` | 7False | sources::all_sources, sources::read_source, sources::source_key | dep ops → pages |
| `persistence` | `aliases` | 5False | aliases::contextual_retrieval_mode, aliases::corpus_generation, aliases::page_alias_rows | dep ops → pages |
| `persistence` | `cascade` | 2 (test)False | cascade::remove_source_rows | dev-dep ops → pages |
| `persistence` | `generations` | 1False | generations::needs_rederive::marked_at | dep ops → pages |
| `persistence` | `label_door` | 2False | label_door::is_origin | dep ops → pages |
| `persistence` | `page_body` | 3False | page_body::body_key, page_body::read_body_state, page_body::truth_lead | dep ops → pages |
| `persistence` | `page_ops` | 1False | page_ops::PurgeHolds | dep ops → pages |
| `persistence` | `pages` | 79False | pages::PageInput, pages::PageRecord, pages::PageText::null, pages::PutPageOptions, +5 | dep ops → pages |
| `persistence` | `raw_files` | 1False | raw_files::jsonb_order | dep ops → pages |
| `persistence` | `sources` | 61False | sources::SourceInput, sources::SourceInput::default, sources::SourceRecord, sources::all_source_pages, +12 | dep ops → pages |
| `repair_attribution` | `pages` | 1False | pages::all_pages | dep ops → pages |
| `repair_fence_scans` | `page_body` | 1False | page_body::manifest_rows | dep ops → pages |
| `repair_fence_scans` | `pages` | 2False | pages::PageRecord, pages::all_pages | dep ops → pages |
| `repair_plan_scans` | `page_body` | 4False | page_body::in_generation, page_body::manifest_rows, page_body::read_body_state, page_body::tiling | dep ops → pages |
| `repair_plan_scans` | `pages` | 2False | pages::PageRecord, pages::all_pages | dep ops → pages |
| `repair_plan_scans` | `sources` | 2False | sources::all_sources, sources::read_source | dep ops → pages |
| `repair_scans` | `pages` | 2False | pages::PageRecord, pages::all_pages | dep ops → pages |
| `repair_scans` | `raw_files` | 1False | raw_files::page_raw_rows | dep ops → pages |
| `repair_secret_spans` | `aliases` | 2False | aliases::contextual_retrieval_mode, aliases::corpus_generation | dep ops → pages |
| `repair_secret_spans` | `page_body` | 3False | page_body::ShellOptions, page_body::read_body_state | dep ops → pages |
| `repair_secret_spans` | `pages` | 10False | pages::BODY_STORAGE_CHECK, pages::PageInput, pages::PageText::null, pages::PutPageOptions, +5 | dep ops → pages |
| `repair_secret_spans` | `raw_files` | 3False | raw_files::page_raw_rows, raw_files::raw_row_data, raw_files::set_raw_row_data | dep ops → pages |
| `repair_twin_merge` | `aliases` | 1False | aliases::move_twin_page_aliases | dep ops → pages |
| `repair_twin_merge` | `pages` | 5False | pages::TAG_ADDED, pages::TAG_FRONTMATTER, pages::read_page_by_id, pages::tag_change, +1 | dep ops → pages |
| `repair_twin_merge` | `raw_files` | 3False | raw_files::first_page_child_table, raw_files::move_files, raw_files::move_raw_data | dep ops → pages |
| `repair_versions` | `pages` | 5False | pages::PageRecord, pages::VersionRecord, pages::all_pages, pages::read_page_by_id, +1 | dep ops → pages |
| `stats` | `generations` | 1False | generations::needs_rederive::page_marked | dep ops → pages |
| `stats` | `pages` | 8False | pages::PageInput, pages::PageRecord, pages::PageText, pages::PutPageOptions, +4 | dep ops → pages |
| `stats` | `salience` | 1False | salience::emotional_weight | dep ops → pages |
| `stats` | `sources` | 2False | sources::DEFAULT_SOURCE, sources::all_sources | dep ops → pages |
| `telemetry` | `pages` | 1False | pages::next_id | dep ops → pages |
| `volunteer_events` | `page_ops` | 1False | page_ops | dep ops → pages |
| `volunteer_events` | `pages` | 3False | pages, pages::PageInput, pages::PutPageOptions | dep ops → pages |

### ops → access (16 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `cli_reads` | `access_rules` | 3False | access_rules::has_state, access_rules::pending_covers, access_rules::stamped | dep ops → access |
| `cli_reads` | `guest_sources` | 6False | guest_sources::read_guest_row, guest_sources::source_is_guest | dep ops → access |
| `cli_reads` | `owner_only` | 1False | owner_only::owner_only_config | dep ops → access |
| `cli_reads` | `owner_only_marks` | 1False | owner_only_marks::hold | dep ops → access |
| `cli_reads` | `trust` | 12False | trust::RowTrust, trust::TrustPolicy, trust::TrustTier, trust::activation_suppressed, +2 | dep ops → access |
| `cli_reads` | `write_receipt` | 1False | write_receipt::ActorColumns | dep ops → access |
| `jobs` | `access_members` | 2False | access_members::any_member, access_members::member_not_removed | dep ops → access |
| `jobs` | `owner_only` | 1False | owner_only::owner_only_config | dep ops → access |
| `jobs` | `owner_only_marks` | 1False | owner_only_marks::hold | dep ops → access |
| `persistence` | `guest_sources` | 2False | guest_sources::refuse_local_path_on_guest | dep ops → access |
| `persistence` | `owner_only` | 1False | owner_only::owner_only_config | dep ops → access |
| `persistence` | `owner_only_marks` | 1False | owner_only_marks::hold | dep ops → access |
| `persistence` | `shared_skill_publication` | 1False | shared_skill_publication::publication_flag_in | dep ops → access |
| `repair_attribution` | `trust` | 1False | trust::tier_reads::all_versions | dep ops → access |
| `repair_scans` | `owner_only` | 1False | owner_only::OwnerOnlySources | dep ops → access |
| `repair_scans` | `trust` | 1False | trust::withdrawals::has_subject_withdrawal | dep ops → access |

### ops → links (20 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `chat_usage` | `links` | 1False | links::no_nul | dep ops → links |
| `cli_reads` | `link_queries` | 3False | link_queries::ranks, link_queries::retrieval_coverage::served | dep ops → links |
| `cli_reads` | `links` | 11False | links::in_links, links::no_nul, links::out_links | dep ops → links |
| `cli_reads` | `mention_state` | 15False | mention_state::MENTION_COUNT_MARGIN_US, mention_state::alias_due, mention_state::all_statuses, mention_state::mention_due, +3 | dep ops → links |
| `cli_reads` | `wanted_links` | 1False | wanted_links::stale_origin_page_ids | dep ops → links |
| `eval_capture` | `links` | 6False | links::no_nul | dep ops → links |
| `eval_harness_reads` | `links` | 1False | links::no_nul | dep ops → links |
| `jobs` | `links` | 1False | links::no_nul | dep ops → links |
| `persistence` | `entity_identities` | 2False | entity_identities::IdentityLink, entity_identities::all_records | dep ops → links |
| `persistence` | `link_queries` | 6False | link_queries::CoverageScope, link_queries::CoverageScope::default, link_queries::retrieval_coverage::token_match | dep ops → links |
| `persistence` | `links` | 6False | links::in_links, links::no_nul, links::out_links | dep ops → links |
| `repair_scans` | `link_queries` | 2False | link_queries::link_temporal::TransitionRecord, link_queries::link_temporal::all_transitions | dep ops → links |
| `repair_scans` | `links` | 4False | links::LinkRecord, links::in_links, links::origin_page_links, links::out_links | dep ops → links |
| `repair_secret_spans` | `links` | 3False | links::LinkRecord, links::out_links, links::put_link | dep ops → links |
| `repair_twin_merge` | `link_queries` | 5False | link_queries::link_temporal::RelationshipKey, link_queries::link_temporal::TransitionRecord, link_queries::link_temporal::all_transitions, link_queries::link_temporal::delete_transition, +1 | dep ops → links |
| `repair_twin_merge` | `links` | 8False | links::LinkRecord, links::delete_link, links::in_links, links::no_nul, +4 | dep ops → links |
| `repair_versions` | `links` | 1False | links::no_nul | dep ops → links |
| `stats` | `links` | 3False | links::in_links, links::no_nul, links::out_links | dep ops → links |
| `telemetry` | `links` | 1False | links::no_nul | dep ops → links |
| `volunteer_events` | `links` | 1False | links::no_nul | dep ops → links |

### ops → search (11 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `cli_reads` | `chunks` | 19False | chunks::ChunkRecord, chunks::SAFE_FENCE_CHUNKER_VERSION, chunks::keyed_chunks, chunks::read_chunks, +2 | dep ops → search |
| `cli_reads` | `keyword` | 5False | keyword::TRGM_SIMILARITY_THRESHOLD, keyword::real_to_js, keyword::sql_ilike, keyword::sql_like, +1 | dep ops → search |
| `cli_reads` | `page_embedding_budget` | 1False | page_embedding_budget::read_state_reason | dep ops → search |
| `cli_reads` | `search` | 1False | search::slug_matches_hard_exclude | dep ops → search |
| `persistence` | `chunks` | 23False | chunks::ChunkInput, chunks::ChunkInput::default, chunks::ChunkRecord, chunks::UpsertChunksOptions::default, +6 | dep ops → search |
| `persistence` | `embeddings` | 5False | embeddings::read_signature, embeddings::remove_chunk_vector, embeddings::text_hash | dep ops → search |
| `persistence` | `keyword` | 1False | keyword::sql_like | dep ops → search |
| `repair_fence_scans` | `chunks` | 1False | chunks::segmented | dep ops → search |
| `repair_scans` | `chunks` | 2False | chunks::SAFE_FENCE_CHUNKER_VERSION, chunks::segmented | dep ops → search |
| `repair_secret_spans` | `chunks` | 2False | chunks::delete_chunks_matching, chunks::read_chunks | dep ops → search |
| `stats` | `chunks` | 1False | chunks::read_chunks | dep ops → search |

### ops → facts (27 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `cli_reads` | `facts` | 45False | facts::OwnerOnlyCache, facts::OwnerOnlySources, facts::PrivacyPolicy, facts::hidden_by_deleted_page, +16 | dep ops → facts |
| `cli_reads` | `takes` | 2False | takes::all_takes, takes::read_take | dep ops → facts |
| `cli_reads` | `timeline` | 7False | timeline::TimelineRecord, timeline::eligible_page, timeline::event_visible | dep ops → facts |
| `eval_capture` | `facts` | 15False | facts::FactRecord, facts::fact_exists, facts::fact_key, facts::like, +4 | dep ops → facts |
| `eval_capture` | `timeline_queries` | 1False | timeline_queries::timestamptz_text | dep ops → facts |
| `eval_harness_catalog` | `facts` | 1 (test)False | facts::FactRecord::default | dev-dep ops → facts |
| `eval_harness_reads` | `facts` | 2False | facts::for_each_source_fact, facts::read_fact | dep ops → facts |
| `jobs` | `dream` | 2False | dream::jsonb, dream::jsonb_check | dep ops → facts |
| `jobs` | `facts` | 25False | facts::jsonb_time, facts::like, facts::purge_probe::ProbeCell, facts::purge_probe::ProbeRow, +2 | dep ops → facts |
| `jobs` | `timeline_queries` | 6False | timeline_queries::jsonb_field_text, timeline_queries::jsonb_text, timeline_queries::timestamptz_text | dep ops → facts |
| `persistence` | `facts` | 22False | facts::FactRecord, facts::InsertFactsArgs, facts::NewFactInput, facts::fact_fingerprint, +13 | dep ops → facts |
| `persistence` | `timeline` | 1False | timeline::TimelineRecord | dep ops → facts |
| `persistence` | `timeline_queries` | 3False | timeline_queries::jsonb_field_text, timeline_queries::jsonb_text | dep ops → facts |
| `repair_attribution` | `facts` | 2False | facts::read_fact, facts::source_rows | dep ops → facts |
| `repair_scans` | `facts` | 5False | facts::PrivacyPolicy, facts::md5_hex, facts::privacy::page_guarded, facts::privacy::page_hidden_with, +1 | dep ops → facts |
| `repair_scans` | `timeline` | 1False | timeline::TimelineRecord | dep ops → facts |
| `repair_secret_spans` | `facts` | 4False | facts::FactRecord, facts::read_fact, facts::source_rows, facts::write_fact | dep ops → facts |
| `repair_secret_spans` | `takes` | 3False | takes::TakeRecord, takes::page_takes, takes::rewrite_take_column | dep ops → facts |
| `repair_secret_spans` | `timeline` | 1False | timeline::TimelineRecord | dep ops → facts |
| `repair_secret_spans` | `timeline_queries` | 3False | timeline_queries::page_and_event_entries, timeline_queries::redaction_dedup_rows, timeline_queries::rewrite_timeline_column | dep ops → facts |
| `repair_twin_merge` | `facts` | 2False | facts::entity_rows, facts::write_fact | dep ops → facts |
| `repair_twin_merge` | `timeline_queries` | 2False | timeline_queries::move_twin_timeline, timeline_queries::twin_timeline_reference | dep ops → facts |
| `stats` | `facts` | 7False | facts::OwnerOnlyCache, facts::PrivacyPolicy, facts::count_unexpired, facts::purge_probe::ProbeCell, +2 | dep ops → facts |
| `stats` | `takes` | 1False | takes::all_takes | dep ops → facts |
| `stats` | `timeline` | 1False | timeline::TimelineOptions | dep ops → facts |
| `telemetry` | `facts` | 3False | facts::purge_probe::ProbeCell, facts::purge_probe::ProbeRow | dep ops → facts |
| `volunteer_events` | `facts` | 3False | facts::purge_probe::ProbeCell, facts::purge_probe::ProbeRow | dep ops → facts |

### ops → sync (1 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `jobs` | `seed` | 1False | seed::MANIFEST | dep ops → sync |

