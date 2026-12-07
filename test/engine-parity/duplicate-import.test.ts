/**
 * BrainEngine parity — the duplicate-import reads behind `gbrain sources add`, `--force` and the first-sync advisory.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: for a directory a brain already imported, `findPriorDirectoryImport` names the same prior source, count and
 *    sample slugs, and `duplicateImportRefusal` the same refusal text, on every engine arm (PGLite always; Postgres with
 *    DATABASE_URL; Rust with GBRAIN_TEST_RUST_ARM=1). A folder never imported matches nothing. The post-sync overlap advisory
 *    (`findDuplicateSourceOverlap`) and the first-sync notice (`maybeDuplicateImportNotice`) print the same warning lines,
 *    including the legacy-default `content_hash` fallback (an unsynced `default` source holding pages with no origin).
 *  - Regression: a Rust brain refused these reads with `engine_capability_missing` (raw_sql), because they ran through
 *    `executeRaw`; `gbrain sync --source <id>` on a Rust brain then failed on that source's first sync. An engine that
 *    answers one of the reads differently (an archived source counted, a deleted page counted, a sibling directory
 *    `/x/notes-2` matched by prefix, a backslash directory split wrongly, the sample not capped at five with the full total)
 *    changes whether `sources add` is refused and what the warning says.
 *  - Why existing coverage misses it: these statements ran through `executeRaw`, which the parity cases cannot call (D18),
 *    and test/duplicate-import-and-search-source-gst4957.test.ts runs only on PGLite.
 *  - Seam: none in the cases. Pages are written with `putPage` and given their origin by the harness fixture `setPageOrigin` (the typed `refreshPageOrigin`; the Rust
 *    engine does not serve that member yet, so its arm writes the same record through the store); the sources
 *    come from harness.ts behind the backend switch. No serial id is compared; the paths are fixed strings, never on disk.
 */
import { describe, expect, spyOn } from 'bun:test';
import { archiveSource, createSource, parityArms, setPageOrigin } from './harness.ts';
import { isCapabilityRefusal } from './arm-capabilities.ts';
import { testBackends } from '../helpers/test-backends.ts';
import {
  duplicateImportErrorText, duplicateImportRefusal, findDuplicateSourceOverlap, findPriorDirectoryImport, formatDuplicateImportWarning,
} from '../../src/core/duplicate-import-check.ts';
import { maybeDuplicateImportNotice } from '../../src/commands/sync/report.ts';
import type { BrainEngine } from '../../src/core/engine.ts';

const { parityTest } = parityArms(testBackends());

const DIR = '/parity-dup/notes';
const NOTE = { type: 'note' as const, title: 'Dup note', compiled_truth: 'alpha beta gamma', timeline: '' };
const other = (n: number) => ({ ...NOTE, title: `Other ${n}`, compiled_truth: `different body ${n}` });

/**
 * The duplicate-import reads must be served by every arm, never refused for raw SQL. The harness accepts a case that ends on
 * the typed refusal of a capability it reached (and a read that calls `executeRaw` reaches `raw_sql`), so a Rust brain that
 * refuses these reads would pass as "refused". Turn that refusal into a plain failure: the case then goes red on Rust.
 */
async function served<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (isCapabilityRefusal(error, 'raw_sql')) {
      throw new Error(`the duplicate-import reads must not need raw SQL: ${error instanceof Error ? error.message : String(error)}`);
    }
    throw error;
  }
}

/** One imported page: written into `sourceId`, then given the file origin an importer records. */
async function importPage(engine: BrainEngine, backend: Parameters<typeof createSource>[1], sourceId: string, slug: string, uri: string | null, body = NOTE): Promise<void> {
  await engine.putPage(slug, body, { sourceId });
  if (uri !== null) await setPageOrigin(engine, backend, slug, { sourceId, sourcePath: `${slug}.md`, sourceUri: uri });
}

/** The brain `gbrain import <DIR>` leaves behind in source `old`, plus the pages that must not count. */
async function seedImportedDirectory(engine: BrainEngine, backend: Parameters<typeof createSource>[1]): Promise<void> {
  await createSource(engine, backend, 'old', {}, DIR);
  for (let i = 1; i <= 6; i++) await importPage(engine, backend, 'old', `notes/n${i}`, `file://${DIR}/n${i}.md`);
  await importPage(engine, backend, 'old', 'notes/sub-page', `file://${DIR}/sub/page.md`);
  // A Windows-style separator splits like `/`; an origin ending in a separator has no file part to strip.
  await importPage(engine, backend, 'old', 'notes/winpath', `file://${DIR}\\winpage.md`);
  await importPage(engine, backend, 'old', 'notes/trailing', `file://${DIR}/trail/`);
  await importPage(engine, backend, 'old', 'notes/gone', `file://${DIR}/gone.md`);
  await engine.softDeletePage('notes/gone', { sourceId: 'old' });
  await importPage(engine, backend, 'old', 'notes/web', 'https://example.com/web.md');
  await importPage(engine, backend, 'old', 'notes/elsewhere', 'file:///parity-dup/elsewhere/e.md');
  await importPage(engine, backend, 'old', 'notes/sibling', 'file:///parity-dup/notes-2/s.md');
  await createSource(engine, backend, 'retired', {}, DIR);
  await importPage(engine, backend, 'retired', 'notes/retired', `file://${DIR}/r.md`);
  await archiveSource(engine, backend, 'retired');
  await createSource(engine, backend, 'fresh', {}, DIR);
}

describe('engine parity: duplicate-import reads', () => {
  parityTest(
    'a directory already imported into another source is found and refused with the same receipt and text',
    { methods: ['putPage', 'softDeletePage', 'listImportOriginDirs', 'sampleImportedDirSlugs'] },
    async (engine, backend) => {
      await seedImportedDirectory(engine, backend);
      const matches = await served(() => findPriorDirectoryImport(engine, DIR, 'fresh'));
      expect(matches).toEqual([{
        source_id: 'old',
        source_ref: DIR,
        live_page_count: 9,
        sample_slugs: ['notes/n1', 'notes/n2', 'notes/n3', 'notes/n4', 'notes/n5'],
        shares_write_root: true,
      }]);
      const refusal = duplicateImportRefusal('fresh', DIR, matches);
      const text = duplicateImportErrorText('fresh', DIR, matches);
      expect(refusal.code).toBe('overlapping_path');
      expect(refusal.message).toBe(text);
      expect(refusal.suggestion).toContain(`Source 'old' already tracks '${DIR}' via sync.repo_path (9 live page(s): notes/n1, notes/n2, notes/n3, notes/n4, notes/n5, ...)`);
      // A page-bearing subdirectory alone also names the source; the source's own pages never match itself.
      const own = await served(() => findPriorDirectoryImport(engine, DIR, 'old'));
      expect(own).toEqual([]);
      const sub = await served(() => findPriorDirectoryImport(engine, `${DIR}/sub`, 'fresh'));
      expect(sub.map((m) => [m.source_id, m.live_page_count, m.sample_slugs])).toEqual([['old', 1, ['notes/sub-page']]]);
      return { matches, text, refusal: { code: refusal.code, message: refusal.message, suggestion: refusal.suggestion }, own, sub };
    },
  );

  parityTest(
    'a folder that was never imported matches nothing, even beside imported ones',
    { methods: ['putPage', 'listImportOriginDirs'] },
    async (engine, backend) => {
      const emptyBrain = await served(() => findPriorDirectoryImport(engine, '/parity-dup/never', 'fresh'));
      expect(emptyBrain).toEqual([]);
      await seedImportedDirectory(engine, backend);
      const fresh = await served(() => findPriorDirectoryImport(engine, '/parity-dup/never', 'fresh'));
      const prefixOnly = await served(() => findPriorDirectoryImport(engine, '/parity-dup/note', 'fresh'));
      const parent = await served(() => findPriorDirectoryImport(engine, '/parity-dup/notes/sub/deeper', 'fresh'));
      expect(fresh).toEqual([]);
      expect(prefixOnly).toEqual([]);
      expect(parent).toEqual([]);
      return { emptyBrain, fresh, prefixOnly, parent };
    },
  );

  parityTest(
    'findDuplicateSourceOverlap reports the origin match and the legacy default content-hash twins until default syncs',
    { methods: ['putPage', 'getSource', 'markSourceSynced', 'listImportOriginDirs', 'sampleImportedDirSlugs', 'sampleDefaultHashTwinSlugs'] },
    async (engine, backend) => {
      await seedImportedDirectory(engine, backend);
      // Legacy default pages: no origin, one body each; `fresh` holds the same bodies (seven twins) plus one that differs.
      for (let i = 1; i <= 7; i++) {
        const body = other(i);
        await importPage(engine, backend, 'default', `legacy/p${i}`, null, body);
        await importPage(engine, backend, 'fresh', `legacy/p${i}`, null, body);
      }
      await importPage(engine, backend, 'default', 'legacy/odd', null, other(100));
      await importPage(engine, backend, 'fresh', 'legacy/odd', null, other(101));
      await importPage(engine, backend, 'default', 'legacy/withorigin', 'file:///parity-dup/default/w.md', other(8));
      await importPage(engine, backend, 'fresh', 'legacy/withorigin', null, other(8));

      const before = await served(() => findDuplicateSourceOverlap(engine, 'fresh'));
      const text = formatDuplicateImportWarning('fresh', before, '[gbrain sync]');
      expect(before.map((m) => [m.source_id, m.live_page_count, m.sample_slugs.length])).toEqual([['default', 7, 5], ['old', 9, 5]]);
      expect(before[0]!.sample_slugs).toEqual(['legacy/p1', 'legacy/p2', 'legacy/p3', 'legacy/p4', 'legacy/p5']);

      expect(await served(() => findDuplicateSourceOverlap(engine, 'default'))).toEqual([]);
      expect(await served(() => findDuplicateSourceOverlap(engine, 'no-such-source'))).toEqual([]);

      // Once `default` has synced it is a real source, not a legacy import: the fallback goes quiet.
      expect(await engine.markSourceSynced('default')).toBe(true);
      const after = await served(() => findDuplicateSourceOverlap(engine, 'fresh'));
      expect(after.map((m) => m.source_id)).toEqual(['old']);
      return { before, text, after };
    },
  );

  parityTest(
    'the first-sync advisory prints the same stderr lines, once, for an origin match and for legacy default twins',
    { methods: ['putPage', 'getSource', 'listImportOriginDirs', 'sampleImportedDirSlugs', 'sampleDefaultHashTwinSlugs'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'old', {}, DIR);
      await importPage(engine, backend, 'old', 'notes/a', `file://${DIR}/a.md`);
      await importPage(engine, backend, 'old', 'notes/b', `file://${DIR}/b.md`);
      await createSource(engine, backend, 'fresh', {}, DIR);
      await createSource(engine, backend, 'legacy-only', {}, '/parity-dup/legacy-only');
      await importPage(engine, backend, 'default', 'legacy/x', null, other(1));
      await importPage(engine, backend, 'default', 'legacy/y', null, other(2));
      await importPage(engine, backend, 'legacy-only', 'legacy/x', null, other(1));
      await importPage(engine, backend, 'legacy-only', 'legacy/y', null, other(2));
      await createSource(engine, backend, 'quiet', {}, '/parity-dup/quiet');
      await importPage(engine, backend, 'quiet', 'quiet/q', null, other(3));

      const lines = async (sourceId: string, status: string, firstSync = false): Promise<string[]> => {
        const spy = spyOn(console, 'error').mockImplementation(() => {});
        try {
          await served(() => maybeDuplicateImportNotice(engine, sourceId, status, firstSync));
          return spy.mock.calls.map((call) => call.map(String).join(' '));
        } finally {
          spy.mockRestore();
        }
      };
      const originFirst = await lines('fresh', 'first_sync');
      const originSyncedFirst = await lines('fresh', 'synced', true);
      const originRepeat = await lines('fresh', 'synced', false);
      const originUpToDate = await lines('fresh', 'up_to_date');
      const legacyFirst = await lines('legacy-only', 'first_sync');
      const quietFirst = await lines('quiet', 'first_sync');
      const defaultFirst = await lines('default', 'first_sync');

      expect(originFirst).toHaveLength(1);
      expect(originFirst[0]).toContain("[gbrain sync] Warning: 2 page(s) from this directory already exist in source 'old' (notes/a, notes/b)");
      expect(originSyncedFirst).toEqual(originFirst);
      expect(originRepeat).toEqual([]);
      expect(originUpToDate).toEqual([]);
      expect(legacyFirst).toHaveLength(1);
      expect(legacyFirst[0]).toContain("[gbrain sync] Warning: 2 page(s) from this directory already exist in source 'default' (legacy/x, legacy/y)");
      expect(quietFirst).toEqual([]);
      expect(defaultFirst).toEqual([]);
      return { originFirst, originSyncedFirst, originRepeat, originUpToDate, legacyFirst, quietFirst, defaultFirst };
    },
  );
});
