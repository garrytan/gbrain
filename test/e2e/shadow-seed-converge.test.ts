/**
 * The shadow seed of a Postgres brain that is written to while it is copied, then `start --yes` and `reconcile` through the
 * real CLI and a real follow child, into the real Rust store (plan: "Postgres evidence lane", "Source deletion recovery").
 *
 * Protects: a page created after the pages piece, its tag, link and chunk, a row changed behind the cursor and a row deleted
 * after its piece are left to catch-up by `seed`, and `start --yes` plus `reconcile --json` bring the store to the brain's rows:
 * the same pages, links, tags, timeline entries and bodies read through the Rust engine as through Postgres; the pass record
 * carries no error. A source deleted after the seed makes `reconcile` refuse with a sanitized error (the store cannot drop a
 * source), `stop` then `seed --reseed --yes` and a new `start` end with the source gone from the store and a clean pass; the
 * seed record of a seed that raced a source delete names it as a `not_caught_up` row for `sources` with the reseed way out.
 * Regression it catches: a deferred or stale row that reconcile never repairs on Postgres, a pass that reports success with an
 * error or an invalid watermark, a source delete that is neither named nor recoverable.
 * A page that was readable when the store was seeded and was made private after the copy, read as a caller who may not see it, is
 * judged `privacy_diverged` (the real Rust store still lists it) and pauses mirroring: the worst case before the admission gate is a pause.
 * Not covered here: the PGLite twin of the seed races (test/shadow-seed-live.test.ts) and the privacy judge (test/shadow-privacy.test.ts,
 * test/e2e/shadow-checks.test.ts).
 *
 * Needs DATABASE_URL and the addon; in the evidence lane (GBRAIN_TEST_SEED_EVIDENCE=1, GBRAIN_TEST_RUST_ADDON_REQUIRED=1) a
 * missing prerequisite FAILS the case.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runEngineShadow, type EngineShadowDeps } from '../../src/commands/engine-shadow.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { loadRustAddon, type RustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { readSeedRecord } from '../../src/shadow/seed.ts';
import type { runPieceSeed } from '../../src/shadow/seed-pieces.ts';
import { readShadowState } from '../../src/shadow/state.ts';
import { hasDatabase } from './helpers.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { evidenceSuite, evTest } from '../helpers/seed-evidence.ts';
import { fillNotes, withRustEngine } from '../helpers/shadow-seed-live-kit.ts';
import { inSeedHome, runSeedCommand, type SeedBudgetCase } from '../helpers/shadow-seed-budget.ts';
import { ALICE } from '../helpers/shadow-checks-scenarios.ts';
import { startRig, untilNotMoved, type Rig } from '../helpers/shadow-stable-harness.ts';
import { withEnv } from '../helpers/with-env.ts';
import { notePrerequisiteSkip } from '../helpers/prerequisite-skip.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON) notePrerequisiteSkip('GBRAIN_TEST_REQUIRE_RUST_ADDON', import.meta.path);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1' || process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1')) {
  throw new Error(`the Rust addon is required here (GBRAIN_TEST_RUST_ADDON_REQUIRED or GBRAIN_TEST_REQUIRE_RUST_ADDON is 1) but ${BUILT} does not exist; run bun run rust:build`);
}
/** A piece seed's record: the `SeedRecord` the reader returns plus the convergence and deferred rows the piece runner writes. */
type PieceRecord = Awaited<ReturnType<typeof runPieceSeed>>['record'];
const seedRecord = (dir: string): PieceRecord => readSeedRecord(dir) as unknown as PieceRecord;
const CLI = join(import.meta.dir, '..', '..', 'src', 'cli.ts');

let template: Awaited<ReturnType<typeof persistencePostgresTemplate>>;
let addon: RustAddon;
let engine: PostgresEngine;
let close: () => Promise<void>;
const homes: string[] = [];

let nowMs = Date.parse('2026-11-28T19:20:00.000Z');
const now = (): Date => new Date((nowMs += 1_000));

function brainCase(): SeedBudgetCase {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-seed-converge-'));
  homes.push(home);
  return { primary: engine as BrainEngine, addon, home, config: { engine: 'postgres' as const, database_url: 'postgresql://example.invalid/brain' } };
}

/** The reconcile child is the real `gbrain engine shadow __child` process on the case's shadow directory. */
const supervisor = (dir: string): Partial<EngineShadowDeps> => ({ now, reconcileSupervisor: { argv: [process.execPath, CLI, 'engine', 'shadow', '__child', dir] } });

async function start(c: SeedBudgetCase, dir: string): Promise<void> {
  const plan = await runSeedCommand(c, ['start', '--plan'], { now });
  expect(plan.code).toBe(0);
  const hash = /plan_hash: ([0-9a-f]{16})/.exec(plan.out)?.[1];
  expect(hash).toBeDefined();
  const on = await runSeedCommand(c, ['start', '--yes', '--expect', hash!], { now });
  expect([on.code, on.err]).toEqual([0, '']);
  expect(readShadowState(dir)?.enabled).toBe(true);
}

interface Pass { kind?: string; error?: unknown; repaired_rows?: number; repaired_by_relation?: Record<string, number> }

async function reconcile(c: SeedBudgetCase, dir: string): Promise<{ code: number; out: string; err: string; pass: Pass | null }> {
  const r = await runSeedCommand(c, ['reconcile', '--json'], supervisor(dir));
  let pass: Pass | null = null;
  try { pass = JSON.parse(r.out) as Pass; } catch { /* a refusal prints no pass */ }
  return { ...r, pass };
}

/** What a user reads: slugs, bodies, links, tags and timeline entries, from one engine. */
async function readBrain(e: BrainEngine): Promise<unknown> {
  const pages = await e.listPages({ limit: 1000 });
  const out: Record<string, unknown> = {};
  for (const p of pages.sort((a, b) => a.slug.localeCompare(b.slug))) {
    const page = await e.getPage(p.slug);
    out[p.slug] = {
      title: page?.title, compiled_truth: page?.compiled_truth,
      links: (await e.getLinks(p.slug)).map(l => `${l.to_slug}:${l.link_type}`).sort(),
      tags: (await e.getTags(p.slug)).sort(),
      timeline: (await e.getTimeline(p.slug)).map(t => `${String(t.date).slice(0, 10)}:${t.summary}`).sort(),
    };
  }
  return out;
}

evidenceSuite('shadow seed convergence on Postgres', [
  [hasDatabase(), 'DATABASE_URL (GBRAIN_TEST_ALLOW_DATABASE_URL=1)'],
  [HAVE_ADDON, 'the Rust addon (bun run rust:build)'],
], () => {
  beforeAll(async () => {
    template = await persistencePostgresTemplate(process.env.DATABASE_URL!);
    addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  }, 120_000);
  afterAll(async () => { await template.dispose(); });
  beforeEach(async () => { ({ engine, close } = await template.clone()); }, 60_000);
  afterEach(async () => { await close(); for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });

  evTest('writes during the seed are left to catch-up; start and reconcile make the store read like the brain', async () => {
    const c = brainCase();
    await fillNotes(engine, 6);
    await engine.upsertChunks('notes/note-001', [{ chunk_index: 0, chunk_text: 'chunk of an old page', chunk_source: 'compiled_truth' }]);
    const behind = 'notes/note-002';
    const doomed = 'notes/note-004';
    await withEnv({ GBRAIN_RUST_ENGINE_ADDON: BUILT }, () => inSeedHome(c, {}, async dir => {
      const seeded = await runSeedCommand(c, ['seed', '--json'], {
        now,
        seed: {
          pieceOptions: {
            faults: {
              afterImport: async (relation, call) => {
                // After the pages piece: a copied page changes, one is deleted, and a new page arrives with a tag, a link in, a link out and a chunk.
                if (relation === 'pages' && call === 1) {
                  await engine.putPage(behind, { type: 'note', title: 'Changed behind the cursor', compiled_truth: 'Rewritten after its copy', timeline: '' });
                  await engine.deletePage(doomed);
                  await engine.putPage('late/new-page', { type: 'note', title: 'Late', compiled_truth: 'Created mid-seed', timeline: '' });
                  await engine.addTag('late/new-page', 'late-tag');
                  await engine.addLink('late/new-page', 'notes/note-001', 'cites', 'mentions');
                  await engine.addLink('notes/note-000', 'late/new-page', 'cites', 'mentions');
                  await engine.upsertChunks('late/new-page', [{ chunk_index: 0, chunk_text: 'chunk of the late page', chunk_source: 'compiled_truth' }]);
                }
              },
            },
          },
        },
      });
      expect(seeded.code).toBe(0); // stderr may carry the gap-table warning of a shared test cluster: not a failure
      const record = seedRecord(dir);
      expect(record.convergence.catch_up).toBe('required');
      expect(record.deferred.links?.missing_parent_page).toBeGreaterThanOrEqual(1);
      expect(record.convergence.not_caught_up.some(n => n.kind === 'deferred')).toBe(true);

      // Before catch-up the store is behind: it lacks the late page, still has the deleted one and the old title.
      const before = await withRustEngine(join(dir, 'store'), async rust => ({
        late: await rust.getPage('late/new-page'), doomed: await rust.getPage(doomed), title: (await rust.getPage(behind))?.title,
      }));
      expect(before.late).toBeNull();
      expect(before.doomed).not.toBeNull();
      expect(before.title).not.toBe('Changed behind the cursor');

      await start(c, dir);
      const run = await reconcile(c, dir);
      expect([run.code, run.err]).toEqual([0, '']);
      expect(run.pass).toMatchObject({ kind: 'full' });
      expect(run.pass!.error).toBeUndefined();
      expect(run.pass!.repaired_rows).toBeGreaterThan(0);
      expect(Object.keys(run.pass!.repaired_by_relation ?? {})).toEqual(expect.arrayContaining(['pages', 'tags', 'links', 'content_chunks']));

      const viaRust = await withRustEngine(join(dir, 'store'), readBrain);
      expect(viaRust).toEqual(await readBrain(engine));
      expect(Object.keys(viaRust as object)).toContain('late/new-page');
      expect(Object.keys(viaRust as object)).not.toContain(doomed);
    }));
  }, 240_000);

  evTest('a deleted source: reconcile refuses with a sanitized error, and stop, seed --reseed --yes and start end with it gone', async () => {
    const c = brainCase();
    await fillNotes(engine, 2);
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('scratch-src', 'scratch')`);
    await withEnv({ GBRAIN_RUST_ENGINE_ADDON: BUILT }, () => inSeedHome(c, {}, async dir => {
      expect((await runSeedCommand(c, ['seed'], { now })).code).toBe(0);
      expect(await withRustEngine(join(dir, 'store'), rust => rust.getSource('scratch-src'))).not.toBeNull();
      await start(c, dir);
      await engine.executeRaw(`DELETE FROM sources WHERE id = 'scratch-src'`);

      const refused = await reconcile(c, dir);
      expect(refused.code).not.toBe(0);
      expect(`${refused.out}\n${refused.err}`).not.toContain('scratch-src'); // no row value in the refusal
      expect(String(refused.pass?.error)).toMatch(/^repair:unsupported trace=[0-9a-f]+$/); // a code and a trace id: no relation key, no row value
      expect(await withRustEngine(join(dir, 'store'), rust => rust.getSource('scratch-src'))).not.toBeNull(); // still there: reconcile cannot drop a source

      expect((await runSeedCommand(c, ['stop'], { now })).code).toBe(0);
      const preview = await runSeedCommand(c, ['seed', '--reseed'], { now });
      expect(preview.code).not.toBe(0); // a preview, not a reseed
      const reseeded = await runSeedCommand(c, ['seed', '--reseed', '--yes'], { now });
      expect(reseeded.code).toBe(0); // its stderr is progress lines
      expect(await withRustEngine(join(dir, 'store'), rust => rust.getSource('scratch-src'))).toBeNull();

      await start(c, dir);
      const run = await reconcile(c, dir);
      expect([run.code, run.err]).toEqual([0, '']);
      expect(run.pass!.error).toBeUndefined();
      expect(await withRustEngine(join(dir, 'store'), readBrain)).toEqual(await readBrain(engine));
    }));
  }, 300_000);

  evTest('a source deleted while the seed ran is a named not_caught_up row for sources with the reseed way out', async () => {
    const c = brainCase();
    await fillNotes(engine, 2);
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('scratch-src', 'scratch')`);
    await withEnv({ GBRAIN_RUST_ENGINE_ADDON: BUILT }, () => inSeedHome(c, {}, async dir => {
      const seeded = await runSeedCommand(c, ['seed', '--json'], {
        now,
        seed: { pieceOptions: { faults: { afterImport: async (relation, call) => { if (relation === 'pages' && call === 1) await engine.executeRaw(`DELETE FROM sources WHERE id = 'scratch-src'`); } } } },
      });
      expect(seeded.code).toBe(0); // stderr may carry the gap-table warning of a shared test cluster: not a failure
      const row = seedRecord(dir).convergence.not_caught_up.find(n => n.relation === 'sources');
      expect(row).toMatchObject({ kind: 'source_delete', rows: null });
      expect(row!.reason).toContain('seed --reseed --yes');
    }));
  }, 240_000);

  evTest('a page made private after the copy: the stale store shows it, the primary hides it, and the verdict is privacy_diverged with a pause', async () => {
    const c = brainCase();
    const put = (slug: string, frontmatter: Record<string, unknown> = {}) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `shared widget notes ${slug}`, timeline: '', frontmatter });
    await put('open/a');
    await put('secrets/plan');
    let rustPages: Awaited<ReturnType<BrainEngine['listPages']>> = [];
    await withEnv({ GBRAIN_RUST_ENGINE_ADDON: BUILT }, () => inSeedHome(c, {}, async dir => {
      expect((await runSeedCommand(c, ['seed'], { now })).code).toBe(0);
      rustPages = await withRustEngine(join(dir, 'store'), rust => rust.listPages({ limit: 100 }));
    }));
    expect(rustPages.map(r => r.slug)).toContain('secrets/plan'); // the real Rust store holds it, readable, as copied

    await put('secrets/plan', { visibility: 'private' }); // tightened on the primary after the copy
    const seen = await withCallerAccess(ALICE, () => engine.listPages({ limit: 100, excludePrivate: true }));
    expect(seen.map(r => r.slug)).not.toContain('secrets/plan'); // the primary hides it from this caller

    const attempt = async (): Promise<{ rig: Rig; rows: Array<Record<string, unknown>> }> => {
      const rig = await startRig({ primary: engine as BrainEngine, unseeded: true });
      try {
        rig.rust.listPages = async () => rustPages; // the Rust store's own answer, unchanged by the tightening
        await withCallerAccess(ALICE, () => rig.engine.listPages({ limit: 100, excludePrivate: true } as never));
        return { rig, rows: await rig.finish() };
      } finally { rig.cleanup(); }
    };
    const { rig, rows } = await untilNotMoved(attempt, r => r.rows[0]?.reason === 'privacy_check_moved' || r.rows[0]?.rerun === 'skipped:moved');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ op: 'listPages', outcome: 'privacy_diverged', reason: 'row_not_readable_by_caller' });
    expect(rig.stoppedBy).toBe('privacy_diverged'); // mirroring paused: the leak stops at a pause
    expect(JSON.stringify(rows)).not.toContain('secrets/plan'); // slugs and policy never reach the ledger
  }, 240_000);
});
