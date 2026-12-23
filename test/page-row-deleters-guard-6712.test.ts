/**
 * #6712 PR 4b lane M (design v3.2 §2.5, eng F7): every page-row deletion of a managed Git source writes its origin's
 * deletion marker in the same transaction, so the classifier never reads a purged page's file as a new one. This lint
 * refuses a new page-row deleter in src/ (`.deletePage(`, `.deletePages(`, raw `DELETE FROM pages`) that is not a
 * reviewed caller below, and asserts the two deleters a managed source reaches call `writeOriginDeletedMarker` right
 * before the delete. A new caller either goes through the helper (and joins MARKED) or names why a managed Git source
 * never reaches it.
 */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const PATTERN = /\.deletePages?\(|DELETE FROM pages\b/g;
/** #6900: the segment-aware page delete (page-purge.ts); a call to it is a page-row deletion, its definition is not. */
const SEGMENTS = /(?<!function )\bdeletePageWithSegments\(/g;

/**
 * The deleters a managed Git source reaches (calls to `deletePageWithSegments` since #6900): each must follow
 * `writeOriginDeletedMarker(` within three lines.
 */
const MARKED: Record<string, number> = {
  'src/core/persistence/page-purge.ts': 1, // deletePurgedPage: delete_page --purge, manual and retention, and the restore-time purge replay (#9469)
};

/** Reviewed callers a managed Git source never reaches, with the number of matches each file may hold. */
const REVIEWED: Record<string, { count: number; why: string }> = {
  'src/core/pglite-engine.ts': { count: 2, why: 'engine methods forwarding to engine-sql/pages.ts' },
  'src/core/postgres-engine.ts': { count: 2, why: 'engine methods forwarding to engine-sql/pages.ts' },
  'src/core/engine-sql/pages.ts': { count: 3, why: 'the engine implementations themselves' },
  'src/core/rust-engine/store-members/pages.ts': { count: 1, why: 'the Rust engine deletePage member forwarding to the native store, as the PGLite and Postgres engine methods forward to engine-sql' },
  'src/core/rust-engine/store-members/page-ops.ts': { count: 1, why: 'the Rust engine deletePages member forwarding to the native store, as the PGLite and Postgres engine methods forward to engine-sql' },
  'src/core/persistence/page-purge.ts': { count: 1, why: 'inside deletePageWithSegments, whose callers are MARKED' },
  'src/core/engine.ts': { count: 1, why: 'doc comment of deletePages' },
  'src/core/engine-constants.ts': { count: 1, why: 'doc comment of the batch bound' },
  'src/core/bootstrap/verify.ts': { count: 1, why: 'unmanaged brains only; a managed brain removes its probe pages through delete_page --purge' },
  'src/core/transcripts/ingest.ts': { count: 1, why: 'unmanaged brains only; a managed brain deletes stale parts through the coordinator' },
  'src/core/transcripts/archive.ts': { count: 1, why: 'repo-less database mode only; a managed brain deletes stale day parts through the coordinator and a repo brain removes the files and syncs' },
  'src/core/persistence/purge-deleted.ts': { count: 1, why: 'unmanaged retention (expireRecordedTombstones); a managed brain purges through delete_page --purge' },
  'src/commands/migrate-engine.ts': { count: 1, why: 'engine migration copy, outside any source write' },
  'src/commands/migrate-access.ts': { count: 1, why: 'engine migration copy: a page purged on the source while it was copied to the target' },
  'src/commands/migrate-takes.ts': { count: 1, why: 'engine migration retry: a page the earlier run copied into the trash of the target and the source has purged since' },
  'src/core/github-source.ts': { count: 2, why: 'GitHub connector source, not a managed Git checkout' },
  'src/core/google/google-source.ts': { count: 1, why: 'Google connector source' },
  'src/core/google/sweep-shared.ts': { count: 1, why: 'Google connector sweep' },
  'src/core/persistence/source-lifecycle.ts': { count: 1, why: 'managed remove/purge retire batches (#7702/#8905): the whole source is being removed under its topology locks, and the final transaction deletes its row and bindings, ending the incarnation every deletion marker (op_checkpoints, keyed on source, incarnation and origin, with no cascade) is scoped to; the single-transaction cascade these batches split wrote no markers either, and a page an interrupted run left behind is re-imported at worst until the rerun finishes the removal' },
  'src/core/engine-sql/topology-store.ts': { count: 1, why: 'the source-lifecycle topology store removes a whole retiring source under its topology locks, then scrubs captured page images; as with source-lifecycle.ts, this ends the incarnation rather than deleting one origin that must receive an origin-deleted marker' },
  'src/core/connectors/api-source.ts': { count: 1, why: 'Fireflies/Slack connector source, unmanaged only; a managed source deletes through ManagedConnectorSync' },
};

function scan(pattern: RegExp): Map<string, number[]> {
  const found = new Map<string, number[]>();
  for (const path of new Bun.Glob('src/**/*.ts').scanSync({ cwd: ROOT })) {
    const lines = readFileSync(join(ROOT, path), 'utf8').split('\n');
    lines.forEach((line, i) => { for (const _ of line.matchAll(pattern)) found.set(path, [...(found.get(path) ?? []), i]); });
  }
  return found;
}

test('no page-row deleter outside the reviewed callers', () => {
  const raw = scan(PATTERN), segments = scan(SEGMENTS);
  const unexpected = [...[...raw].filter(([path, hits]) => REVIEWED[path]?.count !== hits.length)
    .map(([path, hits]) => `${path}: ${hits.length} page-row deletion(s); expected ${REVIEWED[path]?.count ?? 0}`),
  ...[...segments].filter(([path, hits]) => MARKED[path] !== hits.length)
    .map(([path, hits]) => `${path}: ${hits.length} deletePageWithSegments call(s); expected ${MARKED[path] ?? 0}`)];
  expect(unexpected).toEqual([]);
  const stale = [...Object.keys(MARKED).filter(path => !segments.has(path)), ...Object.keys(REVIEWED).filter(path => !raw.has(path))];
  expect(stale).toEqual([]);
});

test('the deleters a managed Git source reaches write the deletion marker right before the delete', () => {
  const found = scan(SEGMENTS);
  for (const [path, count] of Object.entries(MARKED)) {
    const lines = readFileSync(join(ROOT, path), 'utf8').split('\n');
    const hits = found.get(path) ?? [];
    expect(hits).toHaveLength(count);
    for (const line of hits) expect({ path, line: line + 1, marked: lines.slice(Math.max(0, line - 3), line).some(prior => prior.includes('writeOriginDeletedMarker(')) })
      .toEqual({ path, line: line + 1, marked: true });
  }
});

test('#13375: a connector asks to keep its pages before every delete', () => {
  const found = scan(/\.deletePages\(/g);
  for (const path of ['src/core/github-source.ts', 'src/core/google/google-source.ts', 'src/core/google/sweep-shared.ts', 'src/core/connectors/api-source.ts']) {
    const lines = readFileSync(join(ROOT, path), 'utf8').split('\n');
    const hits = found.get(path) ?? [];
    expect(hits).not.toEqual([]);
    for (const line of hits) expect({ path, line: line + 1, asked: lines.slice(Math.max(0, line - 5), line + 1).some(prior => prior.includes('if (!await keepDeletedPages(')) })
      .toEqual({ path, line: line + 1, asked: true });
  }
});
