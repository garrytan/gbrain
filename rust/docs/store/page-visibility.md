# The brain store: page visibility guards

Some TypeScript files and parity tests this page names reach master in later changes. A release without them does not offer what those files describe for a Rust brain.

Part of the store contract in [rust/README.md](../../README.md) ("The brain store"): the rules there apply to every method here.

A remote page write first learns whether its caller may see the page it names, which of a list of pages the
caller reads, what its visibility check opens with, and whether a stored writer carries a slug fence. PGLite and
Postgres ran these reads through `executeRaw` in `src/core/persistence/page-visibility.ts` (`remoteTargetHidden`,
`remotePageAccess`, `authorizePageVisibility` and `storedOwnerSpeaksForItself`). The SQL now lives in `src/core/engine-sql/page-visibility.ts`. The store answers
the page reads from its page records (`crates/gbrain-store/src/page_visibility.rs`) and the fence from the
local writer registration it already keeps; it adds no keys.

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.readPageHiddenFromCaller(sourceId, slug, policy)` | `true` when the page row of the source (live or soft-deleted) fails `policy`; `false` for a missing page | `readPageHiddenFromCaller` |
| `brain.readWriteVisibilityProbe(sourceId, slug, policy)` | `{ any_labelled, identity_may_open, owner_only_source, owner_only_any }`. `any_labelled` is whether any `access_members` row holds the labelled-only grant (`EXISTS (SELECT 1 FROM access_members WHERE labelled_only)`): a disabled or removed member still counts, and the owner is not excluded here (the later writer check excludes it). `identity_may_open` is `null` when the page row (live or soft-deleted) is missing or passes `policy`, else whether it names readers (`readable_by`) or a folder rule of its source is stamped on it. `owner_only_source` is whether this source has `config ->> 'kind'` `imessage` or `config ->> 'owner_only'` `true`. `owner_only_any` is whether any source is owner-only or any owner-only mark was ever set (once one is, it stays on) | `readWriteVisibilityProbe` |
| `brain.readPagePrivacyHidden(sourceId, slug, honorAliases)` | `true` when the live page fails the privacy part alone (`privacyPartSql`: its own fields, derived origin and declared lineage, judged by `privacy_allows`), `false` when it passes, `null` when it has no live row (missing or soft-deleted). `honorAliases` is whether the privacy aliases count, as the rendered fragment says | `readPagePrivacyHidden` |
| `brain.readCallerPageAccess(pages, policy)` | `[{ source_id, slug, readable }]`, one row per distinct `{ sourceId, slug }` of `pages` that names a page row, `readable` when the row is live and passes `policy`. Rows come in pair order; PGLite sets no order | `readCallerPageAccess` |
| `brain.readPrivateOnlySlugs(slugs, sourceId, sourceIds, includeDeleted, policy)` | the distinct slugs of `slugs`, in byte order, that have at least one page row in the scope (live rows only unless `includeDeleted`) and whose every such row fails `policy` (`page_hidden`). The scope is the SQL's: a non-empty `sourceIds`, else a non-empty `sourceId`, else every source. PGLite answers in no set order; the caller makes a set of it | `readPrivateOnlySlugs` (private-visibility.ts `findPrivateOnlySlugs`, get_page's fuzzy candidates) |

`policy` is the store `PrivacyPolicy` of `facts/privacy.rs` (`page_hidden`). With `entityPrivacy` false it is the
member-access part alone (the page's readers, and the origin of a derived page): the `access` part of the members.

## TypeScript members

`src/core/rust-engine/store-members/page-visibility.ts` answers the BrainEngine members on a Rust brain.

- `readPageHiddenFromCaller` and `readCallerPageAccess` take `{ policy: 'read' | 'access' }`. The `read` part
  renders `privatePagesFilterForCaller('p')` and maps it through `storePageTextPolicy`, as the other page reads do.
  The `access` part renders `callerAccessAllowedSql('p')` in the current access record and serves matching no-caller
  or fresh reference renderings with the caller's reader identity, private-readable grant, satisfied folder rules,
  pending prefixes, labelled-only grant and member-lineage fields. The extended reference forwards its folder fields
  with `callerRecord: true`. The capability is `pages`.
- `readWriteVisibilityProbe(sourceId, slug)` renders `readPolicyFragment('p', [], true)` (the empty identity with
  privacy, which equals the no-caller rendering) and maps it through `storePageTextPolicy`.
- `readPagePrivacyHidden(sourceId, slug)` passes `honorAliases` as `pagePolicyFlags(privacyPartSql('p')).honorAliases`, so it
  equals what the SQL renders. The owner's own page write (`ownerRewriteOf`) reads it to keep a private page private. The
  capability is `pages`.
- A caller on a brain whose config holds no member-access restriction renders the short member-access form, anonymous
  or with a reader identity. The page members judge it under the restricted rendering instead (`judgeWidenedCaller`),
  and so does the probe for any unrestricted caller, since its identity is always empty. The restricted rendering only
  adds conditions, so it never shows a page the short form hides; it hides no more while no page carries
  `readable_by`, which the store's restriction flag (`access.restrictions_present`, set on the first such write, never
  cleared) guarantees whenever the config says unrestricted. A reader identity reaches the policy only through a
  page's readers, so the same holds for a member caller
  (`test/engine-parity/c1-carry-caller-page-reads.test.ts`, the unrestricted-brain caller).
- `readPageWorldVisible(sourceId, slug)` is the reason path's read (`persistence/change-reason.ts`): a commit keeps
  its change reason only while the page is world-visible. It renders `privatePagesFilterFragment('p')` (the anonymous
  read policy) under an anonymous restricted record with the caller's identity and grant emptied, maps it through
  `storePageTextPolicy` and asks `brain.readCallerPageAccess` for the one pair: `true` when the page is live and
  passes. As in the SQL fragment, the caller's folder coverage still hides a page under a covered prefix (the store
  applies coverage for the empty identity too), and an owner caller's policy is sent with the owner-only test off. It
  adds no store method. The capability is `pages`.
- `readWriterSlugFence(principal)` (`src/core/rust-engine/store-members/page-visibility.ts`) reads a `local_cli` or
  `local_stdio` writer's stored grant ceiling (`brain.readLocalWriter`) and returns its `slugPrefixes`, or `null` when
  no writer has the id. The id first goes through `uuidText`, so an id that is not a uuid fails with the `22P02`
  message Postgres gives for `$1::uuid`, and an upper-case or braced id reads the same writer. An `oauth_client` is
  refused with `engine_capability_missing` (the Rust engine serves no OAuth write grant). Another kind carries no
  fence and reads nothing. The capability is `persistence_journal`. Tests:
  `test/engine-parity/c1-effect-pass-served.test.ts`.

## Differences from PGLite

- **A page with no live row.** When the earlier checks in `authorizePageVisibility` have not already decided a remote
  write, `hiddenUnder` (`src/core/persistence/page-visibility.ts`) sends `SELECT 1 FROM pages ... AND NOT (<policy>)` through
  `executeRaw`, with the policy text from `writerReadPolicySql`, to judge any row at the slug (live or soft-deleted) under the
  writer's policy, the privacy part too when required; no row is not hidden. A Rust brain refuses that `executeRaw` with
  `engine_capability_missing` (`raw_sql`). The store's `brain.readPageHiddenFromWriter` answers the same question, but no
  TypeScript code calls it ([remote-links.md](remote-links.md)).
- **Owner-only sources.** A page policy for a caller that is not the owner ends with the owner-only test
  (`ownerOnlyAllowedSql`). The member reads which form the policy text carries and sends it as `ownerOnly`
  (`ownerOnlyFormIn`): `fn` when the text holds `ownerOnlyPageSql(alias, 'fn')`, `closed` when it holds
  `ANY_OWNER_ONLY_SQL`, `off` when it holds neither (the owner). The store applies the same form in `page_hidden`
  (`owner_only.rs`), so every read that goes through `page_hidden` applies it, not only these three. `closed`: while
  any source is owner-only, every page is hidden. `fn`: a page is hidden when its source is owner-only, or when it is
  a concept or question with a `concept-provenance` / `synthesized_from` link to a page in an owner-only source, or when
  its recorded inputs (`derivation_inputs`, transitively) reach a marked row or a row held in an owner-only source, as
  the function's walk does ([facts.md, "Derivation inputs"](facts.md#derivation-inputs-generationsderivation_inputsrs)).
  `ownerOnly` is always one of the three forms: master's
  member names the `fn` form `lineage`, which the store reads as `fn`; a policy with no `ownerOnly` is `closed`, and
  any other value (`null` too) is refused before the store reads
  (`tests/owner_only_form_contract.rs`).

- **Callers the store does not render.** Both the `read` and `access` parts serve matching reference records with
  the caller's folder rules and pending prefixes, including ordinary members, labelled-only members and member-lineage
  reads (`callerReference`). An audience of several identities is served by `readPageSnapshot` only (the store judges the page
  once per identity, `PrivacyPolicy.audience`; row 32e-b-5). An audience whose policy matches none of the supported reference renderings, including
  an audience at any other page member, is refused by both page members with
  `engine_capability_missing` before any read. A remote write's writer is the exception: `readLinkTargetPages` serves
  the writer's one identity with the folder rules it satisfies and the labelled-only grant
  ([remote-links.md](remote-links.md)), so a labelled-only member's rewrite of a page it is not named on ends on
  `page_not_found`, as on PGLite and Postgres.
- **OAuth clients.** For an `oauth_client` principal, PGLite and Postgres read the stored client's
  `bound_slug_prefixes` (its `delegated_slug_prefixes` for a delegated write), or `null` when the client is gone.
  `readWriterSlugFence` on Rust refuses with `engine_capability_missing` before any read. An OAuth write on Rust is
  refused earlier, at `readOAuthClientWriteGrant` (`src/core/persistence/authority.ts`).
- **Writer ids.** All three engines parse the writer id as a `uuid`: an id that is not one fails with the same `22P02`
  message, and an unknown id gives `null`.
