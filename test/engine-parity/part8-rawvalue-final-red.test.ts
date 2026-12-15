/**
 * Engine parity: JSON objects that hold serde_json's reserved RawValue name as a key, and a number whose digits a
 * float read would round, read back on every arm as PGLite and Postgres store them.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: a page's frontmatter reads back as written (the object kept, every number kept) through version
 *     snapshots, a shadow seed, an inline write, the identity-sibling and duplicate reads, and a seal plus reopen.
 *  2. Regression: a Rust decoder that reads a stored or incoming JSON object through serde_json's generic Value
 *     visitor, which treats an object whose first key is `$serde_json::private::RawValue` as a raw JSON value
 *     (it re-parses the string, refuses an object value, or reports "unsupported nesting of RawValue").
 *  3. Why existing coverage misses it: the round 2 cases pin the page record's own read and save; these paths read
 *     the version record, the seed row, the putPage input and the `->>` text of a number.
 *  4. Seam: none. Real engines and the real shadow seed.
 *
 * Red tests only: the fix waits for a ruling. Each case is meant to be red on the Rust arm and green on PGLite and
 * Postgres; the CHECKPOINT reports the observed result per arm.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { openRustEngine } from '../../src/core/rust-engine.ts';
import { flipInput, manifestRow, pageMeta, segmentText, stagingInput } from '../helpers/page-body-fixtures.ts';
import { seedInto } from '../helpers/shadow-seed-fixture.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms, type ParityBackend, type ParityContext } from './harness.ts';
import { loadRustArmAddon, rustArmRequested } from './rust-arm.ts';

const { parityTest, arms, resetArm } = parityArms(testBackends());

const RESERVED = '$serde_json::private::RawValue';
const NESTED_RESERVED = { [RESERVED]: '0' };
const ONE = segmentText('# Intro\nfirst segment of the page\n');

/** File-backed PGLite is essential: reconnect on the harness's in-memory arm is a no-op. */
async function withReopenStore<T>(backend: ParityBackend, ctx: ParityContext, run: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const opened = ctx.unconnectedEngine();
  const dir = backend === 'pglite' ? mkdtempSync(join('/var/tmp/', 'p8-final-red-')) : null;
  const config = dir ? { ...opened.config, database_path: dir } : opened.config;
  try {
    await opened.engine.connect(config);
    // Postgres shares the already initialized arm schema; its per-case reset removes config rows.
    if (backend !== 'postgres') await opened.engine.initSchema();
    return await run(opened.engine);
  } finally {
    await opened.engine.disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/** Publish ONE as generation 1 of a segmented page whose frontmatter is `frontmatter`; the page id. */
async function publishSegmented(engine: BrainEngine, slug: string, frontmatter: Record<string, unknown>): Promise<number> {
  const meta = { ...pageMeta('Reserved version'), frontmatter };
  const { id: pageId } = await engine.createSegmentedPageShell(slug, meta, { sourceId: 'default' });
  const [occurrenceId] = await engine.allocateBodyOccurrenceIds(1);
  const staging = stagingInput({ slug, pageId, mode: 'create' });
  await engine.transaction(async (tx) => {
    await tx.openBodyStaging(staging);
    await tx.stageSegmentTexts('default', [ONE], { stagingId: staging.id });
    await tx.stageManifestRows([manifestRow({ pageId, occurrenceId: occurrenceId!, genFrom: 1, seq: 0, text: ONE, byteStart: 0, stagingId: staging.id })]);
  });
  await engine.transaction(async (tx) => {
    await tx.flipBodyGeneration(flipInput(pageId, 0, staging.id, [ONE], { meta }));
    await tx.setBodyStagingState(staging.id, 'committed');
  });
  return pageId;
}

describe('engine parity: part 8 RawValue final red cases', () => {
  // Case 1: the version snapshot of a segmented page keeps a nested reserved key (VersionRecord.frontmatter).
  const VERSION_FRONTMATTER = { data: NESTED_RESERVED };
  parityTest('case 1a: a segmented page version keeps a nested reserved key in its frontmatter (createVersion, getVersions)',
    { methods: ['createSegmentedPageShell', 'allocateBodyOccurrenceIds', 'openBodyStaging', 'stageSegmentTexts', 'stageManifestRows',
      'flipBodyGeneration', 'setBodyStagingState', 'createVersion', 'getVersions'] }, async (engine) => {
      const slug = 'notes/final-red-version';
      await publishSegmented(engine, slug, VERSION_FRONTMATTER);
      const created = await engine.createVersion(slug);
      expect(created.frontmatter).toEqual(VERSION_FRONTMATTER);
      const versions = await engine.getVersions(slug, { includeBody: false });
      expect(versions.map((v) => v.frontmatter)).toEqual([VERSION_FRONTMATTER]);
      return { created: created.frontmatter, listed: versions.map((v) => v.frontmatter) };
    });
  parityTest('case 1b: a segmented page version keeps a nested reserved key in its frontmatter (updateSlug, listSegmentedVersionsForPurge)',
    { methods: ['createSegmentedPageShell', 'allocateBodyOccurrenceIds', 'openBodyStaging', 'stageSegmentTexts', 'stageManifestRows',
      'flipBodyGeneration', 'setBodyStagingState', 'updateSlug', 'createVersion', 'listSegmentedVersionsForPurge'] }, async (engine) => {
      const pageId = await publishSegmented(engine, 'notes/final-red-purge', VERSION_FRONTMATTER);
      await engine.updateSlug('notes/final-red-purge', 'notes/final-red-purge-renamed');
      await engine.createVersion('notes/final-red-purge-renamed');
      const rows = await engine.listSegmentedVersionsForPurge('default', 'no-such-claim-text', [pageId], 0);
      // Two snapshots on SQL: updateSlug takes one, createVersion the other.
      expect(rows.map((r) => r.frontmatter)).toEqual([VERSION_FRONTMATTER, VERSION_FRONTMATTER]);
      return rows.map((r) => ({ slug: r.slug, frontmatter: r.frontmatter }));
    });

  // Case 3: an inline write whose frontmatter nests a reserved key holding an object (PageInput.frontmatter).
  const INLINE_FRONTMATTER = { data: { [RESERVED]: { inner: 1 } } };
  parityTest('case 3: an inline putPage keeps a nested reserved key whose value is an object',
    { methods: ['putPage', 'getPage'] }, async (engine) => {
      await engine.putPage('notes/final-red-inline', { type: 'note', title: 'Inline reserved', compiled_truth: 'inline', timeline: '', frontmatter: INLINE_FRONTMATTER });
      const read = (await engine.getPage('notes/final-red-inline'))!.frontmatter;
      expect(read).toEqual(INLINE_FRONTMATTER);
      return read;
    });

  // Case 4: a number whose float spelling and jsonb text could part, read as `->>` text.
  const WIDE = 100000000000000.12;
  parityTest('case 4: a frontmatter number reads as jsonb text through the identity-sibling and duplicate reads',
    { methods: ['putPage', 'readIdentitySiblingCandidates', 'findDuplicatePage'] }, async (engine) => {
      await engine.putPage('people/final-red-number', { type: 'person', title: 'Number Fixture', compiled_truth: 'number', timeline: '', frontmatter: { identity: WIDE, id: WIDE } });
      const rows = await engine.readIdentitySiblingCandidates('default', { types: ['person'], subject: 'number fixture', limit: 5 });
      expect(rows.map((r) => r.identity)).toEqual(['100000000000000.12']);
      const byId = await engine.findDuplicatePage!('default', { hash: 'no-such-hash', frontmatterId: '100000000000000.12' });
      expect(byId?.slug).toBe('people/final-red-number');
      return { identity: rows.map((r) => r.identity), byId: byId?.slug ?? null };
    });

  // Case 5: a nested reserved key beside floats survives a seal and a store reopen.
  const SEAL_FRONTMATTER = { data: NESTED_RESERVED, max: Number.MAX_VALUE, big: 1e21, wide: 5.838770264591312e71 };
  parityTest('case 5: a nested reserved key beside floats survives sealing a segmented shell and a store reopen',
    { methods: ['createSegmentedPageShell', 'sealSegmentedPage', 'getPage', 'connect', 'disconnect', 'reconnect'] },
    async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
      const slug = 'notes/final-red-seal-reopen';
      const { id: pageId } = await engine.createSegmentedPageShell(slug, { ...pageMeta('Reserved seal reopen'), frontmatter: SEAL_FRONTMATTER }, { sourceId: 'default' });
      await engine.sealSegmentedPage(pageId);
      const sealed = JSON.stringify((await engine.getPage(slug))!.frontmatter);
      await engine.reconnect();
      const reopened = (await engine.getPage(slug))!.frontmatter;
      expect(reopened).toEqual(SEAL_FRONTMATTER);
      expect(JSON.stringify(reopened)).toBe(sealed);
      return { sealed, reopened: JSON.stringify(reopened) };
    }));

  // Case 2: the shadow seed reads a frontmatter whose FIRST jsonb key is the reserved name (Exact::from_pg_text,
  // Row::exact_object). jsonb orders keys by length, then bytes, so every other key here is longer than the reserved
  // name. Green arms: each SQL primary reads its own page; red arm: the Rust store seeded from that primary.
  const LONG_KEY = 'a-key-that-is-longer-than-the-reserved-name';
  const SEED_FRONTMATTER = { [RESERVED]: 'hello', [LONG_KEY]: NESTED_RESERVED };
  test('case 2: a Rust store seeded from each SQL primary keeps a frontmatter whose first jsonb key is the reserved name', async () => {
    const seededFrom: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    for (const arm of arms().filter((a) => a.backend !== 'rust')) {
      await resetArm(arm);
      await arm.engine.putPage('notes/final-red-seed', { type: 'note', title: 'Seeded reserved', compiled_truth: 'seed', timeline: '', frontmatter: SEED_FRONTMATTER });
      const primary = (await arm.engine.getPage('notes/final-red-seed'))!.frontmatter;
      expect({ arm: arm.backend, primary }).toEqual({ arm: arm.backend, primary: SEED_FRONTMATTER });
      if (!rustArmRequested()) continue;
      const addon = await loadRustArmAddon();
      const dir = mkdtempSync(join('/var/tmp/', 'p8-final-red-seed-'));
      try {
        expected[arm.backend] = primary;
        const seed = await seedInto(arm.engine, addon, dir, arm.backend as 'pglite' | 'postgres').then((r) => r, (e: Error) => e);
        if (seed instanceof Error) { seededFrom[arm.backend] = `seed refused: ${seed.message}`; continue; }
        const rust = openRustEngine({ addon, databasePath: seed.storePath });
        await rust.connect({ engine: 'pglite', database_path: seed.storePath } as never);
        try {
          seededFrom[arm.backend] = await rust.getPage('notes/final-red-seed').then((p) => p?.frontmatter, (e: Error) => `read refused: ${e.message}`);
        } finally {
          await rust.disconnect();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    // Every primary is seeded before the check, so a red run names each one.
    expect(seededFrom).toEqual(expected);
  });
});
