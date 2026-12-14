# Rust store crate boundaries: the gbrain-store split plan

Status: **plan, not built.** The owner approved it on Dec 5, 2026: the physical split of
`rust/crates/gbrain-store` waits until the Rust engine work branch (`rust-engine/main`) is on
master. Until then, nothing moves. A CI check
(`rust/scripts/check-store-boundaries.mjs`) stops new imports across the boundaries below, so
the split does not grow while it waits.

Every number here was measured on `origin/rust-engine/main` at `d840700ca2` (Dec 5, 2026,
2:29 PM PST) unless a row is marked otherwise. The branch tree and master have the same 151
top-level store modules.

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
| core | The storage substrate: the `Kv` trait and its redb, fjall and OCC backends, key layout and keyspace catalog, errors, time and ids (`Env`), store format, jsonb helpers, transactions, the write journal, config, snapshots, verify, and the three page hooks. After the split it also holds `StoreCore` (below). | `(root)`, `commit_profile`, `config`, `env`, `error`, `fingerprint_fixture`, `fjall_kv`, `format`, `journal`, `jsonb`, `jsonb_exact`, `keyed_index`, `keys`, `keyspaces`, `kv`, `occ_kv`, `page_columns`, `page_index`, `page_projection`, `pg_input`, `redb_kv`, `relations`, `snapshot`, `swap_fence`, `test_support`, `transactions`, `verify`, `withdrawal_context`, `write_watch` |
| pages | Pages and the sources they live in: page records, segmented bodies, aliases and renames, versions and withdrawals, raw files, derived generations, extraction state, salience, the page write guards, list reads, and the delete cascade lists. | `alias_fanout_reads`, `aliases`, `cascade`, `cycle_window`, `derivation_walks`, `extract_bookkeeping`, `extraction`, `field_usage`, `generations`, `label_door`, `large_page`, `list_reads`, `meeting_pages`, `moved_page_reads`, `page_body`, `page_extraction_state`, `page_mutation_reads`, `page_ops`, `page_withdrawals`, `pages`, `purge_version_bodies`, `raw_files`, `reason_tombstones`, `repair_page_reads`, `salience`, `schema_detect`, `slug_spelling_repair`, `slug_spellings`, `source_cr_mode`, `sources`, `version_prune`, `write_guards`, `write_misc` |
| access | Who may read and write: trust tiers and write provenance, the write gate, access rules, policies and members, owner-only sources and marks, guest data, the secret store, shared skills, and write receipts and attribution. | `access_flag`, `access_key_split`, `access_member_links`, `access_members`, `access_migrations`, `access_policy`, `access_read_log`, `access_rules`, `federation_exposure`, `guest_marks`, `guest_promotions`, `guest_sources`, `owner_only`, `owner_only_marks`, `page_visibility`, `read_shared`, `secret_store`, `shared_skill_catalog`, `shared_skill_members`, `shared_skill_publication`, `trust`, `write_attribution`, `write_receipt`, `write_scope`, `write_trust` |
| links | The graph: links and graph reads, derived links, edge proposals, code edges, mentions, entity identities and identity reviews, wanted links. | `code_edges`, `edge_proposals`, `entity_identities`, `file_claims`, `identity_auto`, `identity_reviews`, `link_queries`, `link_slug_reads`, `links`, `mention_state`, `remote_links`, `wanted_links` |
| search | Retrieval: chunks, the keyword index and postings, embeddings and the embedding ledger, vector search, retrieval feedback. | `chunk_queries`, `chunks`, `embedding_catalog`, `embedding_install`, `embeddings`, `keyword`, `legacy_postings`, `page_embedding_budget`, `retrieval_feedback`, `search`, `vectors` |
| facts | Memory over time: facts and their supersession chains, takes, timeline and the Life Chronicle reads, the chronicle ledger, dream state, contradictions, ontology, sessions, and the remember and forget reads. | `chronicle_ledger`, `chronicle_reads`, `chronicle_state`, `concept_rebuild`, `contradictions`, `dream`, `dream_config`, `dream_reads`, `drift_conflicts`, `facts`, `handover_reads`, `memory_mutation_reads`, `ontology`, `question_reads`, `session_state`, `tail_reads`, `takes`, `timeline`, `timeline_queries` |
| sync | Bringing data in: the shadow seed from another engine, page import, restore safety, engine migration, the Git-gap census, content setup. | `content_setup`, `engine_migration`, `git_gap_census`, `import_members`, `restore`, `retire_hold`, `seed`, `synopsis_tier` |
| ops | Running the brain: the persistence coordinator tables, the job queue, the repair scans, telemetry, chat usage and budgets, stats, eval capture and harness reads, and the typed CLI reads. | `budget_ledger`, `chat_usage`, `cli_reads`, `eval_capture`, `eval_harness_catalog`, `eval_harness_reads`, `jobs`, `people_promotions`, `persistence`, `repair_attribution`, `repair_failed_writes`, `repair_fence_scans`, `repair_plan_scans`, `repair_scans`, `repair_secret_spans`, `repair_twin_merge`, `repair_versions`, `stats`, `telemetry`, `volunteer_events` |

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
allowlist (`rust/scripts/store-boundaries/allowlist.tsv`) records **683 module pairs** with
**8,884 resolved import sites**. Counts of module pairs per domain pair (row imports column; **bold**
means against the target order). Resolution now counts use-site references and glob bindings, so
import-site totals differ from the old lexical count without a runtime dependency change:

| From \ to | pages | access | links | search | facts | sync | ops |
|---|---|---|---|---|---|---|---|
| core | **21** | **9** | **2** | **10** | **1** | **2** | **5** |
| pages | · | **33** | **21** | **20** | **30** | **2** | **20** |
| access | 35 | · | **7** | **3** | **22** | **2** | **16** |
| links | 27 | 1 | · | **5** | **13** | **1** | **6** |
| search | 29 | 6 | **3** | · | **10** | **1** | **1** |
| facts | 46 | 33 | 16 | 9 | · | **1** | **20** |
| sync | 23 | 14 | 6 | 8 | 8 | · | **11** |
| ops | 50 | 16 | 19 | 11 | 27 | 1 | · |

| Kind | Module pairs | Import sites | Lands in |
|---|---:|---:|---|
| Allowed direction | 385 | 6,429 | A crate dependency (`dep`), or a dev-dependency when only tests use it (`dev-dep`). |
| Against the order, the importer is in `core` | 50 | 325 | The facade (wiring): `Store::open` and the hook lists are built where every domain is visible. |
| Against the order, only types or constants imported | 18 | 103 | `core`: the type moves down so both sides can see it. |
| Against the order, only pure Postgres-semantics helpers (and types) imported | 26 | 105 | `core`: the helper moves down (`cli_reads::pg_text`, `pg_jsonb`, `pg_case`, `timeline_queries::timestamptz_text`, `jsonb_field_text`, `dream::int4`, `jsonb_check`, `facts::like`). |
| Against the order, other functions imported | 189 | 1,858 | The facade (the call moves up), or a hook trait in `core` that the higher crate implements and the facade registers. |
| Against the order, tests only | 15 | 64 | The facade crate's tests, which see every domain. |

Appendix A lists every pair with the crate it lands in.

### 4.1 The patterns behind the back edges

Most of the 298 pairs against the order follow four patterns. The split step for a domain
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
- **Macro-generated paths** other than literal `$crate` paths, which are checked. General macro expansion and type-directed method calls require compiler analysis.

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
| 3 | `gbrain-store-access` | 50 |
| 4 | `gbrain-store-links` and `gbrain-store-search` (independent, either order) | 25 and 15 |
| 5 | `gbrain-store-facts` | 21 |
| 6 | `gbrain-store-sync` | 11 |
| 7 | `gbrain-store-ops`; `gbrain-store` is now only the facade | 0 |

Each step changes no behaviour: the Rust unit tests, the engine parity suite and the CLI
parity test stay green, and the step deletes the allowlist rows its crate no longer needs.
Once a domain is its own crate, Cargo enforces its boundary, and the check covers only what
is still in `gbrain-store`. After step 7 the check retires.

## 7. The check

`rust/scripts/check-store-boundaries.mjs` runs first in the `checks` job of
`.github/workflows/rust-engine.yml`, the path-filtered Rust workflow, with
the runner's Node and no Rust toolchain. It:

1. tokenizes declared modules and plain sibling module-path targets. Comments and documentation strings do not create dependencies;
2. resolves lexical aliases, explicit and glob imports, re-exports, and strict attribute paths before choosing the owner domain;
3. checks nested test modules under their enclosing domain and root test modules under the root facade;
4. rejects new unallowlisted pairs, unmapped modules, missing sources, and unsupported forms with named diagnostics.

**What the checker covers:** ordinary `use` imports, aliases, explicit and glob re-exports (including an enum split by `cfg`), and attribute paths in every module reached from `lib.rs`. A `use` item inside macro arguments or a `macro_rules!` body (for example in `thread_local!` or `assert_eq!`) also resolves the paths beside it, and it counts as an import, so the generated-item ban applies to it; other macro-argument tokens never create bindings. Code is test code under an outer `#[cfg(test)]` or an inner `#![cfg(test)]`. A file module declared inside a block in `lib.rs` is a top-level module and needs a domain. A `use` of another crate (`use serde_json::Value`) names an external item, not a store dependency; an external item reached through a local module (`crate::facts::Value`) still depends on that module. Traversal has explicit work limits. Everything else is a banned form below or a numbered known limit. Before it reads a module file, the checker confirms that the file's real path is a regular file under `rust/`; a symlink that leaves `rust/` reports `source_outside_rust`, and a FIFO, a directory or any other file that is not a regular file reports `source_not_file`, so neither is ever read.

**Threat model:** this guard catches honest cross-domain imports in our own code, not a hostile author. A new spelling in a banned class is a defect. A resolver gap outside those classes is a named limit unless real-tree-style code can bypass the guard.

**Banned forms:** source `include!` and aliases; non-plain or non-sibling module paths; `macro_use` and `macro_export` in any form; `extern crate self`; empty `any()`/`all()` cfg predicates; cross-domain `crate::`/`$crate::` macro-body paths; macro bodies naming `include` or invoking `$metavar!`; imports of macro-generated items (including generated identifier names and names a macro re-exports with `use`); macro-body use/path metavariable segments; path attributes inside macro tokens; every module declaration inside macro definitions or macro arguments, in any spelling; `pub use` inside macro tokens; serde metadata inside macro tokens; macro re-exports; `use` globs rooted at `crate`, `self` or `super` and `use crate` aliases in a `macro_rules!` body; `super::` paths in a crate-root `macro_rules!` body; a macro repetition group that supplies a macro name (`$($m)* !(...)`) or a path root (`$($c)* :: x`); the keyword-shaped raw identifiers `r#in`, `r#as`, `r#const`, `r#mut` and `r#return`; and any `.rs` file under the crate's `src/` that no plain module declaration reaches from `lib.rs`. Each refusal names its class. The one existing macro re-export exception is exactly `pub(super) use need;` in `src/seed/follow/remove_core.rs`. The only existing path attribute is `#[path = "jsonb_exact_tests.rs"]`. The 27 `include_str!` calls load data, not Rust source, and remain allowed.

Serde path strings must fully match `^(::)?[A-Za-z_][A-Za-z0-9_]*(::[A-Za-z_][A-Za-z0-9_]*)*$`. Whitespace, comments, raw identifiers and escapes reject. A leading `::` rejects, except in `crate = "::serde"`, which names an external crate. An attribute is serde metadata only when it contains a `serde(...)` group. Bare names resolve lexically and unresolved bare names reject, except prelude and primitive type names (`String`, `Vec`, `Option`, `Result`, `Box`, `bool`, `char`, `str`, `f32`, `f64`, and the `u`/`i` integer types) in `from`, `try_from`, `into` and `remote`. `with` and `crate` use the module namespace; `from`, `try_from`, `into` and `remote` use the type namespace; callbacks use the value namespace. `bound`, nested `serialize`/`deserialize` strings, and generic `from`/`try_from`/`into` types such as `Option<u32>` or `Vec<crate::facts::Fact>` use type-text scanning: a qualified path rooted in this crate (`crate::`, `self::`, `super::`, or a name in scope) must resolve exactly; a path into another crate (`serde::Serialize`) or a type parameter (`T::Item`) is not a store dependency; raw identifiers, escapes and leading absolute paths reject. Prose-only keys are `doc`, `note`, `reason`, `expected`, `message`, `should_panic`, `rename`, `rename_all`, `rename_all_fields`, `alias`, `tag`, `content`, `expecting`, and `borrow`.

The count changes from 8,591 to 8,585 on the same source tree. Six redundant site records disappear after namespace-aware candidate deduplication: `jsonb_exact_tests.rs:1 -> cli_reads`, `pages.rs:745,786 -> trust`, `facts.rs:159 -> trust`, `facts.rs:2724 -> trust`, and `generations.rs:1756 -> cli_reads`. Other records still cover these references. The same 685 owner pairs remain allowed and in use. No runtime Rust file or allowance changes.

**Known limits** (named, not fixed):

1. A visibility-restricted re-export (`pub(self)`, `pub(crate)`, `pub(in ...)`) counts as public. A restricted glob re-export can falsely reject; use explicit imports. Nested lookup does not carry every consumer visibility context.
2. A lowercase enum or type alias with the same name as a glob-imported module is still rejected (fail-closed row R2b.1). Use UpperCamelCase for the enum or alias, which rustc already warns about, or rename it.
3. A re-export inside macro tokens whose visibility is a `$v:vis` metavariable or a long `pub(in ...)` path, such as `pub(in super::super) use`, is not refused. Master has the same gap, and the real tree has no macro re-export outside the one listed exception.
4. Windows: cross-drive `isAbsolute` confinement is not checked, and child modules of a `mod.rs` file are looked up through a `/mod.rs` suffix that native Windows paths do not match, so on Windows those children also report `unloaded_source`. CI runs the check on Linux only.
5. The allowlist must equal the frozen baseline, but the check does not compare shrinkage against Git history.
6. The scanner does not implement general macro expansion, associated-type resolution, or type-directed calls. The tokenizer drops raw prefixes, so `r#in::`, `r#as::`, `r#const::`, `r#mut::` and `r#return::` could drop a qualified path under a root glob; those five spellings are now refused (`banned_raw_keyword_path`). Other raw prefixes on keyword-shaped identifiers can falsely reject.
7. Two chained `use ... as` aliases inside one macro's arguments, such as `wrap! { use crate as c; use c as d; fn f(_: d::facts::Record) {} }`, are not followed, so a path through the second alias is not checked. The master checker has the same gap.
8. An outside-crate type that one domain imports with `pub use` (for example `pub use std::time::Duration;` in `facts`), and that another module re-exports with `*`, loses its owning domain. A consumer that names it through the re-exporting module is not checked against the first domain. An honest author can write this shape. The master checker has the same gap, and the follow-up fixes this limit first.
9. A `*` re-export that exists only in test builds (`#[cfg(test)] pub use crate::facts::*;`) beside a production item of the same name is checked only against the production item. An unconditional consumer can then depend on the other domain in test builds with no diagnostic. An honest author can write this shape. The master checker has the same gap, and the follow-up fixes this limit first.
10. A macro called through a rename (`use make as other; other!();`) is not matched to its definition, so a `*` import of a module that holds items generated by that macro is not refused (`banned_generated_item_import`). The macro-body and macro-argument path bans still apply. The master checker has the same gap.
11. A macro called only from inside another macro is not matched either, with the same effect as limit 10. The master checker has the same gap.
12. Text in an attribute value that names no path, such as `#[must_use = "call crate::facts::record first"]`, is read as a path and can falsely reject. The master checker accepts it. The follow-up fixes it.
13. `#[serde(with = "helper")]`, where `helper` is a module imported from an outside crate (`use chrono::serde::ts_seconds;`), falsely rejects with `bare_attribute_path`. Write the full path (`chrono::serde::ts_seconds`) instead. The master checker accepts it. The follow-up fixes it.
14. `--allowlist` and `--edges` print their rows and exit 0 even when source analysis finds errors, such as a missing child module, so a regenerated allowlist can be incomplete. Run the plain check first: it fails on the same tree. The follow-up makes both modes fail.

Note: in `--edges`, a `#[cfg(test)]` field marks the later fields of the same struct as test-only, so a pair used only by such a field can be listed as test-only. The output is the same at `ab59b7069e48`.

An attribute before a macro definition or an item-level macro invocation applies only to that macro, not to the next item. A glob import of an enum brings in only that enum's variants. A deliberate macro trick that a later review finds is listed as a named limit in the pull request.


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
`rust/scripts/store-boundaries/*.tsv`), then sort and merge the outputs.

**Allowance ratchet.** `baseline.tsv` freezes the 685 pairs known at this guard's baseline. CI
requires the live allowlist to be an exact, in-use subset of that file: it rejects duplicate
allowlist or Appendix pairs, requires every allowlist pair to have a live resolved import,
requires exact pair-set equality between the allowlist and Appendix A, and caps the set at 685.
Thus a change cannot replace a removed allowance with an unrelated pair, and the set can only
shrink. Removing an old import is not disallowed: remove its matching allowlist and Appendix A
rows in the same change, and the smaller matching set passes. The frozen subset alone cannot
detect removal followed by reintroduction of the same baseline-allowed pair; that needs a
comparison with the Git base reference. The baseline corrects the old count from 680 to 685;
five dependencies already existed but the old resolver hid their owners. Known loss: the
ratchet starts five higher than the old file claimed. No runtime dependency changes belong to
this guard fix.

### Named inputs for the crate split

- `chunk_queries` → `owner_only`: `facts::OwnerOnlySources` re-exports `owner_only::OwnerOnlySources`; search needs the access-owned filter snapshot.
- `memory_mutation_reads` → `generations`: `facts::hidden_by_rederive` re-exports `generations::fact_hidden_by_rederive`; fact reads need the pages-owned generation check.
- `question_reads` → `generations`: the same `facts::hidden_by_rederive` re-export supplies the generation visibility check.
- `timeline_queries` → `trust`: `timeline::TimelineTrust` passes through `timeline::tier` to `trust::RowTrust`; timeline reads need access-owned trust metadata.
- `timeline_queries` → `write_receipt`: `timeline::TimelineReceipt` re-exports `write_receipt::WriteReceipt`; timeline reads need access-owned receipt metadata.

Each pair is pre-existing, hidden by the old resolver. The crate split must assign an explicit
access or pages dependency or move the relevant shared contract, rather than hide the pair again.

**Adding a pair.** If a change needs a new cross-domain import, first try to move the code
into the domain that owns it or take the item from `core`. If the plan agrees with the new
edge, add the pair to `allowlist.tsv` and its row to Appendix A in the same PR.

## Appendix A: every cross-domain import today

One row per module pair. "Sites" counts import sites; "(test)" means only test code
imports it; † marks a pair found only on master (`origin/master` at `29663f434c`). "Lands
in" says where the import goes after the split: `dep A → B` is a crate dependency,
`dev-dep` a test-only dependency, `facade` the `gbrain-store` facade crate, `core` the
`gbrain-store-core` crate.

### core → pages (21 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `(root)` | `page_body` | 2 | `page_body::purge_record::backfill_source_index`, `page_body::purge_record::judge_at_open` | facade (wiring) |
| `(root)` | `sources` | 1 | `sources::seed_default_source` | facade (wiring) |
| `journal` | `pages` | 15 | `PageInput`, `PutPageOptions`, `PutPageOptions::default`, `pages::PageInput`, +9 | facade (wiring) |
| `journal` | `sources` | 5 | `DEFAULT_SOURCE`, `require_source`, `sources::DEFAULT_SOURCE`, `sources::require_source` | facade (wiring) |
| `jsonb` | `pages` | 6 (test) | `PageInput`, `PutPageOptions::default`, `ReadScope::default`, `pages::PageInput`, +2 | facade tests |
| `keyed_index` | `alias_fanout_reads` | 3 (test) | `TitleQuery`, `alias_fanout_reads::TitleQuery` | facade tests |
| `keyed_index` | `page_body` | 10 | `page_body::MANIFEST`, `page_body::STAGING_TEXT`, `page_body::from_hex` | facade (wiring) |
| `keyed_index` | `page_ops` | 3 (test) | `DuplicateQuery`, `page_ops::DuplicateQuery` | facade tests |
| `keyed_index` | `pages` | 31 | `*`, `PageInput`, `PageRecord`, `PutPageOptions`, +8 | facade (wiring) |
| `keyed_index` | `sources` | 2 (test) | `SourceInput`, `sources::SourceInput` | facade tests |
| `page_columns` | `aliases` | 1 | `aliases::page_columns` | facade (wiring) |
| `page_columns` | `extraction` | 1 | `extraction::page_columns` | facade (wiring) |
| `page_columns` | `page_body` | 1 | `page_body::page_columns` | facade (wiring) |
| `page_columns` | `pages` | 12 | `*`, `PageFilters::default`, `PageInput`, `PageInput::default`, +8 | facade (wiring) |
| `page_columns` | `salience` | 1 | `salience::page_columns` | facade (wiring) |
| `page_index` | `page_ops` | 1 | `page_ops::reindex_page` | facade (wiring) |
| `page_index` | `pages` | 13 | `PageInput`, `PageInput::default`, `PageRecord`, `PutPageOptions::default`, +7 | facade (wiring) |
| `page_projection` | `pages` | 9 | `PageInput`, `PageInput::default`, `PageRecord`, `PutPageOptions::default`, +3 | facade (wiring) |
| `swap_fence` | `pages` | 4 (test) | `PageInput`, `PutPageOptions`, `pages::PageInput`, `pages::PutPageOptions` | facade tests |
| `transactions` | `pages` | 21 (test) | `pages::PageInput`, `pages::next_id` | facade tests |
| `transactions` | `sources` | 3 | `*`, `sources`, `sources::read_source` | facade (wiring) |

### core → access (9 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `(root)` | `access_flag` | 4 | `access_flag::AssumedFlagRead::wrap`, `access_flag::FlaggingWriter`, `access_flag::record_scan_done`, `access_flag::scan_at_open` | facade (wiring) |
| `(root)` | `access_key_split` | 1 | `access_key_split::split_token_secret_from_member_links` | facade (wiring) |
| `(root)` | `owner_only_marks` | 7 | `owner_only_marks::AssumedHeldRead::wrap`, `owner_only_marks::DroppedMirrorRead::wrap`, `owner_only_marks::NATIVE_VERSION`, `owner_only_marks::check_mirror_at_open`, +3 | facade (wiring) |
| `(root)` | `shared_skill_members` | 1 | `shared_skill_members::seed_state` | facade (wiring) |
| `(root)` | `trust` | 3 | `trust::WriteTrust` | facade (wiring) |
| `(root)` | `write_scope` | 2 | `write_scope::ScopeGuardWriter::new`, `write_scope::WriteScope` | facade (wiring) |
| `(root)` | `write_trust` | 6 | `write_trust::WriteContextSlot`, `write_trust::WriteContextSlot::default`, `write_trust::stamp_context::open` | facade (wiring) |
| `config` | `access_flag` | 3 | `access_flag::RESTRICTIONS_PRESENT_KEY`, `access_flag::assumed_config` | facade (wiring) |
| `page_columns` | `trust` | 1 | `trust::page_columns` | facade (wiring) |

### core → links (2 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `keyed_index` | `link_queries` | 16 | `ApplyTemporalInput`, `CoverageScope`, `GraphScope::default`, `KeysForOriginInput`, +8 | facade (wiring) |
| `keyed_index` | `links` | 5 (test) | `AddLinkOptions`, `AddLinkOptions::default`, `RemoveLinkOptions::default`, `links::AddLinkOptions`, +1 | facade tests |

### core → search (10 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `(root)` | `chunks` | 1 | `chunks::fold_format_1_stats` | facade (wiring) |
| `(root)` | `keyword` | 22 | `keyword::Builder`, `keyword::Builder::start`, `keyword::IndexingWriter::new`, `keyword::KeywordIndexReport`, +13 | facade (wiring) |
| `(root)` | `legacy_postings` | 2 | `legacy_postings::DROPPED_AT_FORMAT`, `legacy_postings::delete_all` | facade (wiring) |
| `(root)` | `vectors` | 4 | `vectors::VectorCache`, `vectors::VectorCache::default` | facade (wiring) |
| `journal` | `chunks` | 1 | `chunks::read_chunks` | facade (wiring) |
| `keyed_index` | `chunks` | 4 (test) | `ChunkInput`, `UpsertChunksOptions`, `chunks::ChunkInput`, `chunks::UpsertChunksOptions` | facade tests |
| `keyed_index` | `embeddings` | 4 | `embeddings::bump_generation`, `embeddings::has_chunk_vector`, `embeddings::is_generation_key` | facade (wiring) |
| `keyed_index` | `keyword` | 2 | `keyword::pg_lower` | facade (wiring) |
| `page_index` | `keyword` | 1 | `keyword::reindex_page` | facade (wiring) |
| `verify` | `keyword` | 4 | `keyword`, `keyword::read_index_state`, `keyword::verify_index` | facade (wiring) |

### core → facts (1 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `(root)` | `facts` | 1 | `facts::key_split::split_take_purges_from_loop_mutes` | facade (wiring) |

### core → sync (2 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `(root)` | `seed` | 7 | `seed::MANIFEST`, `seed::RESEED_STEPS`, `seed::carry_over_format_5`, `seed::mark_seeded_at_open`, +1 | facade (wiring) |
| `snapshot` | `seed` | 9 | `*`, `MANIFEST`, `SeedManifest`, `relation_digest_stream_until`, +5 | facade (wiring) |

### core → ops (5 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `(root)` | `persistence` | 1 | `persistence::projection_queue::compact_format_2_jobs` | facade (wiring) |
| `fingerprint_fixture` | `cli_reads` | 4 (test) | `cli_reads::pg_text::is_pg_space`, `cli_reads::pg_text::lower_char`, `is_pg_space`, `lower_char` | facade tests |
| `journal` | `persistence` | 2 | `persistence::fill_request_columns`, `persistence::guard_deferred_transition` | facade (wiring) |
| `jsonb_exact` | `cli_reads` | 61 | `*`, `Jsonb`, `Jsonb::Array`, `Jsonb::Bool`, +13 | facade (wiring) |
| `page_projection` | `persistence` | 1 | `persistence::queue_page_projection` | facade (wiring) |

### pages → access (33 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `aliases` | `trust` | 10 | `*`, `TrustPolicy::parse`, `TrustTable::Facts`, `TrustTable::Pages`, +4 | core (type moves down) |
| `aliases` | `write_trust` | 1 | `write_trust::stamp_context::open` | facade (call moves up) |
| `cascade` | `guest_marks` | 1 | `guest_marks::remove_page_rows` | facade (call moves up) |
| `cascade` | `guest_promotions` | 1 | `guest_promotions::remove_page_rows` | facade (call moves up) |
| `cascade` | `guest_sources` | 3 | `guest_sources::read_guest_row`, `guest_sources::remove_source_rows`, `guest_sources::source_is_guest` | facade (call moves up) |
| `cascade` | `secret_store` | 7 | `SecretEntryInsert`, `SecretOccurrenceInsert`, `secret_store::SecretEntryInsert`, `secret_store::SecretOccurrenceInsert`, +3 | facade (call moves up) |
| `cascade` | `trust` | 5 | `WriteTrust`, `trust::WriteTrust`, `trust::WriteTrust::default`, `trust::label_guards::remove_page_rows`, +1 | facade (call moves up) |
| `extraction` | `guest_sources` | 1 | `guest_sources::source_is_guest` | facade (call moves up) |
| `generations` | `access_flag` | 7 (test) | `FLAG`, `access_flag::RESTRICTIONS_PRESENT_KEY` | facade tests |
| `label_door` | `trust` | 9 | `LabelGuardRecord`, `label_guards::put`, `label_guards::read`, `label_guards::remove`, +4 | facade (call moves up) |
| `list_reads` | `owner_only` | 5 | `*`, `OwnerOnlyForm`, `OwnerOnlySources::read`, `owner_only::OwnerOnlyForm`, +1 | core (type moves down) |
| `list_reads` | `trust` | 17 | `*`, `EVENT`, `EVENTS`, `EventRecord`, +11 | facade (call moves up) |
| `page_body` | `trust` | 8 | `*`, `WithdrawalMatcher`, `WithdrawalMatcher::load`, `trust::fingerprint::WithdrawalMatcher`, +2 | facade (call moves up) |
| `page_mutation_reads` | `access_rules` | 3 | `access_rules::AccessRuleRecord`, `access_rules::folder_rules`, `folder_rules` | facade (call moves up) |
| `page_mutation_reads` | `owner_only` | 2 | `OwnerOnlySources::read`, `owner_only::OwnerOnlySources` | core (type moves down) |
| `page_ops` | `secret_store` | 3 | `secret_store::page_occurrence_ids`, `secret_store::purge_for_deleted_pages` | facade (call moves up) |
| `page_ops` | `trust` | 17 | `*`, `TrustPolicy`, `TrustPolicy::parse`, `TrustTier::stored`, +3 | facade (call moves up) |
| `page_withdrawals` | `trust` | 3 | `*`, `trust::withdrawals::under_subject`, `under_subject` | facade (call moves up) |
| `pages` | `access_flag` | 1 | `access_flag::mark_restricted` | facade (call moves up) |
| `pages` | `guest_sources` | 7 | `GuardOp::Insert`, `GuardOp::Update`, `guard_page`, `guest_sources::GuardOp`, +2 | facade (call moves up) |
| `pages` | `owner_only_marks` | 1 | `owner_only_marks::mark_before_delete` | facade (call moves up) |
| `pages` | `trust` | 45 | `OriginStamp::Keep`, `OriginStamp::Set`, `StampRow::Insert`, `StampRow::Update`, +15 | facade (call moves up) |
| `pages` | `write_receipt` | 14 | `*`, `ActorColumns::is_empty`, `RevisionReceipt`, `RevisionReceipt::default`, +7 | facade (call moves up) |
| `pages` | `write_scope` | 1 | `write_scope::grant::page_upsert` | facade (call moves up) |
| `pages` | `write_trust` | 4 | `write_trust::stamp_context::current` | facade (call moves up) |
| `salience` | `trust` | 6 | `*`, `TrustPolicy::parse`, `TrustTier::stored`, `trust::TrustPolicy`, +1 | core (type moves down) |
| `sources` | `guest_sources` | 1 | `guest_sources::refuse_local_path_on_guest` | facade (call moves up) |
| `sources` | `owner_only` | 8 | `owner_only::owner_only_config`, `owner_only_config` | facade (call moves up) |
| `sources` | `owner_only_marks` | 9 | `held`, `owner_only_marks::held`, `owner_only_marks::hold` | facade (call moves up) |
| `sources` | `trust` | 2 | `trust::write_gate::remove_source_holds` | facade (call moves up) |
| `write_misc` | `guest_sources` | 1 | `guest_sources::refuse_local_path_on_guest` | facade (call moves up) |
| `write_misc` | `owner_only` | 1 | `owner_only::owner_only_config` | facade (call moves up) |
| `write_misc` | `owner_only_marks` | 1 | `owner_only_marks::hold` | facade (call moves up) |

### pages → links (21 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `cascade` | `code_edges` | 3 | `code_edges::remove_chunk_rows`, `code_edges::remove_page_rows`, `code_edges::remove_source_rows` | facade (call moves up) |
| `cascade` | `edge_proposals` | 1 | `edge_proposals::remove_page_rows` | facade (call moves up) |
| `cascade` | `entity_identities` | 1 | `entity_identities::remove_page_rows` | facade (call moves up) |
| `cascade` | `link_queries` | 2 | `link_queries::link_temporal::remove_page_rows`, `link_queries::remove_source_rows` | facade (call moves up) |
| `cascade` | `mention_state` | 2 | `mention_state::remove_page_rows`, `mention_state::remove_source_rows` | facade (call moves up) |
| `cascade` | `wanted_links` | 1 | `wanted_links::remove_page_rows` | facade (call moves up) |
| `extract_bookkeeping` | `links` | 4 | `*`, `links::no_nul`, `no_nul` | facade (call moves up) |
| `generations` | `links` | 67 | `*`, `links::no_nul`, `no_nul` | facade (call moves up) |
| `label_door` | `links` | 6 | `in_links`, `links::in_links`, `links::no_nul`, `no_nul` | facade (call moves up) |
| `list_reads` | `link_queries` | 4 | `*`, `all_links`, `link_queries::all_links` | facade (call moves up) |
| `meeting_pages` | `links` | 4 | `links::no_nul`, `no_nul` | facade (call moves up) |
| `moved_page_reads` | `links` | 6 | `links::no_nul`, `no_nul` | facade (call moves up) |
| `page_body` | `links` | 18 | `*`, `links::no_nul`, `no_nul` | facade (call moves up) |
| `page_ops` | `links` | 10 | `*`, `links::in_links`, `links::no_nul`, `no_nul` | facade (call moves up) |
| `page_ops` | `mention_state` | 1 | `mention_state::scrub_purged_entries` | facade (call moves up) |
| `pages` | `links` | 5 | `links::no_nul`, `links::remove_page_links` | facade (call moves up) |
| `raw_files` | `links` | 21 | `*`, `links::no_nul`, `no_nul` | facade (call moves up) |
| `salience` | `links` | 4 | `*`, `links::no_nul`, `no_nul` | facade (call moves up) |
| `slug_spelling_repair` | `link_slug_reads` | 3 | `link_slug_reads::source_pages`, `source_pages` | facade (call moves up) |
| `slug_spellings` | `link_slug_reads` | 3 | `link_slug_reads::source_pages`, `source_pages` | facade (call moves up) |
| `sources` | `link_slug_reads` | 4 | `link_slug_reads::source_pages`, `source_pages` | facade (call moves up) |

### pages → search (20 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `aliases` | `embeddings` | 1 | `embeddings::reset_page_vectors` | facade (call moves up) |
| `cascade` | `chunks` | 6 (test) | `ChunkInput`, `UpsertChunksOptions::default`, `chunks::ChunkInput`, `chunks::UpsertChunksOptions`, +1 | facade tests |
| `cascade` | `embeddings` | 2 | `embeddings::remove_chunk_rows`, `embeddings::remove_page_rows` | facade (call moves up) |
| `cascade` | `retrieval_feedback` | 9 | `EventPageInput`, `RatingBatchInput`, `RatingTargetInput`, `RetrievalEventInput`, +5 | facade (call moves up) |
| `cascade` | `vectors` | 2 | `vectors::remove_chunk_rows`, `vectors::remove_page_rows` | facade (call moves up) |
| `extraction` | `embeddings` | 1 | `embeddings::signature_key` | facade (call moves up) |
| `list_reads` | `chunks` | 7 | `*`, `chunks::keyed_chunks`, `chunks::segmented`, `keyed_chunks`, +1 | facade (call moves up) |
| `list_reads` | `keyword` | 13 | `*`, `keyword::plainto_tsquery_simple`, `keyword::sql_like`, `keyword::to_tsvector_simple`, +7 | facade (call moves up) |
| `page_body` | `chunk_queries` | 6 (test) | `ChunkReadScope::default`, `FrozenHit`, `FrozenHitsInput`, `chunk_queries::ChunkReadScope`, +2 | facade tests |
| `page_body` | `chunks` | 49 | `*`, `ChunkRecord`, `EmbedState`, `SegmentChunkInput`, +20 | facade (call moves up) |
| `page_body` | `embeddings` | 3 | `embeddings::put_chunk_vector`, `embeddings::read_chunk_vector`, `embeddings::text_hash` | facade (call moves up) |
| `page_ops` | `chunks` | 6 | `chunks::ChunkInput`, `chunks::ChunkInput::default`, `chunks::UpsertChunksOptions::default`, `chunks::read_chunks` | facade (call moves up) |
| `page_ops` | `retrieval_feedback` | 1 | `retrieval_feedback::scrub_purged_slugs` | facade (call moves up) |
| `page_ops` | `search` | 1 | `search::slug_matches_hard_exclude` | facade (call moves up) |
| `pages` | `chunks` | 20 | `*`, `ChunkInput`, `SAFE_FENCE_CHUNKER_VERSION`, `auto_chunks`, +9 | facade (call moves up) |
| `pages` | `embeddings` | 1 | `embeddings::clear_page_signature` | facade (call moves up) |
| `pages` | `keyword` | 9 | `*`, `TRGM_SIMILARITY_THRESHOLD`, `keyword::TRGM_SIMILARITY_THRESHOLD`, `keyword::check_page_vector`, +5 | facade (call moves up) |
| `pages` | `search` | 1 | `search::slug_matches_hard_exclude` | facade (call moves up) |
| `sources` | `chunks` | 2 | `chunks::read_chunks`, `read_chunks` | facade (call moves up) |
| `sources` | `retrieval_feedback` | 2 | `retrieval_feedback::remove_source_rows` | facade (call moves up) |

### pages → facts (30 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `alias_fanout_reads` | `facts` | 5 | `*`, `PrivacyPolicy`, `facts::PrivacyPolicy`, `facts::page_hidden`, +1 | facade (call moves up) |
| `aliases` | `facts` | 19 | `*`, `EachRow`, `OwnerOnlyCache::default`, `PrivacyPolicy`, +8 | core (type moves down) |
| `cascade` | `chronicle_state` | 2 | `chronicle_state::remove_page_rows`, `chronicle_state::remove_source_rows` | facade (call moves up) |
| `cascade` | `facts` | 4 | `facts::loops::remove_source_rows`, `facts::reconcile::remove_page_rows`, `facts::remove_source_rows`, `facts::rename_slug_rows` | facade (call moves up) |
| `cascade` | `takes` | 7 | `TakeNudgeFilter`, `takes::nudges::TakeNudgeFilter`, `takes::nudges::TakeNudgeInput`, `takes::nudges::remove_source_rows`, +3 | facade (call moves up) |
| `generations` | `dream` | 12 | `*`, `dream::int4`, `dream::jsonb_check`, `int4`, +1 | core (helper moves down) |
| `generations` | `facts` | 46 | `*`, `DerivationRef`, `EachRow`, `FactRecord`, +17 | facade (call moves up) |
| `generations` | `takes` | 4 | `takes::fk_failed`, `takes::read_take` | facade (call moves up) |
| `generations` | `timeline` | 1 | `timeline::TimelineRecord` | core (type moves down) |
| `label_door` | `facts` | 8 | `chronicle_depth`, `declared_slugs`, `facts::chronicle_depth`, `facts::declared_slugs`, +2 | facade (call moves up) |
| `label_door` | `timeline_queries` | 2 | `jsonb_field_text`, `timeline_queries::jsonb_field_text` | core (helper moves down) |
| `list_reads` | `facts` | 14 | `*`, `PrivacyPolicy`, `facts::PrivacyPolicy`, `facts::page_hidden`, +6 | facade (call moves up) |
| `list_reads` | `takes` | 5 | `*`, `all_takes`, `real_out`, `takes::all_takes`, +1 | facade (call moves up) |
| `page_body` | `facts` | 71 | `*`, `EachRow`, `ProbeCell`, `ProbeCell::Bytes`, +15 | facade (call moves up) |
| `page_mutation_reads` | `facts` | 11 | `PrivacyPolicy`, `facts::PrivacyPolicy`, `facts::page_hidden`, `facts::page_hidden_with`, +2 | facade (call moves up) |
| `page_ops` | `facts` | 18 | `*`, `OwnerOnlyCache`, `OwnerOnlyCache::default`, `PrivacyPolicy`, +4 | facade (call moves up) |
| `page_ops` | `takes` | 1 | `takes::proposals::remove_for_slugs` | facade (call moves up) |
| `page_withdrawals` | `facts` | 7 | `*`, `FactPurgeInsert`, `facts::purge_ledger::FactPurgeInsert`, `facts::purge_ledger::purges_under_subject`, +1 | facade (call moves up) |
| `page_withdrawals` | `timeline_queries` | 1 | `timeline_queries::timestamptz_text` | core (helper moves down) |
| `pages` | `facts` | 23 | `*`, `PrivacyPolicy`, `facts::PrivacyPolicy`, `facts::PrivacyPolicy::default`, +6 | facade (call moves up) |
| `pages` | `timeline` | 1 | `timeline::remove_page_timeline` | facade (call moves up) |
| `pages` | `timeline_queries` | 1 | `timeline_queries::remove_event_projections` | facade (call moves up) |
| `raw_files` | `facts` | 29 | `*`, `EachRow`, `PrivacyPolicy`, `ProbeCell::exact`, +12 | facade (call moves up) |
| `salience` | `facts` | 10 | `*`, `OwnerOnlyCache`, `OwnerOnlyCache::default`, `PrivacyPolicy`, +2 | core (type moves down) |
| `salience` | `takes` | 17 | `*`, `TakeRecord`, `all_takes`, `page_takes`, +7 | facade (call moves up) |
| `schema_detect` | `facts` | 1 | `facts::like` | core (helper moves down) |
| `sources` | `facts` | 1 | `facts::source_rows` | facade (call moves up) |
| `sources` | `timeline_queries` | 2 | `jsonb_field_text`, `timeline_queries::jsonb_field_text` | core (helper moves down) |
| `write_guards` | `facts` | 1 | `facts::privacy::EDGE_SPACE` | core (type moves down) |
| `write_misc` | `facts` | 2 | `access_readers`, `facts::privacy::access_readers` | facade (call moves up) |

### pages → sync (2 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `generations` | `seed` | 1 | `seed::raise_counter` | facade (call moves up) |
| `list_reads` | `import_members` | 2 (test) | `PageOriginRefresh`, `import_members::PageOriginRefresh` | facade tests |

### pages → ops (20 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `cascade` | `eval_capture` | 1 | `eval_capture::calibration_profiles::remove_source_rows` | facade (call moves up) |
| `cascade` | `persistence` | 1 | `persistence::remove_notifier_source_rows` | facade (call moves up) |
| `cascade` | `volunteer_events` | 3 | `VolunteerEventInput`, `volunteer_events::VolunteerEventInput`, `volunteer_events::remove_source_rows` | facade (call moves up) |
| `generations` | `cli_reads` | 26 | `*`, `cli_reads::doctor_facts_trust::timeline_entries`, `cli_reads::pg_jsonb`, `cli_reads::pg_text::jsonb_text`, +9 | facade (call moves up) |
| `generations` | `telemetry` | 1 | `telemetry::pg_timestamptz_text` | facade (call moves up) |
| `list_reads` | `cli_reads` | 16 | `*`, `btrim`, `cli_reads::pg_text::btrim`, `cli_reads::pg_text::fm_text`, +7 | facade (call moves up) |
| `meeting_pages` | `cli_reads` | 7 | `cli_reads::pg_text::fm_text`, `cli_reads::pg_text::jsonb_text`, `cli_reads::pg_text::pg_lower`, `fm_text`, +1 | core (helper moves down) |
| `page_body` | `cli_reads` | 11 | `*`, `cli_reads::pg_text::jsonb_text`, `cli_reads::pg_text::pg_lower`, `jsonb_text`, +1 | core (helper moves down) |
| `page_body` | `persistence` | 1 (test) | `persistence::WriteRequestInsert` | facade tests |
| `page_ops` | `cli_reads` | 6 | `*`, `cli_reads::pg_text::pg_lower`, `cli_reads::reads::retired`, `pg_lower`, +1 | facade (call moves up) |
| `page_ops` | `eval_capture` | 1 | `eval_capture::remove_retrieved_slugs` | facade (call moves up) |
| `page_ops` | `persistence` | 4 | `list_op_checkpoint_records_in`, `persistence::identity_downgrade_open`, `persistence::list_op_checkpoint_records_in`, `persistence::origin_parked` | facade (call moves up) |
| `page_ops` | `volunteer_events` | 1 | `volunteer_events::scrub_purged_slugs` | facade (call moves up) |
| `purge_version_bodies` | `cli_reads` | 2 | `cli_reads::pg_text::pg_lower`, `pg_lower` | core (helper moves down) |
| `sources` | `cli_reads` | 1 | `cli_reads::pg_text::jsonb_text` | core (helper moves down) |
| `sources` | `eval_capture` | 2 | `eval_capture::remove_source_retrieved_slugs` | facade (call moves up) |
| `sources` | `jobs` | 1 | `jobs::remove_oauth_source_rows` | facade (call moves up) |
| `sources` | `persistence` | 6 | `TopologyWrite`, `persistence::TopologyWrite`, `persistence::delete_op_checkpoint_in`, `persistence::list_op_checkpoint_records_in`, +2 | facade (call moves up) |
| `sources` | `volunteer_events` | 2 | `volunteer_events::remove_source_rows` | facade (call moves up) |
| `write_guards` | `persistence` | 1 | `persistence::is_source_claimed` | facade (call moves up) |

### access → pages (35 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `access_flag` | `pages` | 7 | `PageInput`, `PageRecord`, `PutPageOptions`, `pages::PageInput`, +3 | dep access → pages |
| `access_policy` | `pages` | 11 | `*`, `PageInput`, `PageInput::default`, `PutPageOptions::default`, +4 | dep access → pages |
| `access_policy` | `sources` | 4 | `*`, `read_source`, `sources::read_source` | dep access → pages |
| `access_read_log` | `pages` | 6 | `*`, `all_pages`, `pages::all_pages`, `pages::next_id`, +2 | dep access → pages |
| `federation_exposure` | `pages` | 5 | `PageRecord`, `pages::PageRecord`, `pages::versions_of`, `versions_of` | dep access → pages |
| `guest_marks` | `pages` | 4 | `PageRecord`, `pages::PageRecord`, `pages::read_page`, `read_page` | dep access → pages |
| `guest_promotions` | `pages` | 17 | `*`, `PageInput`, `PageRecord`, `PutPageOptions`, +8 | dep access → pages |
| `guest_promotions` | `sources` | 2 (test) | `SourceInput`, `sources::SourceInput` | dev-dep access → pages |
| `guest_sources` | `pages` | 4 | `*`, `pages::read_page`, `pages::read_page_by_id`, `read_page` | dep access → pages |
| `guest_sources` | `sources` | 5 | `*`, `read_source`, `sources::SourceInput`, `sources::read_source` | dep access → pages |
| `owner_only_marks` | `generations` | 6 | `*`, `derived_closure`, `generations::DerivationInputsArgs`, `generations::derived_closure` | dep access → pages |
| `owner_only_marks` | `pages` | 17 | `*`, `PageInput`, `PageRecord`, `PutPageOptions`, +7 | dep access → pages |
| `owner_only_marks` | `sources` | 15 (test) | `SourceInput`, `sources::DEFAULT_SOURCE`, `sources::SourceInput`, `sources::read_source`, +1 | dev-dep access → pages |
| `owner_only` | `generations` | 7 | `generations::DerivationInputsArgs`, `generations::has_inputs`, `generations::lineage_reaches`, `has_inputs`, +1 | dep access → pages |
| `owner_only` | `pages` | 8 | `PageRecord`, `pages::PageInput`, `pages::PageRecord`, `pages::read_page_by_id`, +1 | dep access → pages |
| `owner_only` | `sources` | 5 | `all_sources`, `read_source`, `sources::all_sources`, `sources::read_source` | dep access → pages |
| `page_visibility` | `pages` | 8 | `pages::read_page`, `pages::scope_sources`, `read_page`, `scope_sources` | dep access → pages |
| `read_shared` | `sources` | 2 | `all_sources`, `sources::all_sources` | dep access → pages |
| `secret_store` | `page_body` | 2 | `page_body::read_body_state` | dep access → pages |
| `secret_store` | `pages` | 17 | `*`, `PageRecord`, `pages::PageRecord`, `pages::read_page`, +3 | dep access → pages |
| `secret_store` | `sources` | 4 | `*`, `read_source`, `sources::read_source` | dep access → pages |
| `shared_skill_catalog` | `sources` | 1 | `sources::all_sources` | dep access → pages |
| `shared_skill_members` | `sources` | 1 | `sources::all_sources` | dep access → pages |
| `shared_skill_publication` | `sources` | 2 | `sources::all_sources` | dep access → pages |
| `trust` | `cascade` | 2 (test) | `cascade::remove_source_rows` | dev-dep access → pages |
| `trust` | `generations` | 1 | `generations::page_marked` | dep access → pages |
| `trust` | `page_body` | 7 | `*`, `page_body::purge_scan::page_is_segmented`, `page_body::segmented_reference`, `page_is_segmented`, +1 | dep access → pages |
| `trust` | `pages` | 141 | `*`, `PageInput`, `PageInput::default`, `PageRecord`, +23 | dep access → pages |
| `trust` | `sources` | 47 | `*`, `SourceInput`, `SourceInput::default`, `all_sources`, +8 | dep access → pages |
| `trust` | `version_prune` | 3 | `*`, `PAGE_INLINE_MAX_BYTES`, `version_prune::PAGE_INLINE_MAX_BYTES` | dep access → pages |
| `write_attribution` | `pages` | 13 | `*`, `PageInput`, `PutPageOptions::default`, `VersionRecord`, +6 | dep access → pages |
| `write_attribution` | `sources` | 3 (test) | `SourceInput`, `SourceInput::default`, `sources::SourceInput` | dev-dep access → pages |
| `write_scope` | `page_body` | 2 | `page_body::BODY` | dep access → pages |
| `write_scope` | `pages` | 15 | `*`, `PageInput`, `PageInput::default`, `PutPageOptions`, +6 | dep access → pages |
| `write_scope` | `sources` | 12 | `SourceInput`, `SourceInput::default`, `sources::SourceInput`, `sources::read_source` | dep access → pages |

### access → links (7 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `access_read_log` | `links` | 3 | `*`, `links::no_nul`, `no_nul` | facade (call moves up) |
| `guest_marks` | `links` | 2 | `links::no_nul`, `no_nul` | facade (call moves up) |
| `guest_promotions` | `links` | 3 | `*`, `links::no_nul`, `no_nul` | facade (call moves up) |
| `guest_sources` | `links` | 4 | `*`, `links::no_nul`, `no_nul` | facade (call moves up) |
| `owner_only_marks` | `links` | 5 | `*`, `AddLinkOptions`, `in_links`, `links::AddLinkOptions`, +1 | facade (call moves up) |
| `trust` | `link_queries` | 8 | `*`, `all_links`, `link_queries::all_links`, `link_queries::link_temporal::transitions_owned_by`, +3 | facade (call moves up) |
| `trust` | `links` | 90 | `*`, `LinkRecord`, `links::LinkRecord`, `links::no_nul`, +3 | facade (call moves up) |

### access → search (3 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `owner_only_marks` | `keyword` | 1 (test) | `keyword::KeywordOptions` | facade tests |
| `owner_only` | `keyword` | 2 (test) | `KeywordOptions`, `keyword::KeywordOptions` | facade tests |
| `trust` | `embeddings` | 2 | `embeddings::signature_key`, `signature_key` | facade (call moves up) |

### access → facts (22 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `federation_exposure` | `facts` | 4 | `facts::names_no_readers_or_rules`, `facts::privacy_allows`, `names_no_readers_or_rules`, `privacy_allows` | facade (call moves up) |
| `guest_promotions` | `concept_rebuild` | 2 (test) | `StatedKindLists::default`, `concept_rebuild::StatedKindLists` | facade tests |
| `guest_promotions` | `facts` | 5 | `*`, `OwnerOnlyCache::default`, `PrivacyPolicy`, `facts::OwnerOnlyCache`, +1 | core (type moves down) |
| `owner_only_marks` | `facts` | 3 | `facts::InsertFactArgs`, `facts::InsertFactsArgs`, `facts::ROW` | core (type moves down) |
| `owner_only_marks` | `takes` | 3 | `takes::TakeInput`, `takes::page_takes` | facade (call moves up) |
| `owner_only_marks` | `timeline` | 4 | `timeline::AddTimelineOptions`, `timeline::TimelineInput`, `timeline::TimelineRecord`, `timeline::remove_entry` | facade (call moves up) |
| `owner_only` | `facts` | 7 | `concept_inputs`, `facts::FactQuery`, `facts::InsertFactsArgs`, `facts::concept_inputs`, +2 | facade (call moves up) |
| `owner_only` | `takes` | 2 | `read_take`, `takes::read_take` | facade (call moves up) |
| `owner_only` | `timeline_queries` | 2 | `jsonb_field_text`, `timeline_queries::jsonb_field_text` | core (helper moves down) |
| `page_visibility` | `facts` | 14 | `PrivacyPolicy`, `facts::PrivacyPolicy`, `facts::page_hidden`, `facts::privacy_allows`, +4 | facade (call moves up) |
| `trust` | `facts` | 212 | `*`, `EachRow`, `FactPurgeInsert`, `FactRecord`, +80 | facade (call moves up) |
| `trust` | `memory_mutation_reads` | 11 | `RemoteFloor`, `WithdrawalClaimQuery`, `floor_hides`, `memory_mutation_reads::RemoteFloor`, +4 | facade (call moves up) |
| `trust` | `takes` | 35 | `*`, `TakeRecord`, `all_takes`, `page_takes`, +10 | facade (call moves up) |
| `trust` | `timeline` | 5 | `TimelineRecord`, `timeline::TimelineRecord` | core (type moves down) |
| `trust` | `timeline_queries` | 4 | `*`, `jsonb_field_text`, `timeline_queries::jsonb_field_text` | core (helper moves down) |
| `write_attribution` | `facts` | 11 | `*`, `InsertFactArgs`, `OwnerOnlyCache::default`, `PrivacyPolicy`, +7 | facade (call moves up) |
| `write_attribution` | `takes` | 7 | `*`, `TakeInput`, `take_at`, `takes::TakeInput`, +1 | facade (call moves up) |
| `write_attribution` | `timeline` | 10 | `*`, `AddTimelineOptions::default`, `TimelineInput`, `TimelineOptions::default`, +5 | core (type moves down) |
| `write_scope` | `facts` | 4 | `facts::FactRecord`, `facts::fact_key` | facade (call moves up) |
| `write_scope` | `takes` | 3 | `takes::TakeRecord`, `takes::read_take`, `takes::take_at` | facade (call moves up) |
| `write_scope` | `timeline` | 8 (test) | `AddTimelineOptions::default`, `TimelineInput`, `TimelineInput::default`, `timeline::AddTimelineOptions`, +1 | facade tests |
| `write_trust` | `facts` | 4 | `*`, `FenceContext`, `facts::FenceContext` | core (type moves down) |

### access → sync (2 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `owner_only_marks` | `seed` | 4 | `seed::MANIFEST`, `seed::row_mark_dropped` | facade (call moves up) |
| `owner_only` | `seed` | 1 (test) | `seed::SeedRow` | facade tests |

### access → ops (16 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `access_members` | `jobs` | 1 | `jobs::bind_token_member` | facade (call moves up) |
| `access_read_log` | `telemetry` | 7 | `*`, `int4_param`, `parse_timestamp`, `telemetry::int4_param`, +1 | facade (call moves up) |
| `guest_sources` | `cli_reads` | 1 | `cli_reads::import::config_says_guest` | facade (call moves up) |
| `read_shared` | `cli_reads` | 2 | `btrim`, `cli_reads::pg_text::btrim` | core (helper moves down) |
| `secret_store` | `cli_reads` | 4 | `*`, `cli_reads::pg_text::timestamptz_text`, `timestamptz_text` | core (helper moves down) |
| `secret_store` | `repair_secret_spans` | 1 | `repair_secret_spans::page_stores` | facade (call moves up) |
| `shared_skill_publication` | `cli_reads` | 3 | `cli_reads::pg_text::jsonb_text`, `jsonb_text` | core (helper moves down) |
| `shared_skill_publication` | `jobs` | 1 | `jobs::cycle_lock_ids` | facade (call moves up) |
| `shared_skill_publication` | `persistence` | 2 | `persistence::activation_blocker`, `persistence::pending_skill_revisions` | facade (call moves up) |
| `trust` | `cli_reads` | 9 | `cli_reads::doctor_facts_trust::timeline_entries`, `cli_reads::pg_text::fm_text`, `cli_reads::pg_text::jsonb_value`, `cli_reads::pg_text::pg_lower`, +3 | facade (call moves up) |
| `trust` | `eval_capture` | 2 | `ReviewQueueOp::Enqueue`, `eval_capture::decide_proposals::ReviewQueueOp` | core (type moves down) |
| `trust` | `persistence` | 3 | `parse_timestamptz`, `persistence::all_requests`, `persistence::parse_timestamptz` | facade (call moves up) |
| `write_attribution` | `persistence` | 3 | `*`, `persistence::uuid_param`, `uuid_param` | facade (call moves up) |
| `write_scope` | `cli_reads` | 3 | `*`, `cli_reads::pg_text::jsonb_text`, `jsonb_text` | core (helper moves down) |
| `write_scope` | `jobs` | 7 | `LockAcquire`, `LockHolder`, `jobs::LockAcquire`, `jobs::LockHolder`, +2 | facade (call moves up) |
| `write_scope` | `persistence` | 3 | `persistence::brain_managed_in`, `persistence::is_brain_mode_key` | facade (call moves up) |

### links → pages (27 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `code_edges` | `pages` | 18 | `*`, `PageInput`, `PageInput::default`, `PageRecord`, +11 | dep links → pages |
| `code_edges` | `sources` | 5 | `*`, `read_source`, `sources::SourceInput`, `sources::read_source` | dep links → pages |
| `edge_proposals` | `extraction` | 1 | `extraction::links_extracted_at_us` | dep links → pages |
| `edge_proposals` | `pages` | 16 | `PageRecord`, `next_id`, `pages::PageRecord`, `pages::next_id`, +2 | dep links → pages |
| `entity_identities` | `alias_fanout_reads` | 7 | `alias_fanout_reads::reject_nul`, `reject_nul` | dep links → pages |
| `entity_identities` | `pages` | 10 | `PageRecord`, `pages::PageRecord`, `pages::read_page`, `pages::read_page_by_id`, +2 | dep links → pages |
| `identity_auto` | `pages` | 10 | `*`, `PageRecord`, `pages::PageRecord`, `pages::read_page_by_id`, +1 | dep links → pages |
| `identity_reviews` | `alias_fanout_reads` | 9 | `*`, `alias_fanout_reads::reject_nul`, `reject_nul` | dep links → pages |
| `identity_reviews` | `pages` | 16 | `*`, `PageRecord`, `all_pages`, `is_retired`, +5 | dep links → pages |
| `identity_reviews` | `sources` | 3 | `*`, `read_source`, `sources::read_source` | dep links → pages |
| `link_queries` | `generations` | 21 | `*`, `generations::atom_reads::held_atom_inputs`, `generations::needs_rederive::page_marked`, `held_atom_inputs`, +1 | dep links → pages |
| `link_queries` | `page_body` | 2 | `page_body::segmented_body_flags`, `page_body::truth_lead` | dep links → pages |
| `link_queries` | `pages` | 133 | `*`, `PageRecord`, `all_pages`, `clean`, +12 | dep links → pages |
| `link_queries` | `sources` | 18 | `*`, `SourceRecord`, `all_sources`, `read_source`, +4 | dep links → pages |
| `link_slug_reads` | `aliases` | 2 | `aliases::read_slug_alias`, `read_slug_alias` | dep links → pages |
| `link_slug_reads` | `pages` | 5 | `PageRecord`, `pages::PageRecord`, `pages::read_page`, `read_page` | dep links → pages |
| `links` | `generations` | 4 | `generations::needs_rederive::page_marked`, `page_marked` | dep links → pages |
| `links` | `pages` | 26 | `*`, `PageRecord`, `clean`, `double_option`, +9 | dep links → pages |
| `links` | `sources` | 9 | `DEFAULT_SOURCE`, `all_sources`, `sources::DEFAULT_SOURCE`, `sources::all_sources` | dep links → pages |
| `mention_state` | `aliases` | 5 | `aliases::delete_page_derived_aliases`, `aliases::delete_source_derived_aliases`, `aliases::insert_derived_alias_row`, `aliases::source_derived_alias_rows` | dep links → pages |
| `mention_state` | `page_body` | 1 | `page_body::purge_scan::page_is_segmented` | dep links → pages |
| `mention_state` | `pages` | 27 | `*`, `PageRecord`, `all_pages`, `pages::PageRecord`, +5 | dep links → pages |
| `mention_state` | `sources` | 6 | `*`, `all_sources`, `read_source`, `sources::SourceInput`, +2 | dep links → pages |
| `remote_links` | `pages` | 7 | `PageRecord`, `pages::PageRecord`, `pages::read_page`, `pages::read_page_by_id`, +2 | dep links → pages |
| `wanted_links` | `cascade` | 1 (test) | `cascade::remove_source_rows` | dev-dep links → pages |
| `wanted_links` | `pages` | 24 | `*`, `PageInput`, `PageRecord`, `PutPageOptions`, +11 | dep links → pages |
| `wanted_links` | `sources` | 6 | `*`, `SourceInput`, `read_source`, `sources::SourceInput`, +1 | dep links → pages |

### links → access (1 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `link_queries` | `trust` | 24 | `*`, `AmendmentsQuery`, `TrustPolicy`, `TrustPolicy::parse`, +5 | dep links → access |

### links → search (5 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `code_edges` | `chunks` | 7 (test) | `ChunkInput`, `ChunkInput::default`, `UpsertChunksOptions`, `UpsertChunksOptions::default`, +2 | facade tests |
| `link_queries` | `chunk_queries` | 2 | `chunk_queries::safe_chunks`, `safe_chunks` | facade (call moves up) |
| `link_queries` | `chunks` | 18 | `*`, `SAFE_FENCE_CHUNKER_VERSION`, `chunks::SAFE_FENCE_CHUNKER_VERSION`, `chunks::in_live_body`, +8 | facade (call moves up) |
| `link_queries` | `keyword` | 7 | `*`, `is_alnum_char`, `keyword::FtsConfig::parse`, `keyword::parser::is_alnum_char`, +2 | facade (call moves up) |
| `link_queries` | `search` | 1 | `search::slug_matches_hard_exclude` | facade (call moves up) |

### links → facts (13 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `code_edges` | `dream` | 5 | `*`, `dream::jsonb_check`, `jsonb_check` | core (helper moves down) |
| `code_edges` | `takes` | 11 | `*`, `fk_failed`, `int4`, `not_null`, +3 | facade (call moves up) |
| `code_edges` | `timeline_queries` | 3 | `*`, `jsonb_field_text`, `timeline_queries::jsonb_field_text` | core (helper moves down) |
| `edge_proposals` | `dream` | 2 | `dream::int4`, `int4` | core (helper moves down) |
| `entity_identities` | `facts` | 5 | `PrivacyPolicy`, `facts::PrivacyPolicy`, `facts::page_hidden`, `page_hidden` | facade (call moves up) |
| `identity_reviews` | `facts` | 5 | `*`, `PrivacyPolicy`, `facts::PrivacyPolicy`, `facts::page_hidden`, +1 | facade (call moves up) |
| `link_queries` | `facts` | 53 | `*`, `OwnerOnlyCache`, `OwnerOnlyCache::default`, `PrivacyPolicy`, +4 | facade (call moves up) |
| `link_queries` | `takes` | 4 | `takes::fk_failed` | facade (call moves up) |
| `link_queries` | `timeline_queries` | 2 | `jsonb_field_text`, `timeline_queries::jsonb_field_text` | core (helper moves down) |
| `links` | `facts` | 10 | `*`, `PrivacyPolicy`, `facts::PrivacyPolicy`, `facts::page_hidden`, +1 | facade (call moves up) |
| `mention_state` | `facts` | 8 | `ProbeCell::text`, `ProbeRow`, `facts::like`, `facts::purge_probe::ProbeCell`, +1 | core (helper moves down) |
| `remote_links` | `facts` | 8 | `PrivacyPolicy`, `facts::PrivacyPolicy`, `facts::page_hidden`, `facts::privacy_allows`, +2 | facade (call moves up) |
| `wanted_links` | `facts` | 2 | `facts::PrivacyPolicy`, `facts::page_hidden` | facade (call moves up) |

### links → sync (1 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `link_queries` | `seed` | 1 | `seed::raise_counter` | facade (call moves up) |

### links → ops (6 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `identity_reviews` | `cli_reads` | 5 | `*`, `cli_reads::entities::is_collapsed`, `cli_reads::pg_text::timestamptz_text`, `is_collapsed`, +1 | facade (call moves up) |
| `identity_reviews` | `persistence` | 1 | `persistence::projection_queue::parse_timestamptz` | facade (call moves up) |
| `link_queries` | `cli_reads` | 10 | `*`, `cli_reads::pg_text::fm_text`, `cli_reads::pg_text::is_pg_space`, `cli_reads::pg_text::pg_lower`, +5 | core (helper moves down) |
| `link_queries` | `persistence` | 5 | `*`, `activation_started_us`, `persistence::activation_started_us`, `persistence::queued_jobs`, +1 | facade (call moves up) |
| `link_queries` | `stats` | 4 | `EntityTypeFilter`, `stats::EntityTypeFilter` | core (type moves down) |
| `mention_state` | `cli_reads` | 2 | `cli_reads::pg_text::fm_value`, `cli_reads::pg_text::pg_lower` | core (helper moves down) |

### search → pages (29 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `chunk_queries` | `aliases` | 1 | `aliases::contextual_retrieval_mode` | dep search → pages |
| `chunk_queries` | `generations` | 7 | `*`, `generations::needs_rederive::page_marked`, `page_marked` | dep search → pages |
| `chunk_queries` | `page_body` | 5 | `SegmentedPageMeta`, `ShellOptions`, `page_body::SegmentedPageMeta`, `page_body::ShellOptions`, +1 | dep search → pages |
| `chunk_queries` | `pages` | 98 | `*`, `PageInput`, `PageInput::default`, `PageRecord`, +19 | dep search → pages |
| `chunk_queries` | `sources` | 13 | `*`, `DEFAULT_SOURCE`, `read_source`, `sources::DEFAULT_SOURCE`, +1 | dep search → pages |
| `chunks` | `cascade` | 5 | `cascade::remove_chunk_rows`, `cascade::tests::FIRED` | dep search → pages |
| `chunks` | `pages` | 61 | `*`, `PageInput`, `PageInput::default`, `PageRecord`, +15 | dep search → pages |
| `chunks` | `sources` | 12 | `*`, `DEFAULT_SOURCE`, `sources::DEFAULT_SOURCE`, `sources::read_source` | dep search → pages |
| `embedding_catalog` | `aliases` | 1 | `aliases::contextual_retrieval_mode` | dep search → pages |
| `embedding_catalog` | `pages` | 4 | `pages::all_pages` | dep search → pages |
| `embedding_catalog` | `sources` | 3 | `all_sources`, `sources::all_sources` | dep search → pages |
| `embedding_install` | `pages` | 2 | `pages::read_page_by_id`, `read_page_by_id` | dep search → pages |
| `embeddings` | `aliases` | 2 | `aliases::contextual_retrieval_mode`, `aliases::seed_cr_state` | dep search → pages |
| `embeddings` | `generations` | 5 | `*`, `generations::needs_rederive::page_marked`, `page_marked` | dep search → pages |
| `embeddings` | `page_body` | 3 | `page_body::segmented_body_bytes`, `page_body::segmented_reference` | dep search → pages |
| `embeddings` | `pages` | 24 | `*`, `PageInput`, `PageRecord`, `PutPageOptions`, +8 | dep search → pages |
| `embeddings` | `sources` | 9 | `*`, `DEFAULT_SOURCE`, `read_source`, `sources::DEFAULT_SOURCE`, +2 | dep search → pages |
| `embeddings` | `version_prune` | 2 | `PAGE_INLINE_MAX_BYTES`, `version_prune::PAGE_INLINE_MAX_BYTES` | dep search → pages |
| `keyword` | `generations` | 8 | `*`, `generations::needs_rederive::page_marked`, `page_marked` | dep search → pages |
| `keyword` | `page_body` | 8 | `page_body::BODY`, `page_body::BodyFlipInput`, `page_body::ManifestRow`, `page_body::SegmentTextInput`, +3 | dep search → pages |
| `keyword` | `page_ops` | 2 (test) | `PurgeOptions::default`, `page_ops::PurgeOptions` | dev-dep search → pages |
| `keyword` | `pages` | 150 | `*`, `PageInput`, `PageInput::default`, `PageRecord`, +22 | dep search → pages |
| `keyword` | `sources` | 10 | `*`, `read_source`, `sources::DEFAULT_SOURCE`, `sources::SourceInput`, +1 | dep search → pages |
| `legacy_postings` | `pages` | 6 (test) | `PageInput`, `PutPageOptions`, `pages::PageInput`, `pages::PutPageOptions` | dev-dep search → pages |
| `page_embedding_budget` | `pages` | 12 | `*`, `PageInput`, `PageInput::default`, `PutPageOptions::default`, +6 | dep search → pages |
| `retrieval_feedback` | `pages` | 8 | `*`, `PageInput`, `PutPageOptions::default`, `pages`, +4 | dep search → pages |
| `vectors` | `generations` | 7 | `*`, `generations::needs_rederive::MarkRederiveArgs`, `generations::needs_rederive::page_marked`, `generations::take_hidden_by_rederive`, +1 | dep search → pages |
| `vectors` | `pages` | 28 | `*`, `PageInput`, `PageRecord`, `PutPageOptions`, +7 | dep search → pages |
| `vectors` | `sources` | 11 | `*`, `SourceInput`, `SourceInput::default`, `read_source`, +2 | dep search → pages |

### search → access (6 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `chunk_queries` | `trust` | 6 | `*`, `TrustPolicy::parse`, `TrustTier::stored`, `trust::TrustPolicy`, +2 | dep search → access |
| `keyword` | `owner_only` | 5 | `*`, `OwnerOnlySources`, `OwnerOnlySources::read`, `facts::OwnerOnlySources`, +1 | dev-dep search → access |
| `keyword` | `trust` | 8 | `*`, `TrustTier`, `TrustTier::parse`, `TrustTier::stored`, +3 | dep search → access |
| `keyword` | `write_scope` | 2 (test) | `write_scope::WriteScope::default` | dev-dep search → access |
| `vectors` | `trust` | 9 | `*`, `TrustTier`, `TrustTier::stored`, `activation_suppressed`, +4 | dep search → access |

### search → links (3 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `keyword` | `links` | 1 (test) | `links::AddLinkOptions` | facade tests |
| `retrieval_feedback` | `links` | 7 | `*`, `links::no_nul`, `no_nul` | facade (call moves up) |
| `vectors` | `links` | 2 | `links::AddLinkOptions`, `links::no_nul` | facade (call moves up) |

### search → facts (10 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `chunk_queries` | `facts` | 17 | `*`, `PrivacyPolicy`, `facts::PrivacyPolicy`, `facts::like`, +5 | facade (call moves up) |
| `chunk_queries` | `timeline_queries` | 8 | `*`, `jsonb_field_text`, `timeline_queries::jsonb_field_text` | core (helper moves down) |
| `chunks` | `facts` | 2 | `facts::OwnerOnlyCache::default`, `facts::PrivacyPolicy` | core (type moves down) |
| `embedding_catalog` | `facts` | 3 | `facts::source_rows`, `source_rows` | facade (call moves up) |
| `embeddings` | `takes` | 12 | `*`, `TakeRecord`, `all_takes`, `read_take`, +5 | facade (call moves up) |
| `keyword` | `facts` | 5 | `*`, `PrivacyPolicy`, `facts::PrivacyPolicy`, `facts::page_hidden_with`, +1 | facade (call moves up) |
| `keyword` | `timeline` | 32 | `*`, `AddTimelineOptions::default`, `TimelineInput`, `TimelineRecord`, +7 | facade (call moves up) |
| `vectors` | `facts` | 10 | `*`, `OwnerOnlyCache`, `OwnerOnlyCache::default`, `PrivacyPolicy`, +2 | core (type moves down) |
| `vectors` | `takes` | 16 | `*`, `TakeInput`, `TakeRecord`, `all_takes`, +6 | facade (call moves up) |
| `vectors` | `timeline` | 1 | `timeline::latest_entry_micros` | facade (call moves up) |

### search → sync (1 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `chunks` | `import_members` | 1 | `import_members::smallint` | facade (call moves up) |

### search → ops (1 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `keyword` | `cli_reads` | 14 | `*`, `cli_reads::pg_text::is_pg_space`, `cli_reads::pg_text::pg_lower`, `pg_lower` | facade (call moves up) |

### facts → pages (46 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `chronicle_ledger` | `page_body` | 2 | `page_body::segmented_body_bytes`, `page_body::truth_lead` | dep facts → pages |
| `chronicle_ledger` | `pages` | 19 | `PageRecord`, `all_pages`, `is_retired`, `pages::PageRecord`, +6 | dep facts → pages |
| `chronicle_ledger` | `sources` | 2 | `read_source`, `sources::read_source` | dep facts → pages |
| `chronicle_reads` | `page_body` | 1 | `page_body::truth_lead` | dep facts → pages |
| `chronicle_reads` | `pages` | 14 | `*`, `PageInput`, `PageInput::default`, `PageRecord`, +9 | dep facts → pages |
| `chronicle_state` | `page_body` | 1 | `page_body::truth_lead` | dep facts → pages |
| `chronicle_state` | `pages` | 12 | `*`, `PageInput`, `PageInput::default`, `PageRecord`, +8 | dep facts → pages |
| `chronicle_state` | `sources` | 3 | `*`, `read_source`, `sources::read_source` | dep facts → pages |
| `concept_rebuild` | `aliases` | 4 | `aliases::count_alias_rows`, `aliases::read_slug_alias`, `aliases::renamed_to` | dep facts → pages |
| `concept_rebuild` | `generations` | 2 | `generations::derivation_inputs::inputs_of`, `generations::needs_rederive::marked_at` | dep facts → pages |
| `concept_rebuild` | `pages` | 22 | `PageRecord`, `all_pages`, `next_id`, `pages::PageRecord`, +6 | dep facts → pages |
| `concept_rebuild` | `raw_files` | 2 | `raw_files::all_file_records`, `raw_files::raw_rows_of` | dep facts → pages |
| `dream_reads` | `pages` | 20 | `PageInput`, `PageRecord`, `PutPageOptions`, `all_pages`, +10 | dep facts → pages |
| `drift_conflicts` | `pages` | 3 | `pages::read_page`, `read_page` | dep facts → pages |
| `drift_conflicts` | `sources` | 2 | `read_source`, `sources::read_source` | dep facts → pages |
| `facts` | `alias_fanout_reads` | 2 | `alias_fanout_reads::alias_row_exists`, `alias_row_exists` | dep facts → pages |
| `facts` | `aliases` | 21 | `*`, `aliases::contextual_retrieval_mode`, `aliases::count_alias_rows`, `aliases::page_alias_rows`, +7 | dep facts → pages |
| `facts` | `cascade` | 5 (test) | `cascade::remove_source_rows`, `cascade::rename_slug_rows` | dev-dep facts → pages |
| `facts` | `generations` | 39 | `*`, `ActivationInput`, `GenerationKey`, `GenerationView`, +20 | dep facts → pages |
| `facts` | `page_body` | 32 | `body_storage_columns`, `generation_carries`, `live_facts_slot_rows`, `page_body::body_storage_columns`, +21 | dep facts → pages |
| `facts` | `page_ops` | 2 | `page_ops::PurgeOptions::default`, `page_ops::write_changed` | dep facts → pages |
| `facts` | `pages` | 448 | `*`, `PageInput`, `PageInput::default`, `PageRecord`, +21 | dep facts → pages |
| `facts` | `raw_files` | 5 | `raw_files::FileRecord`, `raw_files::probe_files`, `raw_files::purge::count_detached_named`, `raw_files::raw_records_of`, +1 | dep facts → pages |
| `facts` | `sources` | 106 | `*`, `SourceInput`, `SourceInput::default`, `SourceRecord`, +9 | dep facts → pages |
| `handover_reads` | `pages` | 10 | `PageRecord`, `all_pages`, `pages::PageRecord`, `pages::all_pages` | dep facts → pages |
| `memory_mutation_reads` | `pages` | 6 | `*`, `pages::PageInput`, `pages::read_page`, `read_page` | dep facts → pages |
| `memory_mutation_reads` | `sources` | 4 | `*`, `read_source`, `sources::read_source` | dep facts → pages |
| `ontology` | `generations` | 4 | `*`, `fact_hidden_by_rederive`, `generations::fact_hidden_by_rederive` | dep facts → pages |
| `ontology` | `pages` | 6 | `*`, `next_id`, `pages::next_id`, `pages::read_page_by_id` | dep facts → pages |
| `ontology` | `sources` | 3 | `*`, `all_sources`, `sources::all_sources` | dep facts → pages |
| `question_reads` | `pages` | 4 | `PageRecord`, `pages::PageRecord`, `pages::read_page`, `read_page` | dep facts → pages |
| `tail_reads` | `generations` | 2 | `generations::needs_rederive::is_marked` | dep facts → pages |
| `tail_reads` | `pages` | 8 | `PageRecord`, `all_pages`, `pages::PageRecord`, `pages::all_pages`, +2 | dep facts → pages |
| `takes` | `cascade` | 2 (test) | `cascade::remove_source_rows` | dev-dep facts → pages |
| `takes` | `extraction` | 3 | `*`, `extraction::guest_sources`, `guest_sources` | dep facts → pages |
| `takes` | `generations` | 6 | `generations::GenerationKey`, `generations::held_for`, `generations::take_hidden_by_rederive` | dep facts → pages |
| `takes` | `pages` | 63 | `*`, `PageInput`, `PageRecord`, `PutPageOptions`, +11 | dep facts → pages |
| `takes` | `sources` | 19 | `*`, `SourceInput`, `read_source`, `sources::SourceInput`, +1 | dep facts → pages |
| `timeline_queries` | `generations` | 1 | `generations::timeline_hidden_by_rederive` | dep facts → pages |
| `timeline_queries` | `pages` | 49 | `*`, `PageInput`, `PageRecord`, `PutPageOptions::default`, +11 | dep facts → pages |
| `timeline_queries` | `sources` | 6 | `*`, `DEFAULT_SOURCE`, `all_sources`, `sources::DEFAULT_SOURCE`, +1 | dep facts → pages |
| `timeline` | `generations` | 1 | `generations::timeline_hidden_by_rederive` | dep facts → pages |
| `timeline` | `pages` | 36 | `*`, `PageInput`, `PageInput::default`, `PageRecord`, +17 | dep facts → pages |
| `timeline` | `sources` | 6 | `*`, `DEFAULT_SOURCE`, `sources::DEFAULT_SOURCE`, `sources::SourceInput` | dep facts → pages |

### facts → access (33 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `concept_rebuild` | `access_policy` | 1 | `access_policy::kept_rule_ids` | dep facts → access |
| `concept_rebuild` | `guest_marks` | 1 | `guest_marks::read_mark` | dep facts → access |
| `concept_rebuild` | `guest_promotions` | 1 | `guest_promotions::page_promoted` | dep facts → access |
| `concept_rebuild` | `secret_store` | 1 | `secret_store::page_holds_last_original` | dep facts → access |
| `concept_rebuild` | `trust` | 2 | `trust::label_guards::read`, `trust::write_gate::source_hold_slugs` | dep facts → access |
| `dream_reads` | `access_rules` | 4 (test) | `AccessRuleRecord`, `PendingCoverageRecord`, `access_rules::AccessRuleRecord`, `access_rules::PendingCoverageRecord` | dev-dep facts → access |
| `facts` | `access_flag` | 3 | `*`, `RESTRICTIONS_PRESENT_KEY`, `access_flag::RESTRICTIONS_PRESENT_KEY` | dep facts → access |
| `facts` | `access_policy` | 13 | `*`, `AccessRuleChanges`, `AccessRuleInsert`, `access_policy::AccessRuleChanges`, +6 | dep facts → access |
| `facts` | `access_rules` | 46 | `*`, `AccessRuleRecord`, `PendingCoverageRecord`, `access_rules::AccessRuleRecord`, +13 | dep facts → access |
| `facts` | `guest_sources` | 4 | `guest_sources::GuardOp::Insert`, `guest_sources::GuardOp::Update`, `guest_sources::GuardTable::Facts`, `guest_sources::guard_row` | dep facts → access |
| `facts` | `owner_only` | 64 | `*`, `OwnerOnlyForm`, `OwnerOnlyForm::Closed`, `OwnerOnlyForm::Fn`, +5 | dep facts → access |
| `facts` | `owner_only_marks` | 1 | `owner_only_marks::mark_row_before_delete` | dep facts → access |
| `facts` | `secret_store` | 2 | `secret_store::page_occurrence_ids`, `secret_store::purge` | dep facts → access |
| `facts` | `trust` | 249 | `*`, `HoldInput`, `LedgerCache`, `LedgerCache::default`, +75 | dep facts → access |
| `facts` | `write_receipt` | 12 | `*`, `WriteReceipt`, `WriteReceipt::is_empty`, `WriteReceipt::stamp_as`, +3 | dep facts → access |
| `memory_mutation_reads` | `owner_only` | 5 | `*`, `OwnerOnlyForm`, `fact_owner_only`, `owner_only::OwnerOnlyForm`, +1 | dep facts → access |
| `memory_mutation_reads` | `trust` | 6 | `*`, `TrustPolicy::parse`, `WithdrawalMatcher::load`, `trust::TrustPolicy`, +1 | dep facts → access |
| `ontology` | `trust` | 7 | `*`, `TrustTier::Unknown`, `WriteTrust`, `WriteTrust::default`, +2 | dep facts → access |
| `tail_reads` | `trust` | 4 | `TrustPolicy::parse`, `trust::TrustPolicy` | dep facts → access |
| `takes` | `guest_sources` | 5 | `guest_sources::GuardOp::Insert`, `guest_sources::GuardOp::Update`, `guest_sources::GuardTable::Takes`, `guest_sources::guard_row`, +1 | dep facts → access |
| `takes` | `owner_only` | 14 | `*`, `OwnerOnlyForm::Fn`, `owner_only::OwnerOnlyForm`, `owner_only::row_owner_only` | dep facts → access |
| `takes` | `owner_only_marks` | 1 | `owner_only_marks::mark_row_before_delete` | dep facts → access |
| `takes` | `trust` | 38 | `*`, `RowTrust`, `RowTrust::default`, `RowTrust::is_empty`, +17 | dep facts → access |
| `takes` | `write_receipt` | 22 | `*`, `WriteReceipt`, `WriteReceipt::default`, `WriteReceipt::is_empty`, +4 | dep facts → access |
| `timeline_queries` | `owner_only` | 1 | `owner_only::row_owner_only` | dep facts → access |
| `timeline` | `guest_sources` | 9 | `guest_sources::GuardOp::Insert`, `guest_sources::GuardOp::Update`, `guest_sources::GuardTable::TimelineEntries`, `guest_sources::guard_row`, +1 | dep facts → access |
| `timeline` | `owner_only` | 4 | `*`, `OwnerOnlyForm::Fn`, `owner_only::OwnerOnlyForm`, `owner_only::row_owner_only` | dep facts → access |
| `timeline` | `owner_only_marks` | 2 | `owner_only_marks::mark_row_before_delete`, `owner_only_marks::timeline_rows` | dep facts → access |
| `timeline` | `trust` | 40 | `*`, `TimelineTrust`, `TimelineTrust::default`, `TimelineTrust::is_empty`, +19 | dep facts → access |
| `timeline` | `write_receipt` | 16 | `*`, `TimelineReceipt`, `TimelineReceipt::default`, `TimelineReceipt::is_empty`, +3 | dep facts → access |
| `timeline` | `write_trust` | 20 (test) | `WRITE_PRINCIPAL_ID`, `WRITE_PRINCIPAL_KIND`, `WRITE_REQUEST`, `WriteAttribution`, +7 | dev-dep facts → access |

### facts → links (16 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `concept_rebuild` | `edge_proposals` | 1 | `edge_proposals::person_decided_proposal_names` | dep facts → links |
| `concept_rebuild` | `entity_identities` | 1 | `entity_identities::record` | dep facts → links |
| `concept_rebuild` | `link_queries` | 1 | `link_queries::link_temporal::all_transitions` | dep facts → links |
| `concept_rebuild` | `links` | 17 | `LinkRecord`, `check_link`, `in_links`, `link_at`, +9 | dep facts → links |
| `contradictions` | `links` | 4 | `links::no_nul`, `links::out_links`, `no_nul` | dep facts → links |
| `dream_config` | `links` | 4 | `links::no_nul`, `no_nul` | dep facts → links |
| `dream` | `links` | 4 | `links::no_nul`, `no_nul` | dep facts → links |
| `facts` | `links` | 390 | `*`, `LinkRecord`, `in_links`, `links::LinkRecord`, +7 | dep facts → links |
| `facts` | `mention_state` | 4 | `body_storage`, `mention_state::body_storage`, `mention_state::count_for_target`, `mention_state::purge_probe_rows` | dep facts → links |
| `facts` | `wanted_links` | 2 | `wanted_links`, `wanted_links::all_records` | dep facts → links |
| `memory_mutation_reads` | `links` | 17 | `*`, `links::no_nul`, `no_nul` | dep facts → links |
| `ontology` | `links` | 8 | `*`, `links::no_nul`, `no_nul` | dep facts → links |
| `session_state` | `links` | 3 | `*`, `links::no_nul`, `no_nul` | dep facts → links |
| `takes` | `links` | 43 | `*`, `links::no_nul`, `no_nul` | dep facts → links |
| `timeline_queries` | `links` | 14 | `*`, `links::no_nul`, `no_nul` | dep facts → links |
| `timeline` | `links` | 8 | `*`, `links::missing`, `links::no_nul`, `missing`, +1 | dep facts → links |

### facts → search (9 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `concept_rebuild` | `chunks` | 2 | `chunks::segmented` | dep facts → search |
| `facts` | `chunk_queries` | 5 | `ChunkReadScope`, `PageReadPolicy::new`, `chunk_queries::ChunkReadScope`, `chunk_queries::PageReadPolicy` | dep facts → search |
| `facts` | `chunks` | 26 | `*`, `ChunkInput`, `UpsertChunksOptions`, `UpsertChunksOptions::default`, +12 | dep facts → search |
| `facts` | `embeddings` | 4 | `*`, `embeddings::clear_signature`, `embeddings::signature_key`, `signature_key` | dep facts → search |
| `facts` | `keyword` | 48 | `*`, `FtsConfig::parse`, `TsQuery`, `keyword::FtsConfig`, +17 | dep facts → search |
| `tail_reads` | `chunk_queries` | 10 | `ChunkReadScope`, `PageReadPolicy::new`, `chunk_queries::ChunkReadScope`, `chunk_queries::PageReadPolicy`, +4 | dep facts → search |
| `tail_reads` | `chunks` | 4 | `chunks::read_chunks`, `chunks::read_segment_view`, `read_chunks`, `read_segment_view` | dep facts → search |
| `takes` | `embeddings` | 3 | `embeddings::remove_take_vector` | dep facts → search |
| `takes` | `keyword` | 15 | `*`, `TRGM_WORD_SIMILARITY_THRESHOLD`, `keyword::TRGM_WORD_SIMILARITY_THRESHOLD`, `keyword::trgm_word_similarity`, +1 | dep facts → search |

### facts → sync (1 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `chronicle_ledger` | `seed` | 2 | `seed::require_page`, `seed::require_source` | facade (call moves up) |

### facts → ops (20 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `chronicle_ledger` | `persistence` | 6 | `parse_timestamptz`, `persistence::projection_queue::parse_timestamptz` | facade (call moves up) |
| `concept_rebuild` | `cli_reads` | 1 | `cli_reads::entities::bounded_body_prefix` | facade (call moves up) |
| `concept_rebuild` | `persistence` | 1 | `persistence::op_checkpoint_exists` | facade (call moves up) |
| `concept_rebuild` | `telemetry` | 4 | `TIMESTAMP_END_US`, `TIMESTAMP_MIN_US`, `telemetry::TIMESTAMP_END_US`, `telemetry::TIMESTAMP_MIN_US` | core (type moves down) |
| `dream_config` | `cli_reads` | 2 | `cli_reads::pg_text::jsonb_text`, `jsonb_text` | core (helper moves down) |
| `dream_reads` | `persistence` | 3 | `parse_timestamptz`, `persistence::parse_timestamptz` | facade (call moves up) |
| `drift_conflicts` | `cli_reads` | 2 | `cli_reads::pg_text::fm_text`, `fm_text` | core (helper moves down) |
| `drift_conflicts` | `persistence` | 6 | `all_requests`, `extra_bool`, `persistence::all_requests`, `persistence::extra_bool` | facade (call moves up) |
| `facts` | `cli_reads` | 49 | `*`, `btrim`, `cli_reads::export::jsonb_timestamptz`, `cli_reads::pg_text::btrim`, +8 | facade (call moves up) |
| `facts` | `eval_capture` | 17 | `*`, `all_proposals`, `count_retrieved_slug`, `eval_capture::calibration_profiles::purge_probe_rows`, +9 | facade (call moves up) |
| `facts` | `jobs` | 13 | `AdmitSpec`, `CancelOpts::default`, `jobs::AdmitSpec`, `jobs::CancelOpts`, +6 | facade (call moves up) |
| `facts` | `persistence` | 45 | `*`, `EffectRecord`, `all_effects`, `all_requests`, +16 | facade (call moves up) |
| `facts` | `stats` | 1 | `stats::purge_probe_rows` | facade (call moves up) |
| `facts` | `telemetry` | 4 | `*`, `parse_timestamp`, `telemetry::parse_timestamp`, `telemetry::purge_probe_rows` | facade (call moves up) |
| `facts` | `volunteer_events` | 2 | `volunteer_events::count_for_slug`, `volunteer_events::purge_probe_rows` | facade (call moves up) |
| `memory_mutation_reads` | `cli_reads` | 4 | `*`, `cli_reads::pg_text::fm_text`, `fm_text` | core (helper moves down) |
| `session_state` | `persistence` | 3 | `*`, `parse_timestamptz`, `persistence::parse_timestamptz` | facade (call moves up) |
| `takes` | `cli_reads` | 6 | `*`, `cli_reads::pg_text::fm_text`, `cli_reads::pg_text::jsonb_value`, `fm_text`, +1 | facade (call moves up) |
| `takes` | `persistence` | 5 | `*`, `persistence::all_requests`, `persistence::projection_queue::parse_timestamptz`, `persistence::uuid_param`, +1 | facade (call moves up) |
| `takes` | `telemetry` | 11 | `*`, `parse_timestamp`, `pg_timestamptz_text`, `telemetry::parse_timestamp`, +1 | facade (call moves up) |

### sync → pages (23 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `content_setup` | `sources` | 2 | `read_source`, `sources::read_source` | dep sync → pages |
| `engine_migration` | `generations` | 1 | `generations::needs_rederive::migration_marks` | dep sync → pages |
| `engine_migration` | `pages` | 7 | `all_pages`, `pages::all_pages`, `pages::read_page_by_id`, `read_page_by_id` | dep sync → pages |
| `git_gap_census` | `pages` | 5 | `PageRecord`, `all_pages`, `pages::PageRecord`, `pages::all_pages` | dep sync → pages |
| `git_gap_census` | `sources` | 2 | `sources::read_source` | dep sync → pages |
| `import_members` | `aliases` | 1 | `aliases::contextual_retrieval_mode` | dep sync → pages |
| `import_members` | `pages` | 22 | `*`, `PageInput`, `assert_origin_unclaimed`, `pages::PageInput`, +12 | dep sync → pages |
| `import_members` | `sources` | 6 | `*`, `read_source`, `source_key`, `sources::read_source`, +1 | dep sync → pages |
| `restore` | `pages` | 16 | `*`, `PageInput`, `PageRecord`, `PutPageOptions`, +6 | dep sync → pages |
| `restore` | `sources` | 12 | `*`, `SourceInput`, `SourceRecord`, `all_sources`, +5 | dep sync → pages |
| `seed` | `aliases` | 12 | `aliases::DerivedAliasValue`, `aliases::SlugAliasRecord`, `aliases::read_slug_alias`, `aliases::remove_page_alias`, +7 | dep sync → pages |
| `seed` | `extraction` | 3 | `ExtractionRecord`, `extraction::ExtractionRecord`, `extraction::seed_record` | dep sync → pages |
| `seed` | `generations` | 17 | `SeedGeneration`, `generations::ID_COUNTER`, `generations::SeedGeneration`, `generations::remove_generation`, +6 | dep sync → pages |
| `seed` | `page_body` | 2 | `page_body::purge_record::repair_done_key`, `page_body::seed_body_state` | dep sync → pages |
| `seed` | `page_ops` | 6 (test) | `SourceOption::default`, `page_ops::DuplicateQuery`, `page_ops::SourceOption` | dev-dep sync → pages |
| `seed` | `pages` | 109 | `*`, `NEXT_VERSION_ID`, `PageInput`, `PageInput::default`, +27 | dep sync → pages |
| `seed` | `purge_version_bodies` | 5 (test) | `PurgeVersionBodyQuery`, `purge_version_bodies::PurgeVersionBodyQuery` | dev-dep sync → pages |
| `seed` | `raw_files` | 14 | `FileRecord`, `NEXT_FILE_ID`, `RawRecord`, `raw_files::FileRecord`, +9 | dep sync → pages |
| `seed` | `salience` | 1 | `salience::seed_record` | dep sync → pages |
| `seed` | `sources` | 21 | `*`, `SourceRecord`, `read_source`, `source_key`, +6 | dep sync → pages |
| `synopsis_tier` | `pages` | 2 | `all_pages`, `pages::all_pages` | dep sync → pages |
| `synopsis_tier` | `source_cr_mode` | 2 | `source_cr_mode::source_modes`, `source_modes` | dep sync → pages |
| `synopsis_tier` | `sources` | 2 | `all_sources`, `sources::all_sources` | dep sync → pages |

### sync → access (14 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `engine_migration` | `trust` | 2 | `WITHDRAWAL`, `trust::withdrawals::WITHDRAWAL` | dep sync → access |
| `restore` | `guest_marks` | 1 (test) | `guest_marks::GuestMarkInsert` | dev-dep sync → access |
| `restore` | `shared_skill_publication` | 1 | `shared_skill_publication::publication_activated` | dep sync → access |
| `restore` | `write_scope` | 1 | `write_scope::grant::topology_change` | dep sync → access |
| `seed` | `access_flag` | 1 | `access_flag::SCAN_DONE` | dep sync → access |
| `seed` | `guest_marks` | 3 | `guest_marks::MarkRecord`, `guest_marks::remove_mark`, `guest_marks::seed_mark` | dep sync → access |
| `seed` | `guest_promotions` | 46 | `Holder`, `Holder::None`, `Holder::Row`, `Holder::Unproven`, +13 | dep sync → access |
| `seed` | `guest_sources` | 2 | `guest_sources::remove_row`, `guest_sources::seed_row` | dep sync → access |
| `seed` | `owner_only` | 8 (test) | `owner_only::OwnerOnlyForm::Closed`, `owner_only::OwnerOnlyForm::Fn`, `owner_only::OwnerOnlySources::read`, `owner_only::row_owner_only` | dev-dep sync → access |
| `seed` | `owner_only_marks` | 34 | `owner_only_marks::MIRROR_MARKER`, `owner_only_marks::MIRROR_VERSION`, `owner_only_marks::any_marked`, `owner_only_marks::drop_seed_row_hold`, +12 | dep sync → access |
| `seed` | `shared_skill_members` | 2 | `shared_skill_members::STATE`, `shared_skill_members::state_key` | dep sync → access |
| `seed` | `trust` | 42 | `*`, `AllowRuleRecord`, `NEXT_ALLOW_RULE_ID`, `ProposalRecord`, +26 | dep sync → access |
| `seed` | `write_receipt` | 8 | `ActorColumns`, `VersionReceipt`, `WriteReceipt`, `write_receipt::ActorColumns`, +2 | dep sync → access |
| `seed` | `write_trust` | 2 (test) | `WRITE_TRUST_TIER`, `write_trust::WRITE_TRUST_TIER` | dev-dep sync → access |

### sync → links (6 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `git_gap_census` | `links` | 1 | `links::out_links` | dep sync → links |
| `seed` | `code_edges` | 17 | `EdgeRecord`, `Table`, `Table::Chunk`, `Table::Symbol`, +8 | dep sync → links |
| `seed` | `entity_identities` | 13 | `IdentityFilter::default`, `IdentityRecord`, `SeedIdentity::Held`, `SeedIdentity::OtherSource`, +7 | dep sync → links |
| `seed` | `link_queries` | 25 | `EvidenceInput`, `ManualRelationship`, `ManualRow`, `ManualWriteInput`, +18 | dep sync → links |
| `seed` | `links` | 15 | `LinkRecord`, `LinkScope::default`, `check_link`, `links::LinkRecord`, +5 | dep sync → links |
| `seed` | `wanted_links` | 8 | `NEXT_WANTED_LINK_ID`, `WantedRecord`, `seed_wanted`, `wanted_links::ID_COUNTER`, +3 | dep sync → links |

### sync → search (8 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `git_gap_census` | `chunks` | 1 | `chunks::segmented` | dep sync → search |
| `import_members` | `chunks` | 17 | `*`, `ChunkInput`, `ChunkRecord`, `UpsertChunksOptions`, +6 | dep sync → search |
| `import_members` | `embeddings` | 10 | `*`, `embeddings::put_chunk_vector`, `embeddings::read_chunk_vector`, `embeddings::remove_chunk_vector`, +5 | dep sync → search |
| `import_members` | `search` | 1 (test) | `search::SearchOptions::default` | dev-dep sync → search |
| `seed` | `chunks` | 16 | `ChunkRecord`, `EmbedState`, `chunks::ChunkRecord`, `chunks::EmbedState`, +4 | dep sync → search |
| `seed` | `embeddings` | 10 | `InvalidateOptions::default`, `StaleChunkOptions`, `embeddings::InvalidateOptions`, `embeddings::StaleChunkOptions`, +4 | dep sync → search |
| `seed` | `keyword` | 2 (test) | `keyword::fold_pending` | dev-dep sync → search |
| `seed` | `search` | 1 (test) | `search::SearchOptions::default` | dev-dep sync → search |

### sync → facts (8 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `engine_migration` | `facts` | 15 | `FactRecord::default`, `SUPPRESSION_COLUMNS`, `all_rows`, `every_fact`, +10 | dep sync → facts |
| `git_gap_census` | `facts` | 5 | `facts::privacy_allows`, `facts::source_rows`, `privacy_allows` | dep sync → facts |
| `seed` | `chronicle_ledger` | 6 | `SeededLedgerRow`, `chronicle_ledger::ChronicleRowInput`, `chronicle_ledger::SeededLedgerRow`, `chronicle_ledger::remove_ledger_row`, +2 | dep sync → facts |
| `seed` | `chronicle_state` | 6 (test) | `ChronicleLedgerRow`, `ChronicleRowKey`, `chronicle_state::ChronicleLedgerRow`, `chronicle_state::ChronicleRowKey` | dev-dep sync → facts |
| `seed` | `facts` | 78 | `AttemptRecord`, `FactRecord`, `InsertFactsArgs`, `LoopRecord`, +41 | dep sync → facts |
| `seed` | `takes` | 24 | `TakeRecord`, `fk_failed`, `seed_evidence`, `takes::EvidenceInput`, +10 | dep sync → facts |
| `seed` | `timeline` | 16 | `TimelineOptions::default`, `TimelineRecord`, `timeline::NEXT_TIMELINE_ID`, `timeline::TimelineInput`, +5 | dep sync → facts |
| `seed` | `timeline_queries` | 2 (test) | `timeline_queries::timestamptz_text`, `timestamptz_text` | dev-dep sync → facts |

### sync → ops (11 module pairs, against the target order)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `engine_migration` | `cli_reads` | 2 | `cli_reads::doctor_facts_trust::timeline_entries` | facade (call moves up) |
| `git_gap_census` | `cli_reads` | 1 | `cli_reads::pg_text::jsonb_value` | facade (call moves up) |
| `git_gap_census` | `persistence` | 2 | `persistence::all_effects`, `persistence::list_op_checkpoint_records_in` | facade (call moves up) |
| `restore` | `jobs` | 3 | `jobs::live_client_ids`, `jobs::live_job_count`, `jobs::quarantine_jobs` | facade (call moves up) |
| `restore` | `persistence` | 8 (test) | `PublicationEffectsSpec`, `TopologyChangeInsert`, `WriteRequestInsert`, `persistence::ClaimStamp`, +3 | facade tests |
| `seed` | `cli_reads` | 9 (test) | `ExportPageKeyQuery`, `cli_reads::export::ExportPageKeyQuery`, `cli_reads::pg_jsonb`, `pg_jsonb::Jsonb`, +1 | facade tests |
| `seed` | `eval_capture` | 71 | `CALIBRATION_ID`, `CalibrationRecord`, `DecideCalibrationInput`, `DecideProposalInput`, +65 | facade (call moves up) |
| `seed` | `eval_harness_catalog` | 3 (test) | `eval_harness_catalog::TextScanQuery` | facade tests |
| `seed` | `jobs` | 46 | `ExpireScope::default`, `ForgetRecord`, `LogInsert`, `SeedLog`, +41 | facade (call moves up) |
| `seed` | `persistence` | 4 | `persistence::JobRecord`, `persistence::SeedJob`, `persistence::read_page_job`, `persistence::seed_job` | facade (call moves up) |
| `seed` | `telemetry` | 5 | `RollupRecord`, `telemetry::RollupRecord`, `telemetry::remove_rollup`, `telemetry::seed_rollup`, +1 | facade (call moves up) |

### ops → pages (50 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `chat_usage` | `pages` | 1 | `pages::next_id` | dep ops → pages |
| `cli_reads` | `alias_fanout_reads` | 3 | `*`, `alias_fanout_reads::reject_nul`, `reject_nul` | dep ops → pages |
| `cli_reads` | `aliases` | 17 | `*`, `alias_row_slugs`, `alias_row_targets`, `alias_rows`, +9 | dep ops → pages |
| `cli_reads` | `extraction` | 8 | `extraction::guest_sources`, `extraction::links_extracted_at_us`, `extraction::owes_link_extraction`, `extraction::version_us`, +4 | dep ops → pages |
| `cli_reads` | `generations` | 26 | `*`, `fact_hidden_by_rederive`, `generations::fact_hidden_by_rederive`, `generations::page_marked`, +3 | dep ops → pages |
| `cli_reads` | `page_body` | 52 | `*`, `Derivation`, `ManifestRow`, `all_derivations`, +26 | dep ops → pages |
| `cli_reads` | `page_extraction_state` | 3 | `all_states`, `page_extraction_state::all_states` | dep ops → pages |
| `cli_reads` | `page_ops` | 3 | `page_ops::restorable_atoms`, `page_ops::retrievals::last_retrieved_us`, `restorable_atoms` | dep ops → pages |
| `cli_reads` | `pages` | 273 | `*`, `PageInput`, `PageInput::default`, `PageRecord`, +17 | dep ops → pages |
| `cli_reads` | `raw_files` | 8 | `*`, `all_file_records`, `page_raw_rows`, `raw_files::all_file_records`, +3 | dep ops → pages |
| `cli_reads` | `sources` | 75 | `*`, `DEFAULT_SOURCE`, `SourceRecord`, `SourceRow`, +10 | dep ops → pages |
| `eval_capture` | `cascade` | 1 (test) | `cascade::remove_source_rows` | dev-dep ops → pages |
| `eval_capture` | `pages` | 31 | `*`, `PageInput`, `PutPageOptions`, `next_id`, +8 | dep ops → pages |
| `eval_capture` | `sources` | 7 | `*`, `SourceInput`, `require_source`, `sources::SourceInput`, +1 | dep ops → pages |
| `eval_harness_catalog` | `aliases` | 2 | `aliases::DerivedAliasValue` | dep ops → pages |
| `eval_harness_catalog` | `pages` | 5 | `pages::PageInput`, `pages::PutPageOptions`, `pages::SEARCH_TIMELINE` | dep ops → pages |
| `jobs` | `pages` | 3 | `*`, `pages::read_page`, `read_page` | dep ops → pages |
| `jobs` | `sources` | 13 | `*`, `read_source`, `source_key`, `sources::all_sources`, +2 | dep ops → pages |
| `persistence` | `aliases` | 6 | `aliases::contextual_retrieval_mode`, `aliases::corpus_generation`, `aliases::page_alias_rows`, `page_alias_rows` | dep ops → pages |
| `persistence` | `cascade` | 2 (test) | `cascade::remove_source_rows` | dev-dep ops → pages |
| `persistence` | `generations` | 13 | `ActivationInput`, `GenerationKey`, `LedgerItemInput`, `RepairFilter::default`, +5 | dep ops → pages |
| `persistence` | `label_door` | 5 | `*`, `is_origin`, `label_door::is_origin` | dep ops → pages |
| `persistence` | `page_body` | 3 | `page_body::body_key`, `page_body::read_body_state`, `page_body::truth_lead` | dep ops → pages |
| `persistence` | `page_ops` | 4 | `*`, `PurgeHolds`, `PurgeHolds::read`, `page_ops::PurgeHolds` | dep ops → pages |
| `persistence` | `pages` | 208 | `*`, `PageInput`, `PageInput::default`, `PageRecord`, +15 | dep ops → pages |
| `persistence` | `raw_files` | 2 | `jsonb_order`, `raw_files::jsonb_order` | dep ops → pages |
| `persistence` | `sources` | 156 | `*`, `SourceInput`, `SourceInput::default`, `SourceRecord`, +19 | dep ops → pages |
| `repair_attribution` | `pages` | 20 | `PageInput`, `PageRecord`, `PutPageOptions`, `ReadScope`, +12 | dep ops → pages |
| `repair_fence_scans` | `page_body` | 2 | `manifest_rows`, `page_body::manifest_rows` | dep ops → pages |
| `repair_fence_scans` | `pages` | 15 | `PageRecord`, `all_pages`, `pages::PageRecord`, `pages::all_pages` | dep ops → pages |
| `repair_plan_scans` | `page_body` | 9 | `in_generation`, `manifest_rows`, `page_body::in_generation`, `page_body::manifest_rows`, +4 | dep ops → pages |
| `repair_plan_scans` | `pages` | 9 | `PageRecord`, `all_pages`, `pages::PageRecord`, `pages::all_pages` | dep ops → pages |
| `repair_plan_scans` | `sources` | 4 | `all_sources`, `read_source`, `sources::all_sources`, `sources::read_source` | dep ops → pages |
| `repair_scans` | `pages` | 17 | `PageRecord`, `all_pages`, `pages::PageRecord`, `pages::all_pages` | dep ops → pages |
| `repair_scans` | `raw_files` | 3 | `page_raw_rows`, `raw_files::page_raw_rows` | dep ops → pages |
| `repair_secret_spans` | `aliases` | 2 | `aliases::contextual_retrieval_mode`, `aliases::corpus_generation` | dep ops → pages |
| `repair_secret_spans` | `page_body` | 5 | `ShellOptions`, `page_body::ShellOptions`, `page_body::read_body_state` | dep ops → pages |
| `repair_secret_spans` | `pages` | 25 | `*`, `PageInput`, `PutPageOptions::default`, `pages::BODY_STORAGE_CHECK`, +12 | dep ops → pages |
| `repair_secret_spans` | `raw_files` | 3 | `raw_files::page_raw_rows`, `raw_files::raw_row_data`, `raw_files::set_raw_row_data` | dep ops → pages |
| `repair_twin_merge` | `aliases` | 1 | `aliases::move_twin_page_aliases` | dep ops → pages |
| `repair_twin_merge` | `pages` | 18 | `TAG_ADDED`, `TAG_FRONTMATTER`, `pages::TAG_ADDED`, `pages::TAG_FRONTMATTER`, +6 | dep ops → pages |
| `repair_twin_merge` | `raw_files` | 6 | `first_page_child_table`, `move_files`, `move_raw_data`, `raw_files::first_page_child_table`, +2 | dep ops → pages |
| `repair_versions` | `pages` | 19 | `PageRecord`, `VersionRecord`, `all_pages`, `pages::PageRecord`, +6 | dep ops → pages |
| `stats` | `generations` | 4 | `*`, `generations::needs_rederive::page_marked`, `page_marked` | dep ops → pages |
| `stats` | `pages` | 42 | `*`, `PageInput`, `PageInput::default`, `PageRecord`, +14 | dep ops → pages |
| `stats` | `salience` | 1 | `salience::emotional_weight` | dep ops → pages |
| `stats` | `sources` | 5 | `*`, `all_sources`, `sources::DEFAULT_SOURCE`, `sources::all_sources` | dep ops → pages |
| `telemetry` | `pages` | 1 | `pages::next_id` | dep ops → pages |
| `volunteer_events` | `page_ops` | 3 | `*`, `page_ops`, `page_ops::retrievals::last_retrieved_us` | dep ops → pages |
| `volunteer_events` | `pages` | 9 | `*`, `PageInput`, `PageInput::default`, `PutPageOptions::default`, +4 | dep ops → pages |

### ops → access (16 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `cli_reads` | `access_rules` | 5 | `access_rules::has_state`, `access_rules::pending_covers`, `access_rules::stamped`, `pending_covers`, +1 | dep ops → access |
| `cli_reads` | `guest_sources` | 6 | `guest_sources::read_guest_row`, `guest_sources::source_is_guest` | dep ops → access |
| `cli_reads` | `owner_only` | 3 | `OwnerOnlySources::read`, `facts::OwnerOnlySources`, `owner_only::owner_only_config` | dep ops → access |
| `cli_reads` | `owner_only_marks` | 1 | `owner_only_marks::hold` | dep ops → access |
| `cli_reads` | `trust` | 29 | `*`, `RowTrust`, `TrustPolicy`, `TrustPolicy::parse`, +10 | dep ops → access |
| `cli_reads` | `write_receipt` | 2 | `ActorColumns`, `write_receipt::ActorColumns` | dep ops → access |
| `jobs` | `access_members` | 7 | `access_members::all_group_members`, `access_members::any_member`, `access_members::member_not_removed`, `access_members::read_member`, +3 | dep ops → access |
| `jobs` | `owner_only` | 1 | `owner_only::owner_only_config` | dep ops → access |
| `jobs` | `owner_only_marks` | 1 | `owner_only_marks::hold` | dep ops → access |
| `persistence` | `guest_sources` | 2 | `guest_sources::refuse_local_path_on_guest` | dep ops → access |
| `persistence` | `owner_only` | 1 | `owner_only::owner_only_config` | dep ops → access |
| `persistence` | `owner_only_marks` | 1 | `owner_only_marks::hold` | dep ops → access |
| `persistence` | `shared_skill_publication` | 1 | `shared_skill_publication::publication_flag_in` | dep ops → access |
| `repair_attribution` | `trust` | 2 | `all_versions`, `trust::tier_reads::all_versions` | dep ops → access |
| `repair_scans` | `owner_only` | 2 | `OwnerOnlySources::read`, `owner_only::OwnerOnlySources` | dep ops → access |
| `repair_scans` | `trust` | 2 | `has_subject_withdrawal`, `trust::withdrawals::has_subject_withdrawal` | dep ops → access |

### ops → links (19 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `chat_usage` | `links` | 3 | `*`, `links::no_nul`, `no_nul` | dep ops → links |
| `cli_reads` | `link_queries` | 6 | `link_queries::ranks`, `link_queries::retrieval_coverage::served`, `ranks`, `served` | dep ops → links |
| `cli_reads` | `links` | 30 | `*`, `in_links`, `links::LinkRecord`, `links::in_links`, +4 | dep ops → links |
| `cli_reads` | `mention_state` | 17 | `mention_due`, `mention_state::MENTION_COUNT_MARGIN_US`, `mention_state::alias_due`, `mention_state::all_statuses`, +5 | dep ops → links |
| `cli_reads` | `wanted_links` | 2 | `stale_origin_page_ids`, `wanted_links::stale_origin_page_ids` | dep ops → links |
| `eval_capture` | `links` | 42 | `*`, `links::no_nul`, `no_nul` | dep ops → links |
| `eval_harness_reads` | `links` | 2 | `links::no_nul`, `no_nul` | dep ops → links |
| `jobs` | `links` | 2 | `links::no_nul`, `no_nul` | dep ops → links |
| `persistence` | `link_queries` | 10 | `CoverageScope`, `CoverageScope::default`, `link_queries::CoverageScope`, `link_queries::CoverageScope::default`, +2 | dep ops → links |
| `persistence` | `links` | 24 | `*`, `in_links`, `links::in_links`, `links::no_nul`, +3 | dep ops → links |
| `repair_scans` | `link_queries` | 5 | `TransitionRecord`, `all_transitions`, `link_queries::link_temporal::TransitionRecord`, `link_queries::link_temporal::all_transitions` | dep ops → links |
| `repair_scans` | `links` | 9 | `LinkRecord`, `in_links`, `links::LinkRecord`, `links::in_links`, +4 | dep ops → links |
| `repair_secret_spans` | `links` | 8 | `*`, `LinkRecord`, `links::LinkRecord`, `links::out_links`, +3 | dep ops → links |
| `repair_twin_merge` | `link_queries` | 19 | `RelationshipKey`, `RelationshipKey::new`, `RelationshipKey::of_link`, `TransitionRecord`, +8 | dep ops → links |
| `repair_twin_merge` | `links` | 21 | `LinkRecord`, `delete_link`, `in_links`, `links::LinkRecord`, +12 | dep ops → links |
| `repair_versions` | `links` | 8 | `links::no_nul`, `no_nul` | dep ops → links |
| `stats` | `links` | 11 | `*`, `in_links`, `links::in_links`, `links::no_nul`, +3 | dep ops → links |
| `telemetry` | `links` | 8 | `*`, `links::no_nul`, `no_nul` | dep ops → links |
| `volunteer_events` | `links` | 3 | `*`, `links::no_nul`, `no_nul` | dep ops → links |

### ops → search (11 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `cli_reads` | `chunks` | 40 | `*`, `ChunkRecord`, `SAFE_FENCE_CHUNKER_VERSION`, `chunks::ChunkRecord`, +9 | dep ops → search |
| `cli_reads` | `keyword` | 13 | `TRGM_SIMILARITY_THRESHOLD`, `keyword::TRGM_SIMILARITY_THRESHOLD`, `keyword::real_to_js`, `keyword::sql_ilike`, +6 | dep ops → search |
| `cli_reads` | `page_embedding_budget` | 1 | `page_embedding_budget::read_state_reason` | dep ops → search |
| `cli_reads` | `search` | 1 | `search::slug_matches_hard_exclude` | dep ops → search |
| `persistence` | `chunks` | 58 | `*`, `ChunkRecord`, `chunks::ChunkInput`, `chunks::ChunkInput::default`, +14 | dep ops → search |
| `persistence` | `embeddings` | 14 | `*`, `embeddings::read_signature`, `embeddings::remove_chunk_vector`, `embeddings::text_hash`, +3 | dep ops → search |
| `persistence` | `keyword` | 1 | `keyword::sql_like` | dep ops → search |
| `repair_fence_scans` | `chunks` | 3 | `chunks::segmented`, `segmented` | dep ops → search |
| `repair_scans` | `chunks` | 4 | `SAFE_FENCE_CHUNKER_VERSION`, `chunks::SAFE_FENCE_CHUNKER_VERSION`, `chunks::segmented`, `segmented` | dep ops → search |
| `repair_secret_spans` | `chunks` | 2 | `chunks::delete_chunks_matching`, `chunks::read_chunks` | dep ops → search |
| `stats` | `chunks` | 6 | `*`, `chunks::read_chunks`, `read_chunks` | dep ops → search |

### ops → facts (27 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `cli_reads` | `facts` | 126 | `*`, `EDGE_SPACE`, `OwnerOnlyCache`, `OwnerOnlyCache::default`, +32 | dep ops → facts |
| `cli_reads` | `takes` | 4 | `all_takes`, `read_take`, `takes::all_takes`, `takes::read_take` | dep ops → facts |
| `cli_reads` | `timeline` | 17 | `TimelineRecord`, `eligible_page`, `event_visible`, `timeline::TimelineRecord`, +2 | dep ops → facts |
| `eval_capture` | `facts` | 37 | `*`, `FactRecord`, `FactRecord::default`, `ProbeCell::opt_text`, +16 | dep ops → facts |
| `eval_capture` | `timeline_queries` | 3 | `timeline_queries::timestamptz_text`, `timestamptz_text` | dep ops → facts |
| `eval_harness_catalog` | `facts` | 1 (test) | `facts::FactRecord::default` | dev-dep ops → facts |
| `eval_harness_reads` | `facts` | 4 | `facts::for_each_source_fact`, `facts::read_fact`, `for_each_source_fact`, `read_fact` | dep ops → facts |
| `jobs` | `dream` | 10 | `*`, `dream::jsonb`, `dream::jsonb_check`, `jsonb`, +1 | dep ops → facts |
| `jobs` | `facts` | 66 | `EDGE_SPACE`, `ProbeCell::Bytes`, `ProbeCell::Null`, `ProbeCell::jsonb`, +16 | dep ops → facts |
| `jobs` | `timeline_queries` | 94 | `*`, `jsonb_field_text`, `jsonb_text`, `timeline_queries::jsonb_field_text`, +3 | dep ops → facts |
| `persistence` | `facts` | 42 | `*`, `DuplicateRowsArgs`, `EachRow`, `ExpireFactArgs`, +27 | dep ops → facts |
| `persistence` | `timeline` | 3 | `TimelineRecord`, `timeline::TimelineRecord` | dep ops → facts |
| `persistence` | `timeline_queries` | 9 | `ConnectorFenceInput`, `TimelineHistoryInput`, `jsonb_text`, `timeline_queries::ConnectorFenceInput`, +3 | dep ops → facts |
| `repair_attribution` | `facts` | 7 | `facts::read_fact`, `facts::source_rows`, `facts::store_fact_attribution`, `read_fact`, +2 | dep ops → facts |
| `repair_scans` | `facts` | 12 | `PrivacyPolicy`, `facts::PrivacyPolicy`, `facts::md5_hex`, `facts::privacy::page_guarded`, +6 | dep ops → facts |
| `repair_scans` | `timeline` | 3 | `TimelineRecord`, `timeline::TimelineRecord` | dep ops → facts |
| `repair_secret_spans` | `facts` | 10 | `*`, `FactRecord`, `facts::FactRecord`, `facts::read_fact`, +5 | dep ops → facts |
| `repair_secret_spans` | `takes` | 6 | `*`, `TakeRecord`, `page_takes`, `takes::TakeRecord`, +2 | dep ops → facts |
| `repair_secret_spans` | `timeline` | 3 | `*`, `TimelineRecord`, `timeline::TimelineRecord` | dep ops → facts |
| `repair_secret_spans` | `timeline_queries` | 3 | `timeline_queries::page_and_event_entries`, `timeline_queries::redaction_dedup_rows`, `timeline_queries::rewrite_timeline_column` | dep ops → facts |
| `repair_twin_merge` | `facts` | 4 | `entity_rows`, `facts::entity_rows`, `facts::write_fact`, `write_fact` | dep ops → facts |
| `repair_twin_merge` | `timeline_queries` | 4 | `move_twin_timeline`, `timeline_queries::move_twin_timeline`, `timeline_queries::twin_timeline_reference`, `twin_timeline_reference` | dep ops → facts |
| `stats` | `facts` | 15 | `*`, `OwnerOnlyCache::default`, `PrivacyPolicy`, `ProbeCell::Null`, +10 | dep ops → facts |
| `stats` | `takes` | 1 | `takes::all_takes` | dep ops → facts |
| `stats` | `timeline` | 4 | `*`, `TimelineOptions`, `TimelineOptions::default`, `timeline::TimelineOptions` | dep ops → facts |
| `telemetry` | `facts` | 6 | `ProbeCell::opt_jsonb`, `ProbeCell::opt_text`, `ProbeRow`, `facts::purge_probe::ProbeCell`, +1 | dep ops → facts |
| `volunteer_events` | `facts` | 10 | `ProbeCell::opt_text`, `ProbeCell::text`, `ProbeRow`, `facts::purge_probe::ProbeCell`, +1 | dep ops → facts |

### ops → sync (1 module pairs, allowed direction)

| From module | To module | Sites | Imported items (first 4) | Lands in |
|---|---|---:|---|---|
| `jobs` | `seed` | 1 | `seed::MANIFEST` | dep ops → sync |

### Corrected pre-existing owner pairs

| From module | To module | Sites | Imported items | Lands in |
|---|---|---|---|---|
| `chunk_queries` | `owner_only` | 3 | `*`, `OwnerOnlySources::read`, `facts::OwnerOnlySources` | dep search → access; hidden by the old resolver |
| `memory_mutation_reads` | `generations` | 1 | `facts::hidden_by_rederive` | dep facts → pages; hidden by the old resolver |
| `question_reads` | `generations` | 1 | `facts::hidden_by_rederive` | dep facts → pages; hidden by the old resolver |
| `timeline_queries` | `trust` | 6 | `*`, `TimelineTrust::default`, `timeline::TimelineTrust` | dep facts → access; hidden by the old resolver |
| `timeline_queries` | `write_receipt` | 6 | `*`, `TimelineReceipt::default`, `timeline::TimelineReceipt` | dep facts → access; hidden by the old resolver |

The final policy correction compares macro-path domains, not module names. Generated-item import checks use target provenance, so unrelated macro names do not taint ordinary imports. Strict serde validation applies through nested cfg_attr wrappers. The new macro use/path-metavariable ban has zero real-tree occurrences (808 Rust files, four macros, five arms before the change).
