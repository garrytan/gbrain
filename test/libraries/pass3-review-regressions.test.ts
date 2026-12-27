/**
 * Pass-3 5-Role Cross-Family Review Regression Suite (GBLIB-289767).
 *
 * Pins every verified defect surfaced in p3-ro using synthetic public-safe fixtures ($0 spend).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';
import { currentCallerAccess, withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { assessRoom, readRoomDeclaration } from '../../src/core/access/room.ts';
import { newspaperOcrAdapter } from '../../src/core/libraries/adapters/newspaper-ocr.ts';
import { wikiRevisionAdapter } from '../../src/core/libraries/adapters/wiki-revision.ts';
import { buildCitationId } from '../../src/core/libraries/citation-id.ts';
import { formatLibraryEvidenceBlock, parseLibraryPinsParam } from '../../src/core/libraries/render.ts';
import { ReadOnlyLibraryStorage } from '../../src/core/libraries/storage-ro.ts';
import { operations } from '../../src/core/operations.ts';
import { assertSafeLocalLibraryPath } from '../../src/libraries/fs-guard.ts';
import { attachLibraryHost, grantLibraryHost } from '../../src/libraries/runtime.ts';

let sharedEngine: PGLiteEngine;
const tempDirs: string[] = [];

beforeAll(async () => {
  sharedEngine = new PGLiteEngine();
  await sharedEngine.connect({});
  await sharedEngine.initSchema();
});

afterAll(async () => {
  await sharedEngine.disconnect().catch(() => {});
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

async function freshBrain() {
  await resetPgliteState(sharedEngine);
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-p3-reg-'));
  tempDirs.push(dir);
  return { engine: sharedEngine, dir };
}

describe('Pass 3 review regressions (p3-ro verified fixes)', () => {
  test('P3-1: assertSafeLocalLibraryPath refuses non-existent .gbrain parent & non-existent child', () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-p3-fsguard-'));
    tempDirs.push(home);
    const dotGbrain = join(home, '.gbrain');
    expect(() =>
      assertSafeLocalLibraryPath(home, [{ path: dotGbrain, label: 'gbrainHome/.gbrain' }]),
    ).toThrow(/library_backup_bucket_forbidden|overlaps protected/);
    expect(() =>
      assertSafeLocalLibraryPath(join(dotGbrain, 'future-sub'), [{ path: dotGbrain, label: 'gbrainHome/.gbrain' }]),
    ).toThrow(/library_backup_bucket_forbidden|overlaps protected/);
  });

  test('P3-5: granted shared room marks library readable: true; denied room suppresses pins & metadata; parseLibraryPinsParam caps/dedupes', async () => {
    const brain = await freshBrain();
    await attachLibraryHost(brain.engine, {
      librarySlug: 'shared-room-lib',
      title: 'Shared Room Lib',
      adapterId: 'newspaper-ocr-v1',
      backend: 's3',
      bucketUri: 's3://synthetic-room/prefix',
      visibilityScope: 'shared',
      configuredBackupBucket: null,
      gbrainHome: brain.dir,
    });
    await brain.engine.executeRaw(
      `INSERT INTO access_members (id) VALUES ($1), ($2), ($3) ON CONFLICT (id) DO NOTHING`,
      ['alice', 'bob', 'carol'],
    );
    await grantLibraryHost(brain.engine, 'shared-room-lib', 'member:alice');
    await grantLibraryHost(brain.engine, 'shared-room-lib', 'member:bob');

    const citId = buildCitationId({
      librarySlug: 'shared-room-lib',
      objectSha256: 'd'.repeat(64),
      adapterId: 'newspaper-ocr-v1',
      docCanonicalKey: 'secret-doc',
      locator: { mode: 'raw_bytes', rawStart: 0, rawEnd: 10, sliceSha256_16: '0123456789abcdef' },
    });
    const pin = {
      library_slug: 'shared-room-lib',
      snapshot_id: 'snap_1',
      object_sha256: 'd'.repeat(64),
      citation_id: citId,
      doc_canonical_key: 'secret-doc',
      grant_epoch: 1,
    };
    const makeRetrieval = () => ({
      library_evidence: {
        items: [
          {
            library_slug: 'shared-room-lib',
            library_title: 'Shared Room Lib',
            snapshot_id: 'snap_1',
            snapshot_status: 'active',
            evidence_group: 'press',
            evidence_group_label: 'Press',
            evidence_kind: 'article',
            text_origin: 'ocr',
            citation_id: citId,
            title: 'Classified Title',
            doc_date: '1906-04-19',
            excerpt: 'Archive text',
            quoted: 'library',
            ocr_status: 'complete',
            ocr_engine: null,
            ocr_confidence: null,
            ocr_limitation_note: null,
            scan_ref: null,
            revision_id: null,
            revision_timestamp: null,
            section_path: null,
            timestamp_start: null,
            timestamp_end: null,
            score: 1,
            pin,
          },
        ],
        groups: [{ evidence_group: 'press', label: 'Press', item_count: 1 }],
        coverage: [],
        degraded: [],
        pins: [pin],
      },
    });

    const ownerAccess = { ...currentCallerAccess(), owner: true, identity: ['member:alice'] };
    const grantedDecl = readRoomDeclaration(undefined, { room: ['alice', 'bob'] }).declaration!;
    const grantedOutcome = await assessRoom(brain.engine, {
      op: 'query',
      declaration: grantedDecl,
      caller: { access: ownerAccess, transport: 'http' },
      sourceId: 'default',
      result: { results: [] },
      retrieval: makeRetrieval(),
    });
    const grantedItem = ((grantedOutcome.retrieval as Record<string, unknown>).library_evidence as { items: Array<{ room_access?: unknown }> }).items[0]!;
    expect(grantedItem.room_access).toEqual({ readable: true });

    const deniedDecl = readRoomDeclaration(undefined, { room: ['alice', 'carol'] }).declaration!;
    const deniedOutcome = await assessRoom(brain.engine, {
      op: 'query',
      declaration: deniedDecl,
      caller: { access: ownerAccess, transport: 'http' },
      sourceId: 'default',
      result: { results: [] },
      retrieval: makeRetrieval(),
    });
    const deniedBundle = (deniedOutcome.retrieval as Record<string, unknown>).library_evidence as never;
    const renderedDenied = formatLibraryEvidenceBlock(deniedBundle)!;
    expect(renderedDenied).not.toContain('library_pins:');
    expect(renderedDenied).not.toContain('secret-doc');
    expect(renderedDenied).not.toContain('Classified Title');
    expect(renderedDenied).toContain('above room access level');

    // parseLibraryPinsParam dedupes and caps at 20
    const dupPins = Array.from({ length: 100 }, () => ({ ...pin }));
    expect(parseLibraryPinsParam(dupPins)).toHaveLength(1);
    const manyPins = Array.from({ length: 100 }, (_, i) => ({ ...pin, citation_id: `${citId}-${i}` }));
    expect(parseLibraryPinsParam(manyPins)).toHaveLength(20);
  });

  test('P3-6: adapter key disambiguation, sentinel maxKeys, and mcp.stdio_member', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-p3-iso-'));
    tempDirs.push(dir);
    const cit = buildCitationId({
      librarySlug: 'sf-news',
      objectSha256: 'e'.repeat(64),
      adapterId: 'newspaper-ocr-v1',
      docCanonicalKey: 'p1',
      locator: { mode: 'raw_bytes', rawStart: 0, rawEnd: 10, sliceSha256_16: '0123456789abcdef' },
    });

    // Multi-article page & duplicate wiki section disambiguate cleanly
    const newsDocs = newspaperOcrAdapter.parseObject({
      librarySlug: 'sf-news',
      objectKey: '1906.jsonl',
      objectSha256: 'a'.repeat(64),
      framing: 'raw',
      bytes: Buffer.from(
        JSON.stringify({ issue_date: '1906-04-19', page: 1, headline: 'Article A', text: 'First article body' }) + '\n'
        + JSON.stringify({ issue_date: '1906-04-19', page: 1, headline: 'Article B', text: 'Second article body' }) + '\n',
      ),
    });
    expect(newsDocs).toHaveLength(2);
    expect(newsDocs[0]!.doc_canonical_key).toBeTruthy();
    expect(newsDocs[0]!.doc_canonical_key).not.toBe(newsDocs[1]!.doc_canonical_key);

    const wikiDocs = wikiRevisionAdapter.parseObject({
      librarySlug: 'wiki',
      objectKey: 'w.jsonl',
      objectSha256: 'b'.repeat(64),
      framing: 'raw',
      bytes: Buffer.from(
        JSON.stringify({ article_title: 'SF', section_path: 'History', revision_id: 'r1', text: 'Part 1' }) + '\n'
        + JSON.stringify({ article_title: 'SF', section_path: 'History', revision_id: 'r1', text: 'Part 2' }) + '\n',
      ),
    });
    expect(wikiDocs).toHaveLength(2);
    expect(wikiDocs[0]!.doc_canonical_key).toBeTruthy();
    expect(wikiDocs[0]!.doc_canonical_key).not.toBe(wikiDocs[1]!.doc_canonical_key);

    // assertNoBackupSentinels passes maxKeys: 1 so >1000-object backup buckets fail as library_backup_bucket_forbidden
    const seenOpts: Array<{ maxPages?: number; maxKeys?: number }> = [];
    const ro = new ReadOnlyLibraryStorage({
      upload: async () => {},
      uploadFile: async () => {},
      download: async () => Buffer.alloc(0),
      delete: async () => {},
      exists: async () => false,
      list: async () => [],
      getUrl: async () => '',
      listWithMeta: async (prefix, opts) => {
        seenOpts.push(opts ?? {});
        return prefix === 'gbrain-backup' ? [{ key: 'gbrain-backup/item-1' }] : [];
      },
    });
    await expect(ro.assertNoBackupSentinels()).rejects.toThrow(/backup|secret-store/i);
    expect(seenOpts.every((o) => o.maxKeys === 1 && o.maxPages === 1)).toBe(true);

    // mcp.stdio_member binding is enforced even when access.restrictions_present & owner_member are unset
    const brain = await freshBrain();
    await attachLibraryHost(brain.engine, {
      librarySlug: 'stdio-bound-lib',
      title: 'Stdio Bound Lib',
      adapterId: 'newspaper-ocr-v1',
      backend: 's3',
      bucketUri: 's3://synthetic-stdio/prefix',
      visibilityScope: 'private',
      configuredBackupBucket: null,
      gbrainHome: brain.dir,
    });
    await brain.engine.executeRaw(`INSERT INTO access_members (id) VALUES ($1) ON CONFLICT (id) DO NOTHING`, ['ungranted-member']);
    await brain.engine.setConfig('mcp.stdio_member', 'ungranted-member');
    const listOp = operations.find((o) => o.name === 'library_list')!;
    const stdioRes = await withCallerAccess({ restricted: false, identity: [], owner: false }, () =>
      listOp.handler({ engine: brain.engine, remote: true, transport: 'stdio' } as never, {}),
    ) as { libraries: unknown[] };
    expect(stdioRes.libraries).toHaveLength(0);
  });
});
