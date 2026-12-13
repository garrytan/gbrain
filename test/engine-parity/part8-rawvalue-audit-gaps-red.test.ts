/**
 * Engine parity: the four JSON fields the Part 8 reserved-key audit named but did not test. Each holds an object that
 * carries serde_json's reserved RawValue name as a key, written through a real engine member and read back through the
 * served caller Part 8 claims for it.
 *
 *   field                       writer (engine member)                  served caller(s)
 *   PageRecord.write_origin     putPage inside withWriteTrust           readSourcesNotReadable
 *   SourceRecord.config         updateSourceConfig                       listLocalPathSources, listSourceRecords,
 *                                                                        readPlainSyncSource, readGitGapSourceRow(s)
 *   PageOrigin.frontmatter      putPage (frontmatter + source_path)      listSourcePathPages
 *   RefreshRecord.outcome/extra NONE on the Rust arm (see below)
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: PGLite and Postgres store the object as written (jsonb), so the write succeeds and every served caller
 *     answers. The Rust engine must do the same.
 *  2. Regression: a Rust decoder that reads the stored record through serde_json's generic Value visitor, which treats a
 *     map whose first key is `$serde_json::private::RawValue` as a raw JSON transport (re-parses the string, or reports
 *     "unsupported nesting of RawValue"); a writer that parses the incoming object the same way and refuses it.
 *  3. Why existing coverage misses it: the Part 8 cases pin the page, effect, request and job records; these four
 *     fields are read by decoders that are not the plain one (audit: handoff-p8-evidence-16/logs/rawvalue/paths2/AUDIT.md).
 *  4. Seam: none for the shapes below. Sources have no create member, so `createSource` (the harness fixture every
 *     source case uses) makes the row; the config itself is written by `updateSourceConfig`.
 *
 * Shapes, per field. jsonb orders keys by length then bytes, so the reserved name (30 bytes) is first in the stored
 * jsonb on PGLite and Postgres in every shape that has no shorter key. The Rust store keeps the order it was given
 * unless a serializer orders it.
 *   first    the reserved key alone, a string that is not JSON ("hello")
 *   zero     the reserved key alone, the string "0" (a generic read turns it into the number 0 without an error)
 *   nested   the reserved key inside another object
 *   beside   the reserved key written AFTER a longer key, so it is first only after jsonb key ordering
 *
 * RefreshRecord.outcome / extra (persistence/worktree_admission.rs:43-59) has NO test here. No BrainEngine member on the
 * Rust arm creates a persistence_worktree_refreshes record: the TypeScript refresh writers (persistence/worktree-refresh.ts)
 * run SQL through executeRaw, and nothing in src/ calls the native `refreshWrite` / `topologyWrite`. The Rust writers that
 * exist are Store::refresh_write (refresh_store.rs:535 `refresh_write_in`, reached by the napi `Brain.refreshWrite` in
 * gbrain-napi/src/families/refresh_store.rs) and `complete_synced_refresh_in` (worktree_admission.rs:158, reached by the
 * `completeSyncedRefresh` member, which only updates a record that already exists). A test would have to call the napi
 * method directly, which is a seam this file does not invent.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withWriteTrust } from '../../src/core/persistence/context.ts';
import { openRustEngine } from '../../src/core/rust-engine.ts';
import { seedInto } from '../helpers/shadow-seed-fixture.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createSource, parityArms } from './harness.ts';
import { loadRustArmAddon, rustArmRequested } from './rust-arm.ts';

const { parityTest, arms, resetArm } = parityArms(testBackends());

const RESERVED = '$serde_json::private::RawValue';
const LONG_KEY = 'a-key-that-is-longer-than-the-reserved-name';
const SHAPES: Record<string, Record<string, unknown>> = {
  first: { [RESERVED]: 'hello' },
  zero: { [RESERVED]: '0' },
  nested: { data: { [RESERVED]: 'hello' } },
  beside: { [LONG_KEY]: 1, [RESERVED]: 'hello' },
};

type Settled<T> = { ok: T } | { error: string };
/** One step's outcome, kept as data so every served caller reports its own answer or refusal. */
async function settle<T>(call: () => Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: await call() };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

/** Print the outcome of every step: the Rust refusal text is the evidence the failing assertion's diff also shows. */
function report(kind: string, shape: string, backend: string, out: unknown): void {
  console.log(`AUDIT ${kind} ${shape} ${backend} ${JSON.stringify(out)}`);
}

const configOf = (rows: Awaited<ReturnType<BrainEngine['listSourceRecords']>>, id: string) => {
  const row = rows.find((r) => r.id === id);
  return row === undefined ? undefined : typeof row.config === 'string' ? JSON.parse(row.config) : row.config;
};

describe('engine parity: part 8 reserved-key audit gaps', () => {
  for (const [name, shape] of Object.entries(SHAPES)) {
    // SourceRecord.config (sources.rs:37), written by updateSourceConfig, read by five served callers.
    parityTest(`audit gap: a source config holding the reserved key (${name}) is read by the served source callers`,
      { methods: ['updateSourceConfig', 'listLocalPathSources', 'listSourceRecords', 'readPlainSyncSource', 'readGitGapSourceRow', 'readGitGapSourceRows'] },
      async (engine, backend) => {
        const id = 'audit-cfg';
        await createSource(engine, backend, id, {}, '/var/brain/audit-cfg');
        const out = {
          update: await settle(() => engine.updateSourceConfig(id, shape)),
          listLocalPathSources: await settle(async () => (await engine.listLocalPathSources()).filter((r) => r.id === id).map((r) => r.local_path)),
          listSourceRecords: await settle(async () => configOf(await engine.listSourceRecords(), id)),
          readPlainSyncSource: await settle(async () => (await engine.readPlainSyncSource(id))?.config),
          readGitGapSourceRow: await settle(async () => (await engine.readGitGapSourceRow(id))?.local_path),
          readGitGapSourceRows: await settle(async () => JSON.parse(JSON.stringify(await engine.readGitGapSourceRows(id, ['frontmatter'], 'sync-hold')))),
        };
        report('config', name, backend, out);
        expect(out).toEqual({
          update: { ok: true },
          listLocalPathSources: { ok: ['/var/brain/audit-cfg'] },
          listSourceRecords: { ok: shape },
          readPlainSyncSource: { ok: shape },
          readGitGapSourceRow: { ok: '/var/brain/audit-cfg' },
          readGitGapSourceRows: { ok: { unfenced: 0, fencePageMissing: 0, links: [], holds: [], parked: [] } },
        });
        return out;
      });

    // PageRecord.write_origin (pages.rs:192), written by a putPage inside a declared write trust, read by readSourcesNotReadable.
    parityTest(`audit gap: a page write origin holding the reserved key (${name}) is read by readSourcesNotReadable`,
      { methods: ['putPage', 'transaction', 'readSourcesNotReadable'] },
      async (engine, backend) => {
        const slug = 'notes/audit-origin';
        const out = {
          write: await settle(async () => {
            await engine.transaction(async (tx) => withWriteTrust(tx, { tier: 'agent_written', origin: shape as never },
              async () => { await tx.putPage(slug, { type: 'note', title: 'Audit origin', compiled_truth: 'origin', timeline: '', frontmatter: {} }); }));
            return true;
          }),
          // The one page is in `default`; nothing is readable in `nowhere`, so the answer is true only when the scan reads the page.
          readSourcesNotReadable: await settle(() => engine.readSourcesNotReadable(['nowhere'], { facts: false, excludePrivate: false })),
        };
        report('write_origin', name, backend, out);
        if (backend !== 'rust') {
          const [row] = await engine.executeRaw<{ write_origin: unknown }>('SELECT write_origin FROM pages WHERE slug = $1', [slug]);
          const stored = typeof row?.write_origin === 'string' ? JSON.parse(row.write_origin) : row?.write_origin;
          expect(stored).toEqual(shape);
        }
        expect(out).toEqual({ write: { ok: true }, readSourcesNotReadable: { ok: true } });
        return out;
      });

    // PageOrigin.frontmatter (cli_reads/sources.rs ~192), written by putPage, read by listSourcePathPages.
    parityTest(`audit gap: a page frontmatter holding the reserved key (${name}) is read by listSourcePathPages`,
      { methods: ['putPage', 'getPage', 'listSourcePathPages'] },
      async (engine, backend) => {
        await createSource(engine, backend, 'audit-fm', {}, '/var/brain/audit-fm');
        const out = {
          write: await settle(async () => { await engine.putPage('notes/audit-fm', { type: 'note', title: 'Audit fm', compiled_truth: 'fm', timeline: '', frontmatter: shape, source_path: 'notes/audit-fm.md' } as never, { sourceId: 'audit-fm' }); return true; }),
          listSourcePathPages: await settle(async () => (await engine.listSourcePathPages('audit-fm')).map((r) => ({ ...r }))),
          getPage: await settle(async () => (await engine.getPage('notes/audit-fm', { sourceId: 'audit-fm' }))?.frontmatter),
        };
        report('frontmatter', name, backend, out);
        expect(out).toEqual({
          write: { ok: true },
          listSourcePathPages: { ok: [{ slug: 'notes/audit-fm', source_path: 'notes/audit-fm.md' }] },
          getPage: { ok: shape },
        });
        return out;
      });
  }

  // The only route that lands a stored record with the reserved key FIRST on the Rust arm when the writer received it
  // beside a longer key is the shadow seed: the SQL primary keeps jsonb order (reserved key first), the seed copies it.
  // One case per field so a refusal on one cannot hide another. Green arms: each SQL primary reads its own row as
  // written; red arm: the Rust store seeded from that primary, read through the same served caller.
  const SEEDED = {
    config: async (engine: BrainEngine, backend: string) => {
      await createSource(engine, backend as never, 'audit-seed', {}, '/var/brain/audit-seed');
      await engine.updateSourceConfig('audit-seed', SHAPES.beside!);
    },
    write_origin: async (engine: BrainEngine, backend: string) => {
      await createSource(engine, backend as never, 'audit-seed', {}, '/var/brain/audit-seed');
      await engine.transaction(async (tx) => withWriteTrust(tx, { tier: 'agent_written', origin: SHAPES.beside as never },
        async () => { await tx.putPage('notes/audit-seed', { type: 'note', title: 'Seed', compiled_truth: 'seed', timeline: '', frontmatter: {}, source_path: 'notes/audit-seed.md' } as never, { sourceId: 'audit-seed' }); }));
    },
    frontmatter: async (engine: BrainEngine, backend: string) => {
      await createSource(engine, backend as never, 'audit-seed', {}, '/var/brain/audit-seed');
      await engine.putPage('notes/audit-seed', { type: 'note', title: 'Seed', compiled_truth: 'seed', timeline: '', frontmatter: SHAPES.beside!, source_path: 'notes/audit-seed.md' } as never, { sourceId: 'audit-seed' });
    },
  } as const;
  const SEEDED_READS = {
    config: async (e: BrainEngine) => configOf(await e.listSourceRecords(), 'audit-seed'),
    write_origin: async (e: BrainEngine) => e.readSourcesNotReadable(['nowhere'], { facts: false, excludePrivate: false }),
    frontmatter: async (e: BrainEngine) => (await e.listSourcePathPages('audit-seed')).map((r) => ({ ...r })),
  } as const;
  for (const field of ['config', 'write_origin', 'frontmatter'] as const) {
    test(`audit gap: a Rust store seeded from each SQL primary reads a ${field} whose reserved key is first only after jsonb ordering`, async () => {
      const seededFrom: Record<string, unknown> = {};
      const expected: Record<string, unknown> = {};
      for (const arm of arms().filter((a) => a.backend !== 'rust')) {
        await resetArm(arm);
        await SEEDED[field](arm.engine, arm.backend);
        const primary = await settle(() => SEEDED_READS[field](arm.engine));
        expect(primary, `${arm.backend} primary`).not.toHaveProperty('error');
        if (!rustArmRequested()) continue;
        expected[arm.backend] = primary;
        const addon = await loadRustArmAddon();
        const dir = mkdtempSync(join('/var/tmp/', 'p8-audit-seed-'));
        try {
          const seed = await seedInto(arm.engine, addon, dir, arm.backend as 'pglite' | 'postgres').then((r) => r, (e: Error) => e);
          if (seed instanceof Error) { seededFrom[arm.backend] = { error: `seed refused: ${seed.message}` }; continue; }
          const rust = openRustEngine({ addon, databasePath: seed.storePath });
          await rust.connect({ engine: 'pglite', database_path: seed.storePath } as never);
          try {
            seededFrom[arm.backend] = await settle(() => SEEDED_READS[field](rust as unknown as BrainEngine));
          } finally {
            await rust.disconnect();
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
      console.log(`AUDIT seeded ${field} ${JSON.stringify(seededFrom)}`);
      // Every primary is seeded before the check, so a red run names each one.
      expect(seededFrom).toEqual(expected);
    });
  }
});
