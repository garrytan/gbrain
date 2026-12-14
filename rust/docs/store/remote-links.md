# The brain store: Remote links effect

Part of the store contract in [rust/README.md](../../README.md) ("The brain store"): the rules there apply to every method here.

The reads and writes of the `links` effect of a remote page write (`src/core/persistence/effect-links.ts`, link_source
`mcp-remote-mention`) and the re-arm of a finished batch's `links` effects (`persistence/effect-journal.ts`
`queueLinksReconcile`). The TypeScript statements are in `src/core/engine-sql/remote-links.ts`; the store module is
`rust/crates/gbrain-store/src/remote_links.rs`, with the re-arm in `persistence/effect_worker.rs`; the addon methods
are in `rust/crates/gbrain-napi/src/families/remote_links.rs`. The family adds no keys: it reads links through the
origin index of `links.rs` and pages through `pages.rs`. Which targets get an edge stays with the effect.

| JS | Resolves | Mirrors |
| --- | --- | --- |
| (TypeScript only) `setEffectTransactionLimits()` | nothing: the store has no lock wait or statement limit. Refuses `store_closed` on an ended transaction | `setEffectTransactionLimits` |
| `brain.readOwnedLinks(linkSource, originPageId)` | `[{ id, slug }]`: the edges whose `link_source` is `linkSource` and whose origin is the page, each with its target's slug, by link id (PGLite sets no order) | `readOwnedLinks` |
| `brain.deleteOwnedLinks(originPageId, linkSource, ids)` | how many of the edges among `ids` it removed; an edge another producer or another origin owns stays | `deleteOwnedLinks` |
| `brain.readLinkTargetPages(sourceId, slugs, policy, honorAliases)` | `[{ slug, readable, visible }]` for each live page of the source among `slugs`. `readable` is the writer's read policy (null: every page; a writer with no identities, folder rules or coverage is the record form with no readers, `callerRecord`); `visible` is the privacy part alone (`privacyPartSql`, `privacy_allows`) | `readLinkTargetPages` |
| (addon only: no TypeScript adapter or engine method) `brain.readPageHiddenFromWriter(sourceId, slug, policy, hidePrivate, honorAliases)` | `true` when the row at the slug, live or soft-deleted, fails the writer's read policy (the privacy part too when `hidePrivate`); `false` when the source has no row there. The same policy form as `readLinkTargetPages` (`readable`, `visible`) judged on `read_page`, which returns a soft-deleted row too, where `readLinkTargetPages` skips it | none in TypeScript |
| `brain.rearmLinksEffects({ sourceId, requestIds, slugs })` | how many `links` effects of the requests (of the slugs when given) it queued again: unclaimed, due now, error and outcome cleared, and marked `batch_reconciled`. An effect already marked or recovering is left. The store keeps no persistence protocol setting, so the protocol predicate always holds | `rearmLinksEffects` |

The TypeScript member reads each id as the SQL's parameter does before any store call: a link id as an element of
`$1::bigint[]`, the origin page id as `origin_page_id=$2`, an INTEGER column. Text that is not an optional sign and
decimal digits refuses 22P02 (`invalid input syntax for type bigint: "<id>"`, or `integer` for the origin page id), and a
value past the column's range refuses 22003 (`value "<id>" is out of range for type integer`), on every engine
(`test/engine-parity/c1-remote-links.test.ts`).

The writer's read policy is gathered by `persistence/page-visibility.ts` (`writerReadPolicy`). The TypeScript member
renders it as PGLite renders it and serves it only when the text equals the no-caller member-access rendering or a fresh
record's rendering for the writer's one reader identity, with or without the owner flag; the store then judges each page
with `page_hidden` (facts/privacy.rs), as `readCallerPageAccess` does. The owner speaking for itself renders the identity
text without the owner-only clause, which the store reads as no owner-only test, the answer PGLite gives the owner.

Also served:

- A writer with no identity: a fresh record of its own folder coverage (sent as `folder_coverage` with `caller_record`, so the
  record's prefixes replace the store's live pending prefixes, as `coverageSql` reads them inside a record).
- One identity that satisfies folder rules, or whose record names pending prefixes: the same record with `satisfied_rule_ids` and
  `folder_coverage` (sent with `caller_record`), judged for that identity. A page stamped with a rule the writer does not satisfy
  (a retired stamp too, which `stamped_rules` keeps) is not readable; a page under a pending prefix is not readable.

These writers refuse `engine_capability_missing` before any store read, because the store does not model them:

- A labelled-only writer (`labelledOnly`, GBRA-108 design 1).
- Several identities, or no identity list.
- An identity or satisfied-rule set holding an invalid entry (`validIdentity`, `validQualifiedRuleId`). No stored writer can hold
  one (ids are checked on write), so this guards the member's own argument.
- An empty identity beside satisfied rules or the owner flag.

A seeded copy, which holds no folder rules or stamps, refuses every writer policy with `folder_rules_unseeded`. These refusals are
pinned in `test/engine-parity/c1-remote-links.test.ts` (the untranslatable-policy cases and the seeded-copy case).

Any other policy text (text that is not the one-identity record form the store models) also refuses
`engine_capability_missing` before any read. In TypeScript only the links effect (`src/core/persistence/effect-links.ts`)
calls this member.

The addon also has two store calls that no TypeScript code calls: `brain.readPageHiddenFromWriter` (the last read row in
the table above) and `brain.readSlugFolderRules` ([page-mutation-reads.md](page-mutation-reads.md)). They exist in the Rust
store (`remote_links.rs`, `page_mutation_reads.rs`) and in the napi families, but no `src/core/rust-engine` adapter wraps
them and no `BrainEngine` method reaches them. So a labelled-only writer refuses `engine_capability_missing` as listed
above. On PGLite and Postgres, `test/access-labelled-only.test.ts` pins the labelled-only page-write refusal
`access_labelled_only_unnamed`, and `test/owner-remote-private-writes-gst2091.test.ts` pins the owner's soft-deleted private
page. Neither test runs a Rust arm.

An OAuth client writer (the HTTP transport) cannot write to a Rust brain yet (named limit OAUTH-PUT-1). The submission
stops at `readOAuthClientWriteGrant` (`src/core/persistence/authority.ts`), which the Rust engine does not serve: the
caller gets "This brain's engine does not support readOAuthClientWriteGrant yet (it needs the persistence_journal
capability), so nothing ran." `readWriterSlugFence` also refuses an `oauth_client` with `engine_capability_missing`
([page-visibility.md](page-visibility.md)). PGLite and Postgres read the stored client's grant and its bound or
delegated slug prefixes. Test: `test/engine-parity/c1-effect-pass-served.test.ts`.
