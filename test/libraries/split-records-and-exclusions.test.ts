/**
 * Archives compressed by block tools (a record can cross gzip members), and
 * `-word` exclusions in library searches.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { wikiRevisionAdapter } from '../../src/core/libraries/adapters/wiki-revision.ts';
import { buildBoundedFts5Query } from '../../src/core/libraries/coverage.ts';
import type { LibraryCallerDescriptor } from '../../src/core/libraries/grants.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { attachLibraryHost, indexLibraryHost, reopenCitationHost, searchLibrariesHost } from '../../src/libraries/runtime.ts';

const OWNER: LibraryCallerDescriptor = { isTrustedLocalCli: true, isUnrestrictedLocalStdio: true, requiredPrincipalSets: [], isOwner: true, restricted: false };
const row = (n: number, text: string) => JSON.stringify({
  doc_id: `depot-${n}`, article_title: `Relief Depot ${n}`, section: 'History', revision_id: `r${n}`, revision_timestamp: `1906-04-1${n}T12:00:00Z`, text,
});
const ROWS = [1, 2, 3, 4, 5].map((n) => row(n, `Depot ${n} sheltered refugees — blankets, café stoves — ${n === 3 ? 'in Oakland' : 'in San Francisco'}.`));
const split = (text: string, size: number) => {
  const buf = Buffer.from(text, 'utf8');
  const parts: Buffer[] = [];
  for (let i = 0; i < buf.byteLength; i += size) parts.push(gzipSync(buf.subarray(i, i + size)));
  return Buffer.concat(parts);
};

let engine: PGLiteEngine;
let root: string;
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'gb-lib-split-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
afterAll(async () => {
  await engine.disconnect();
  rmSync(root, { recursive: true, force: true });
});

async function attach(slug: string, bytes: Buffer) {
  const corpus = join(root, `${slug}-corpus`);
  const gbrainHome = join(root, `${slug}-home`);
  mkdirSync(corpus);
  mkdirSync(gbrainHome);
  writeFileSync(join(corpus, 'part.jsonl.gz'), bytes);
  await attachLibraryHost(engine, { librarySlug: slug, title: slug, adapterId: 'wiki-revision-v1', backend: 'local', bucketUri: corpus, configuredBackupBucket: null, gbrainHome });
  return gbrainHome;
}
const search = (slug: string, gbrainHome: string, query: string) => searchLibrariesHost(engine, {
  query, caller: OWNER, requestedSlugs: [slug], explicitScope: true, limitPerLibrary: 10, gbrainHome,
});

describe('records that cross gzip members', () => {
  test('every block size yields the same records, each with a slice that matches its bytes', () => {
    const parse = (bytes: Buffer) => wikiRevisionAdapter.parseObject({ librarySlug: 'x', objectKey: 'k', objectSha256: '0'.repeat(64), framing: 'gzip_members', bytes });
    for (const ending of ['\n', '\r\n', '']) {
      const text = ROWS.join(ending || '\n') + ending;
      const want = parse(gzipSync(Buffer.from(text))).map((d) => [d.doc_canonical_key, d.body, d.slice_sha256]);
      expect(want).toHaveLength(5);
      const total = Buffer.byteLength(text);
      for (let size = 7; size <= total; size += size < 60 ? 1 : 13) {
        expect(parse(split(text, size)).map((d) => [d.doc_canonical_key, d.body, d.slice_sha256])).toEqual(want);
      }
    }
  });

  test('members that each end in a whole record without a newline stay separate records', () => {
    const bytes = Buffer.concat(ROWS.map((r) => gzipSync(Buffer.from(r))));
    const docs = wikiRevisionAdapter.parseObject({ librarySlug: 'x', objectKey: 'k', objectSha256: '0'.repeat(64), framing: 'gzip_members', bytes });
    expect(docs.map((d) => d.inner_start)).toEqual([0, 0, 0, 0, 0]);
  });

  test('a damaged record still fails the index instead of being skipped', () => {
    const bytes = split(`${ROWS[0]}\n${ROWS[1]!.slice(0, 40)}\n${ROWS[2]}\n`, 50);
    expect(() => wikiRevisionAdapter.parseObject({ librarySlug: 'x', objectKey: 'k', objectSha256: '0'.repeat(64), framing: 'gzip_members', bytes })).toThrow();
    const cutShort = Buffer.concat([split(`${ROWS[0]}\n${ROWS[1]!.slice(0, 40)}`, 50), gzipSync(Buffer.alloc(0))]);
    expect(() => wikiRevisionAdapter.parseObject({ librarySlug: 'x', objectKey: 'k', objectSha256: '0'.repeat(64), framing: 'gzip_members', bytes: cutShort })).toThrow('middle of a record');
  });

  test('indexes after an interruption, and reopens every citation from the original archive', async () => {
    const bytes = Buffer.concat([split(`${ROWS[0]}\n${ROWS[1]}\n`, 90), split(`${ROWS.slice(2).join('\n')}\n`, 90)]);
    const home = await attach('split-members', bytes);
    await expect(indexLibraryHost(engine, {
      librarySlug: 'split-members', gbrainHome: home, fragmentSizeDocs: 1,
      faultInjection: { point: 'midFragment', onFragmentSeq: 1, trigger: () => { throw new Error('SIMULATED_CRASH'); } },
    })).rejects.toThrow('SIMULATED_CRASH');
    const done = await indexLibraryHost(engine, { librarySlug: 'split-members', gbrainHome: home, fragmentSizeDocs: 1 });
    expect(done.status).toBe('indexed');
    const hits = await search('split-members', home, 'sheltered refugees');
    expect(hits.items.map((i) => i.title).sort()).toEqual([1, 2, 3, 4, 5].map((n) => `Relief Depot ${n} — History`));
    for (const item of hits.items) {
      const reopened = await reopenCitationHost(engine, { citationId: item.citation_id, caller: OWNER, gbrainHome: home });
      expect(JSON.stringify(reopened)).toContain('sheltered refugees — blankets, café stoves');
    }
  }, 60_000);
});

describe('excluded words in a library search', () => {
  test('-word and -"a phrase" leave matching records out', async () => {
    const home = await attach('exclusions', gzipSync(Buffer.from(`${ROWS.join('\n')}\n`)));
    await indexLibraryHost(engine, { librarySlug: 'exclusions', gbrainHome: home });
    const titles = async (q: string) => (await search('exclusions', home, q)).items.map((i) => i.title).sort();
    expect(await titles('refugees')).toHaveLength(5);
    const withoutThree = [1, 2, 4, 5].map((n) => `Relief Depot ${n} — History`);
    expect(await titles('refugees -oakland')).toEqual(withoutThree);
    expect(await titles('refugees -Oakland')).toEqual(withoutThree);
    expect(await titles('refugees -"san francisco"')).toEqual(['Relief Depot 3 — History']);
    expect(await titles('-oakland')).toEqual([]);
    expect(await titles(`refugees ${Array.from({ length: 10 }, (_, i) => `-word${'abcdefghij'[i]}`).join(' ')} -oakland`)).toEqual(withoutThree);
  }, 60_000);

  test('hyphens inside words, dashes between words and FTS syntax are not exclusions', () => {
    for (const q of ['Hetch-Hetchy water', 'refugees - oakland', 'April 18-20 relief', 'temperature -20']) {
      expect(buildBoundedFts5Query(q).sanitizedFtsQuery).not.toContain('NOT');
    }
    expect(buildBoundedFts5Query('refugees -oak"land) OR (x').sanitizedFtsQuery).not.toMatch(/\)\s*OR\s*\(/);
    expect(buildBoundedFts5Query('camps -"tent city"').quotedPhrases).toEqual([]);
  });
});
