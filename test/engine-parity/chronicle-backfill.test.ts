/**
 * BrainEngine parity — the page batch of `chronicle-backfill` (src/core/chronicle/backfill.ts,
 * BrainEngine.readChronicleBackfillBatch), through the CLI's op handler (chronicle_backfill is local-only: MCP
 * does not serve it on any engine).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: chronicle_backfill --dry-run over seeded calendar, rescue-slug, note and old pages reports the same
 *    counts, skips and estimate on every engine and queues nothing; the source-list, one-source,
 *    unscoped and `since` scans agree; a `since` in the future scans nothing. A real queue (--yes) is
 *    test/engine-parity/chronicle-backfill-done.test.ts. Every engine arm answers the same (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1).
 *  - Regression: the batch was raw SQL, so on a Rust brain chronicle_backfill refused before it scanned a page, even
 *    as a dry run.
 *  - Why existing coverage misses it: test/chronicle-*.test.ts run on PGLite and Postgres only.
 *  - Seam: none. Real engines and the chronicle_backfill op handler under the CLI's local caller.
 *    Carried from 6f801f6d17 (rust-engine/chronicle-reads-rebased c827c0c60c), the batch read only.
 */
import { describe, expect } from 'bun:test';
import { archiveSource, createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { runChronicleBackfill } from '../../src/core/chronicle/backfill.ts';
import { operations } from '../../src/core/operations.ts';

const { parityTest } = parityArms(testBackends());

/**
 * Every member this file names is served on the Rust arm (readChronicleBackfillBatch included), so a typed
 * capability refusal is a parity failure, not a stopped case: rethrow it as an ordinary test failure naming
 * the member, before the harness can classify the case as harmlessly stopped.
 */
async function served<T>(name: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') {
      throw new Error(`${name}: native capability refusal is a parity failure, not a stopped case: ${(error as Error).message}`);
    }
    throw error;
  }
}

const BODY = 'Alice and Bob reviewed the launch plan and agreed on the next steps for the beta release. '.repeat(3);
const today = new Date().toISOString().slice(0, 10);
/** The calendar event starts yesterday at 09:00 UTC: a start later today would wait as not_yet_happened. */
const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

const ctxFor = (engine: BrainEngine) => ({ engine, sourceId: 'default', remote: false as const,
  config: { engine: engine.kind, embedding_disabled: true }, dryRun: false, logger: { info() {}, warn() {}, error() {}, debug() {} } });
const cli = (engine: BrainEngine, params: Record<string, unknown>) =>
  operations.find(o => o.name === 'chronicle_backfill')!.handler(ctxFor(engine) as never, params) as Promise<Record<string, unknown>>;

/** Pages of every shape the scan sees: a calendar event, rescue slugs, a note, an old dated page. */
async function seedPages(engine: BrainEngine): Promise<void> {
  const page = (slug: string, type: string, frontmatter: Record<string, unknown> = {}) =>
    engine.putPage(slug, { type: type as never, title: slug, compiled_truth: BODY, timeline: '', frontmatter });
  await page('cal/standup-example', 'calendar-event', { start: `${yesterday}T09:00:00Z` });
  await page('meetings/rescued-note', 'note', { date: today });
  await page('meetings/retired-example', 'meeting', { date: today, merged_into: 'meetings/rescued-note' });
  await page('meetings/old-note', 'note', { date: '2020-01-02' });
  await page('notes/plain-example', 'note');
}

/** A backfill result without its campaign id (a fresh uuid per run). */
const stable = (r: unknown): Record<string, unknown> => ({ ...(r as Record<string, unknown>), campaign_id: (r as Record<string, unknown>).campaign_id == null ? null : 'campaign' });

describe('engine parity: the chronicle-backfill page batch', () => {
  parityTest('chronicle_backfill --dry-run reports the same candidates and queues nothing',
    { methods: ['readChronicleBackfillBatch', 'putPage'], timeout: 120_000 }, async (engine) => {
      await seedPages(engine);
      const dry = stable(await served('readChronicleBackfillBatch', () => cli(engine, { dry_run: true })));
      const again = stable(await served('readChronicleBackfillBatch', () => cli(engine, { dry_run: true })));
      expect(dry).toMatchObject({ dry_run: true, scanned: 3, eligible: 3, queued: 3, already_done: 0, ask_user: true });
      expect(again).toEqual(dry);
      return { dry, again };
    });

  parityTest('the source-list, one-source, unscoped and since scans agree, and a future since scans nothing',
    { methods: ['readChronicleBackfillBatch', 'putPage'], timeout: 120_000 }, async (engine) => {
      await seedPages(engine);
      const run = (opts: Parameters<typeof runChronicleBackfill>[1]) =>
        served('readChronicleBackfillBatch', () => runChronicleBackfill(engine, opts));
      const out = {
        unscoped: stable(await run({ dryRun: true })),
        listed: stable(await run({ dryRun: true, sourceIds: ['default'] })),
        one: stable(await run({ dryRun: true, sourceId: 'default' })),
        elsewhere: stable(await run({ dryRun: true, sourceId: 'other' })),
        future: stable(await run({ dryRun: true, since: '2999-01-01' })),
        recent: stable(await run({ dryRun: true, since: today, recent: true })),
      };
      expect({ listed: out.listed, one: out.one }).toEqual({ listed: out.unscoped, one: out.unscoped });
      expect({ elsewhere: (out.elsewhere as { scanned: number }).scanned, future: (out.future as { scanned: number }).scanned }).toEqual({ elsewhere: 0, future: 0 });
      return out;
    });

  /** One batch read as the backfill makes it, for the meeting type and the rescue slugs. */
  const batch = (engine: BrainEngine, extra: Record<string, unknown> = {}) => served('readChronicleBackfillBatch', () =>
    engine.readChronicleBackfillBatch({ types: ['meeting', 'calendar-event'], slugPatterns: ['meetings/%'], extractorVersion: 1, afterId: 0, ...extra }));

  parityTest('an empty source list scans no source, whatever the one source says',
    { methods: ['readChronicleBackfillBatch', 'putPage'], timeout: 120_000 }, async (engine) => {
      await seedPages(engine);
      const out = {
        empty: (await batch(engine, { sourceIds: [] })).map(r => r.slug),
        emptyWithOne: (await batch(engine, { sourceIds: [], sourceId: 'default' })).map(r => r.slug),
        listed: (await batch(engine, { sourceIds: ['default'] })).map(r => r.slug),
      };
      expect({ empty: out.empty, emptyWithOne: out.emptyWithOne }).toEqual({ empty: [], emptyWithOne: [] });
      expect(out.listed.length).toBeGreaterThan(0);
      return out;
    });

  parityTest('the batch skips a quarantined page, a page awaiting rederive and a page of an archived source',
    { methods: ['readChronicleBackfillBatch', 'putPage'], timeout: 120_000 }, async (engine, backend) => {
      const page = (slug: string, frontmatter: Record<string, unknown> = {}, sourceId?: string) =>
        engine.putPage(slug, { type: 'meeting' as never, title: slug, compiled_truth: BODY, timeline: '', frontmatter }, sourceId ? { sourceId } : undefined);
      await page('meetings/kept-example', { date: today });
      await page('meetings/quarantined-example', { date: today, quarantine: { reason: 'test' } });
      await page('meetings/rederive-example', { date: today });
      const rederive = await engine.getPage('meetings/rederive-example');
      // Fixture: the marker as retention-purge-direct.test.ts writes it (the Rust engine serves no positional form).
      const id = String(rederive!.id);
      if (backend === 'rust') await (engine as RustEngine).openStore('listRederiveHeldConceptIds').brain.markNeedsRederive({ table: 'pages', ids: [id], sourceId: 'default', requestId: null, reason: 'test', hiddenNow: [] });
      else await engine.markNeedsRederive('pages', [id], 'default', null, 'test', []);
      await createSource(engine, backend, 'archived-example');
      await page('meetings/archived-example', { date: today }, 'archived-example');
      await archiveSource(engine, backend, 'archived-example');
      const out = {
        unscoped: (await batch(engine)).map(r => r.slug),
        listed: (await batch(engine, { sourceIds: ['default', 'archived-example'] })).map(r => r.slug),
        one: (await batch(engine, { sourceId: 'archived-example' })).map(r => r.slug),
      };
      expect(out).toEqual({ unscoped: ['meetings/kept-example'], listed: ['meetings/kept-example'], one: [] });
      return out;
    });
});
