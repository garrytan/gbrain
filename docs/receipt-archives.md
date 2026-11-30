# Receipt archives outside git

Large compressed receipts live in GitHub Releases, not in git. A report that needs one keeps a row in
[receipts-manifest.json](receipts-manifest.json) under `external_archives`: the release asset's URL, its sha256 and
its size. Anyone can download the archive and get exactly the bytes the report was written from, and the repository
stops growing by every archive's size.

This matters because every byte committed here stays in every clone. Compressed archives (`.tgz`, `.tar.zst`,
`.jsonl.gz`, `.ndjson.gz`) already take about 1.45 GiB of the repository, git can't compress them further, and one
results pull request added 174 MiB. Archives committed before this rule stay where they are; nothing rewrites
history.

## Publish an archive

1. Pick a release tag named `receipts-<report date>-<short name>`, such as `receipts-2026-12-03-ontology-sql`.
2. Publish the file and add its manifest row in one step:

   ```sh
   bun eval/runner/receipt-artifacts.ts publish --id 2026-12-03-ontology-sql-cells \
     --file eval/reports/ontology-sql/cells.tgz --tag receipts-2026-12-03-ontology-sql \
     --report docs/benchmarks/2026-12-03-ontology-sql.md --note "Per-cell receipts for every counted cell."
   ```

   It copies the file once into a private temporary directory and works only on that copy. It first runs the receipt
   secret scan on it (`scripts/scan-receipts.sh <file>`), because a release asset is public the moment it uploads, and
   stops when the scan finds a secret or can't read the file; the copy it scanned is the copy it uploads. The scan reads plain
   text, gzip files and tarballs; pack archives as `.tgz` or `.gz`, since it refuses zstd, xz, zip and the like
   unread. Then it creates the release when it is missing (never marked latest), uploads the file with `gh`, refuses to
   replace an asset that already exists, downloads the file back from its public URL, checks the sha256 and size, and only then
   writes the row. `add` takes the same flags and writes the row without uploading, for a file someone else published.
   When the upload succeeds but the download back fails, `publish` writes no row and says so; once the asset downloads,
   run `add` with the same flags and then `verify --id <id>`.
3. Commit the manifest change with the report. Link the archive from the report by its release URL.

Rows are data only. `archive_id` is unique, `report` is the docs page that cites the archive, `url` must be a
`receipts-` release asset of garrytan/gbrain-evals, `sha256` is 64 lowercase hex digits, `bytes` is the exact size and
`note` says what the archive holds.

## Recount from an archive

A recount script asks for an archive by id and gets a local path only after the bytes match the manifest:

```ts
import { fetchReceiptArchive } from '../eval/runner/receipt-artifacts.ts';
const cells = await fetchReceiptArchive('2026-12-03-ontology-sql-cells');
```

From a shell, `bun eval/runner/receipt-artifacts.ts path --id <id>` prints the same path, and
`bun eval/runner/receipt-artifacts.ts verify` checks every listed archive. Downloads are cached under
`eval/reports/receipt-archives/<sha256>/`, and a cached copy is hashed again on every use. A download or cached copy
whose sha256 or size differs from the manifest is deleted and refused with `RECEIPT_ARCHIVE_MISMATCH`, so a recount
never runs on bytes the report wasn't written from.

## The size guard

CI's `added-files` job refuses a change that adds a file over 5 MiB, or more than 25 MiB of new file content in all
(`scripts/check-added-files.ts`). A file moved or copied from a blob main already has costs nothing and isn't counted;
a file rewritten in place counts with its new size, because git stores the new version whole. Every commit on the
branch counts, so a file added in one commit and deleted in a later one still counts: a branch that lands as a merge
commit keeps it in history. A merge commit counts only what its own conflict resolution wrote, so merging main in adds
nothing, and a push to main counts every pushed commit. When a large file must
live in git, for example a fixture a test reads from the checkout, list its path, its blob id (`git hash-object <file>`)
and the reason in `scripts/added-file-allowlist.json`. The entry covers those exact bytes only.

## What CI checks out

CI clones with `filter: blob:none` and checks out a sparse tree (`scripts/ci-sparse-checkout.ts`): about 135 MiB to
download and 415 MiB on disk, against about 1.9 GB and 2.3 GiB for a full checkout. The tree holds every file outside
`docs/benchmarks/`, the files directly in it, every Markdown file, the preregistration registry, every artifact the
manifest pins and the receipts listed in `scripts/ci-sparse-paths.txt`; the preregistration-order job also gets every
JSON result file the registry names. A test that starts reading another receipt under `docs/benchmarks/` fails in CI
with a missing file until its path is added to that list. The checkout step itself fails when a pinned artifact or
result file is missing after it applies the set, so no check skips one quietly.

The checks that read every committed file run in the one job that checks out the whole tree, `receipt-secrets`: the
secret scan of receipts, the comparator-name scan, the product-name guard and the machine-path scan of every receipt.
On the sparse test jobs those whole-tree cases skip.

## Changelog

### 2026-11-29: Page created

New page: large receipt archives go to GitHub Releases with a sha256-pinned row in the manifest, a download helper
refuses mismatched bytes, CI refuses large added files, and CI checks out a sparse, blobless tree.
