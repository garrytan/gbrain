# File claims

The recorded-origin census a managed page removal or move runs before it touches a file
(`findLiveFileClaimants` in `src/core/persistence/file-claims.ts`): which other live pages of the source record the
same file. SQL once in `src/core/engine-sql/file-claims.ts`, served by `gbrain_store::file_claims`
(`rust/crates/gbrain-store/src/file_claims.rs`; TypeScript member in `src/core/rust-engine/store-members/file-claims.ts`).
Both members are preparation reads (`TYPED_PREPARATION_READS`), so Postgres keeps the preparation deadline on them.

| Member | Answer | SQL |
|---|---|---|
| `brain.readSourceMaxPageId(sourceId)` | `number`: the highest page id of the source, soft-deleted pages included; 0 for a source with no pages or no such source. The census's inclusive id ceiling | `SELECT max(id) AS id FROM pages WHERE source_id=$1` |
| `brain.listFileClaimCandidates(read)` | `{ id, slug, source_path, source_uri }[]`: up to 100 live pages of `read.sourceId`, other than `read.pageId`, with `read.afterId < id <= read.maxId`, in id order, whose recorded path ends in `read.fileName` or whose `file:` URI ends in one of `read.uriNames` | `fileClaimCandidatesQuery` |

Name rules (the same on every engine):

- A recorded path matches when the text after its last `/`, once `\` is read as `/` and edge spaces are trimmed, is the
  file name after its last `\`. On POSIX (`win32: false`) the slash-only name of the trimmed path must also be the
  whole file name, since a `\` is an ordinary file-name character there.
- A recorded URI matches when it starts with `file:` and the text after its last `/` is one of the URI names.

The census pages by id: the caller reads the ceiling once, then asks for windows after the last id it saw until a
window comes back short. Realpath, not these reads, decides whether a candidate names the same file.

The store keeps no name index, so each window scans the source's page records in id order (`link_slug_reads::source_pages`,
a source-prefix scan, not brain-wide): O(pages in the source) per window. Both reads go through the store's bound view,
so inside a transaction they see its uncommitted pages and not a rolled-back one.
