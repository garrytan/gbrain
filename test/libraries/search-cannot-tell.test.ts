/**
 * A library search without a match may say "verified, zero matching passages" only when the words really aren't there.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LibraryCallerDescriptor } from '../../src/core/libraries/grants.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { attachLibraryHost, indexLibraryHost, searchLibrariesHost } from '../../src/libraries/runtime.ts';

const OWNER: LibraryCallerDescriptor = { isTrustedLocalCli: true, isUnrestrictedLocalStdio: true, requiredPrincipalSets: [], isOwner: true, restricted: false };
/** Each library's pages, all of them, in one script. */
const LIBRARIES: Record<string, string> = {
  english: 'The earthquake broke the flour mill beside the bridge.',
  french: 'La préfecture de Besançon annonce une grève générale.',
  japanese: '大地震で小麦粉の倉庫と橋が壊れた。',
  chinese: '大地震毁坏了面粉仓库和桥梁。',
  korean: '밀가루는 다리 옆 창고에 있었다.',
  thai: 'แผ่นดินไหวทำลายโรงสีข้าว',
  hindi: 'भूकंप ने पुल के पास की चक्की तोड़ दी।',
  arabic: 'دمر زلزال المطحنة بجانب الجسر.',
};

let engine: PGLiteEngine;
let root: string;
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'gb-lib-tell-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  for (const [slug, text] of Object.entries(LIBRARIES)) {
    const archive = join(root, slug);
    mkdirSync(archive);
    const bytes = Buffer.from(Array.from({ length: 20 }, (_, i) => `${JSON.stringify({
      doc_id: `p${i}`, article_title: `Page ${i}`, section: 'News', revision_id: `r${i}`, revision_timestamp: '1906-04-19T12:00:00Z', text,
    })}\n`).join(''));
    writeFileSync(join(archive, 'pages.jsonl'), bytes);
    writeFileSync(join(archive, 'library.manifest.json'), JSON.stringify({
      schema_version: 1, library_slug: slug, title: slug, adapter_id: 'wiki-revision-v1', adapter_version: '1.0.0',
      provenance_defaults: { text_origin: 'reference', evidence_kind: 'reference', evidence_group: 'news', evidence_group_label: 'News', license_note: 'Synthetic' },
      coverage_declarations: { inventory_complete: true },
      objects: [{ key: 'pages.jsonl', size_bytes: bytes.byteLength, content_sha256: createHash('sha256').update(bytes).digest('hex'), framing: 'raw' }],
    }));
    await attachLibraryHost(engine, { librarySlug: slug, title: slug, adapterId: 'wiki-revision-v1', backend: 'local', bucketUri: archive, configuredBackupBucket: null, gbrainHome: root });
    await indexLibraryHost(engine, { librarySlug: slug, gbrainHome: root });
  }
}, 120_000);
afterAll(async () => {
  await engine.disconnect();
  rmSync(root, { recursive: true, force: true });
});

const ask = async (slug: string, query: string, extra: Record<string, unknown> = {}) => {
  const res = await searchLibrariesHost(engine, { query, caller: OWNER, requestedSlugs: [slug], explicitScope: true, gbrainHome: root, ...extra });
  return { found: res.items.length, coverage: res.coverage.map((c) => `${c.state}, do_not_infer_silence=${c.do_not_infer_silence}`), text: res.coverage.map((c) => c.message).join('\n') };
};
const NOTHING_THERE = ['searched_no_match, do_not_infer_silence=false'];
const CANNOT_TELL = ['unknown_inventory, do_not_infer_silence=true'];

describe('a library search without a match', () => {
  test('still says so when the words are on no page', async () => {
    for (const [slug, query] of [['english', 'zeppelin'], ['english', 'zeppelin -earthquake'], ['french', 'zeppelin'], ['arabic', 'قطار'], ['english', 'поезд']] as const) {
      expect([slug, query, await ask(slug, query)]).toEqual([slug, query, { found: 0, coverage: NOTHING_THERE, text: expect.stringContaining('zero matching passages') }]);
    }
    expect((await ask('english', 'earthquake')).found).toBeGreaterThan(0);
    expect((await ask('french', 'préfecture')).found).toBeGreaterThan(0);
  });

  test('says it cannot tell when the question or the library is in a script the index cannot split', async () => {
    for (const [slug, query] of [
      ['japanese', '地震'], ['japanese', '小麦粉 橋'], ['japanese', '鯨'], ['japanese', 'whale'], ['chinese', '面粉'], ['chinese', '地震'],
      ['korean', '밀가루'], ['thai', 'โรงสี'], ['hindi', 'भूकंप'], ['arabic', 'زِلْزَال'], ['english', '地震'], ['english', '𠮷野家'],
    ] as const) {
      const answer = await ask(slug, query);
      expect([slug, query, answer.found, answer.coverage]).toEqual([slug, query, 0, CANNOT_TELL]);
      expect(answer.text).toContain("can't split into words");
    }
    expect((await ask('japanese', '地震', { isolateSubprocess: true, timeoutMs: 30_000 })).coverage).toEqual(CANNOT_TELL);
  });

  test('says it cannot tell when the index matched pages and the relevance check left them all out', async () => {
    for (const query of ['prefecture', 'Besancon', 'greve']) {
      const answer = await ask('french', query);
      expect([query, answer.found, answer.coverage]).toEqual([query, 0, CANNOT_TELL]);
      expect(answer.text).toContain('accents included');
    }
  });

  test('says it cannot tell when the question has no word to look up', async () => {
    for (const query of ['x', '-earthquake', '?!']) {
      const answer = await ask('english', query);
      expect([query, answer.found, answer.coverage]).toEqual([query, 0, CANNOT_TELL]);
      expect(answer.text).toContain('no word the index can look up');
    }
  });

  test('stays silent when nobody named the library', async () => {
    for (const [slug, query] of [['japanese', '地震'], ['french', 'prefecture']] as const) {
      expect((await ask(slug, query, { explicitScope: false })).coverage).toEqual([]);
    }
  });
});
