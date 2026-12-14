# The brain store: page mutation reads

Part of the store contract in [rust/README.md](../../README.md) ("The brain store"): the rules there apply to every method here.

A page write (`put_page`, `capture`, `revert_version` and the other page mutations in
`src/core/persistence/page-mutations.ts`) reads the stored page and its versions before it admits the write. PGLite and
Postgres run the SQL in `src/core/engine-sql/page-mutation-reads.ts` (`PAGE_MUTATION_READS_SQL`, the statements the
caller ran). The store answers from the page and version records the other families write
(`crates/gbrain-store/src/page_mutation_reads.rs`). It keeps no records of its own and adds no key prefix.

| Member | Returns |
| --- | --- |
| `brain.readStoredPageHead(sourceId, slug)` | `{ type, trust_tier, title, frontmatter }` of the page at the slug in the source, a soft-deleted page too (the statement has no `deleted_at` filter), or null. A record the store never stamped reads `trust_tier` as `unknown`, the column default. A remote `put_page` unquotes a page's own quoted read against it |
| `brain.readVersionSourcePath(versionId, pageId)` | The version's `source_path` when the version belongs to the page, else null. A `revert_version` on an unclaimed rooted source whose current revision has no file is judged file-backed by it |

The enforced member CLI (`GBRAIN_ENFORCED_MEMBER`, `src/cli/enforced-member.ts`) reads four more things around a write. It
sends each read as SQL text through `executeRaw` in that file, and no `BrainEngine` member serves it:

- `memberPageView` asks whether the member's read policy (`readPolicyFragment`, with `labelledOnlyForSql` for a labelled-only
  member) admits the page row, and for a new slug whether the folder rules over it (`gbrain_access_folder_rules`) admit it.
- `storedPage` reads the stored page's type, frontmatter, body columns and body storage for the label check.
- `namesHiddenPage` (the output guard) asks which candidate slugs name a page the member's policy does not admit.

A Rust brain refuses `executeRaw` with `engine_capability_missing` (`raw_sql`), so on a Rust brain each of these checks refuses
before it reads. The store has the four reads in the table below (`crates/gbrain-store/src/page_mutation_reads.rs` and the napi
family `page_mutation_reads.rs`), but TypeScript calls only one of them: the `readStoredPageHead` store member
(`src/core/rust-engine/store-members/page-mutation-reads.ts`) calls `brain.readStoredPageLabels` to read the page's
`body_storage`. No `src/core/rust-engine` adapter wraps `readMemberPageReadable`, `readSlugFolderRules` or
`readHiddenPageSlugs`, and no TypeScript code calls them.

| Member | Returns |
| --- | --- |
| `brain.readStoredPageLabels(sourceId, slug)` | `{ type, frontmatter, compiled_truth, timeline, body_storage, body_bytes }` of the page at the slug in the source, as stored: a soft-deleted page too, and no withdrawal overlay (`getPage` overlays one, so it is not the read). A segmented page's two body columns are null, so the label check refuses it. Null for no such page |
| `brain.readMemberPageReadable(sourceId, slug, policy)` | Null when the source holds no row at the slug (a soft-deleted row is a row); else whether `policy` (the member's access and the privacy part, `page_hidden`) admits it. It answers what `memberPageView` asks of an existing row |
| `brain.readSlugFolderRules(sourceId, slug)` | The `<source>:<rule id>` of every rule of the source whose prefix covers the slug, by rule id (`gbrain_access_folder_rules`), whether or not a page exists there; null when none does. It answers what `memberPageView` asks of `gbrain_access_folder_rules` for a new slug |
| `brain.readHiddenPageSlugs(slugs, hiddenSources, policy)` | The slugs that name a page in some source and no page `policy` admits outside `hiddenSources` (a soft-deleted row counts), in byte order. It point-reads each requested slug in every source, archived ones included, and never scans the brain's pages, so it costs the slugs asked and not the size of the brain. It answers what `namesHiddenPage` asks |

The store reads are tested in the store only (`crates/gbrain-store/tests/enforced_member_reads.rs`): a labelled-only member's
read of an existing page reads true for a page that names the member (or one of its identities, or a folder rule it satisfies),
false for one that does not, and null for no row, soft-deleted rows included. The enforced member CLI is tested on PGLite and
Postgres (`test/enforced-member.serial.test.ts`, `test/enforced-member-writes.serial.test.ts`); no test runs it on a Rust brain.

`capture --file` reads the source's local path through `readSourceLocalPath`, the member
[memory_mutation_reads.md](memory_mutation_reads.md) documents (the same statement).

The trust page handlers' two reads are `trust/page_version_reads.rs`: `brain.readPageVersion(versionId, pageId)` is the whole
`page_versions` row (`SELECT *`, every column in table order; `trust_tier` reads `unknown` and `body_storage` `inline` when the record names none,
and `content_hash` is null on an inline snapshot) when the version belongs to the page, null otherwise; `brain.readProposalTargetRevision(proposalId)`
is the `knowledge_revision` of the page a `pages`-targeting trust proposal names (a soft-deleted page too), null for another table, a missing page or an
unknown proposal. Tests: `crates/gbrain-store/tests/page_version_reads.rs`, `test/engine-parity/part7b-72-b.test.ts`.
