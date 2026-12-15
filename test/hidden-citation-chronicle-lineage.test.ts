/**
 * The timeline reads' source-mention filter under a global owner-only mark: a derived page the SQL reads as owner-only
 * hides every entry that cites it, and the Rust store, which does not read lineage closed, refuses by name.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: with `hideSourceMentions`, getTimeline, getTimelineForDate, getSince, getOnThisDay and getLastSeen keep
 *    an entry only when its cited page passes the page policy (engine-sql/timeline.ts sourceMentionVisibleSql). While a
 *    global ('*', 'unguarded') mark stands, the SQL page policy reads every derived page as owner-only, so the entry
 *    hides. The store cannot judge that form, so every one of these members refuses with `owner_only_closed`
 *    (private-provenance.ts refuseUnmodelledLineage), as the page and timeline members already do.
 *  - Regression: the five store members built the source-mention policy without the owner-only gate, so a closed
 *    brain's Rust arm returned the entry the SQL arms hide.
 *  - Why existing coverage misses it: part5-lineage-closed-direct.test.ts and rust-engine-private-reads.test.ts pass
 *    `excludePrivate`, never `hideSourceMentions` alone; source-mention-existence.test.ts holds no owner-only mark.
 *  - Seam: none. Real engines. The Rust arm is a comparison-only copy seeded from the PGLite primary.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import type { BrainEngine } from '../src/core/engine.ts';
import { withEngineScope } from '../src/core/engine-scope.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { openRustEngine } from '../src/core/rust-engine.ts';
import { namedRefusalOf } from '../src/core/rust-engine/errors.ts';
import { loadRustArmAddon, rustArmRequested } from './engine-parity/rust-arm.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { markComparisonOnlyEngine, seedInto } from './helpers/shadow-seed-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';

const SOURCE = 'notes/chronicle-lineage-source';
const ENTITY = 'people/chronicle-lineage-example';
const DAY = '2026-06-10';
const SUMMARY = 'chronicle-lineage-entry';
const MENTIONS = { hideSourceMentions: 'read' as const };

/** Each read as the entries it returns that cite SOURCE (getLastSeen as one row when it reports a date). */
const READS: Array<[string, (e: BrainEngine) => Promise<unknown[]>]> = [
  ['getTimeline', async e => (await e.getTimeline(ENTITY, { ...MENTIONS, sourceId: 'default' })).filter(r => r.summary === SUMMARY)],
  ['getTimelineForDate', async e => (await e.getTimelineForDate(DAY, MENTIONS)).filter(r => r.summary === SUMMARY)],
  ['getSince', async e => (await e.getSince('2026-06-01', MENTIONS)).filter(r => r.summary === SUMMARY)],
  ['getOnThisDay', async e => (await e.getOnThisDay({ ...MENTIONS, date: '2027-06-10' })).filter(r => r.summary === SUMMARY)],
  ['getLastSeen', async e => { const r = await e.getLastSeen(ENTITY, { ...MENTIONS, asof: '2026-07-01' }); return r.last_date ? [r] : []; }],
];

for (const backend of testBackends()) describe(`source mentions under a global owner-only mark [${backend}]`, () => {
  let primary: BrainEngine;
  let rust: BrainEngine | undefined;
  let close: () => Promise<void>;
  let dir: string;
  beforeAll(async () => {
    dir = mkdtempSync('/var/tmp/gbrain-chronicle-lineage-');
    if (backend === 'postgres') {
      const opened = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      primary = opened.engine; close = opened.close;
    } else {
      const p = new PGLiteEngine(); await p.connect({}); await p.initSchema();
      primary = p; close = () => p.disconnect();
    }
    await primary.putPage(SOURCE, { type: 'note', title: 'Derived source', compiled_truth: 'derived body', timeline: '' });
    await primary.putPage(ENTITY, { type: 'person', title: 'Example person', compiled_truth: 'person body', timeline: '' });
    await primary.addTimelineEntry(ENTITY, { date: DAY, source: SOURCE, summary: SUMMARY }, { sourceId: 'default' });
    const page = await primary.getPage(SOURCE);
    await primary.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
      VALUES ('pages', $1, 'pages', '99999', 'default')`, [String(page!.id)]);
    // Positive control: before the mark, every read returns the entry.
    await withEngineScope(primary, async () => {
      for (const [member, run] of READS) expect({ member, rows: (await run(primary)).length }).toEqual({ member, rows: 1 });
    });
    await primary.executeRaw(`INSERT INTO owner_only_marks (row_table, row_id) VALUES ('*', 'unguarded')`);
    await primary.executeRaw('SELECT gbrain_owner_only_hold()');
    // The shadow seed reads a PGLite primary; the Postgres arm checks the SQL half only.
    if (rustArmRequested() && backend === 'pglite') {
      const addon = await loadRustArmAddon();
      const { storePath } = await seedInto(primary, addon, dir, backend);
      rust = openRustEngine({ addon, databasePath: storePath });
      await rust.connect({ engine: 'pglite', database_path: storePath } as never);
      markComparisonOnlyEngine(rust);
    }
  }, 180_000);
  afterAll(async () => {
    await rust?.disconnect(); await close?.(); if (dir) rmSync(dir, { recursive: true, force: true });
  });

  for (const [member, run] of READS) test(`${member} hides the entry on SQL`, async () => {
    await withEngineScope(primary, async () => {
      expect({ member, rows: (await run(primary)).length }).toEqual({ member, rows: 0 });
    });
  }, 60_000);

  // Runs only on the Rust arm (GBRAIN_TEST_RUST_ARM=1, PGLite primary); the addon workflow's lane proves it ran, so
  // a lane without the flag fails instead of passing on the SQL half alone.
  describe.skipIf(!(rustArmRequested() && backend === 'pglite'))('the Rust copy refuses each read by name (rust)', () => {
    for (const [member, run] of READS) test(`${member} refuses on Rust`, async () => {
      expect(rust).toBeDefined();
      await withEngineScope(primary, async () => {
        const out = await run(rust!).then(rows => ({ rows: rows.length }), (error: unknown) => ({ refused: namedRefusalOf(error) ?? String(error) }));
        expect({ member, ...out }).toEqual({ member, refused: 'owner_only_closed' } as never);
      });
    }, 60_000);
  });
});
