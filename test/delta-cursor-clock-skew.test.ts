/**
 * delta compares its cursor with `updated_at` and `created_at`, which the database stamps. When the first cursor and the
 * commit-lag horizon came from the process clock, a gbrain whose clock ran 30 s ahead skipped, for good, the pages and
 * facts written after it opened a session or after an empty poll; one running behind re-delivered the same rows on
 * every poll. PGLite always, Postgres when DATABASE_URL names a test database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { GBrainConfig } from '../src/core/config.ts';
import { upsertSessionContextState } from '../src/core/context/session-state.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { __resetHotMemoryCacheForTests } from '../src/core/facts/meta-hook.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withAppClock } from './helpers/app-clock.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const del = operations.find((o) => o.name === 'delta')!;
const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE;
type Wake = { pages: Array<{ slug: string }>; facts: Array<{ fact: string }> };

for (const kind of testBackends()) {
  describe(`delta under application clock skew (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let session = 0;
    const ctx = (): OperationContext => ({
      engine, config: {} as GBrainConfig, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false, sourceId: 'default',
    } as OperationContext);
    const wake = (offsetMs: number, sessionId: string) => withAppClock(engine, offsetMs, async () => {
      __resetHotMemoryCacheForTests();
      return await del.handler(ctx(), { session_id: sessionId }) as Wake;
    });
    const writePage = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `body of ${slug}`, timeline: '', frontmatter: {} });
    const writeFact = (fact: string) => engine.insertFact({ fact, kind: 'fact', visibility: 'world', entity_slug: null, source: 'test' } as never, { source_id: 'default' });
    /** A session whose cursor stands an hour back on the database clock, over an empty brain. */
    const established = async () => {
      const id = `skew-${++session}`;
      const [row] = await engine.executeRaw<{ at: string }>(`SELECT to_char((now() - interval '1 hour') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`);
      const wrote = await upsertSessionContextState(engine, 'default', null, id, { lastWakeAt: row!.at, cursorSlug: '', factsCursor: { at: row!.at, id: null }, degradedWakes: 'reset' });
      expect(wrote.ok).toBe(true);
      return id;
    };

    beforeAll(async () => {
      if (kind === 'postgres') {
        const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = isolated.engine; close = isolated.close;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite; close = () => pglite.disconnect();
      }
    }, 120_000);
    afterAll(async () => { await close?.(); });
    beforeEach(async () => {
      await engine.executeRaw('DELETE FROM facts');
      await engine.executeRaw('DELETE FROM pages');
    });

    for (const [label, offsetMs] of [['30 s ahead', 30 * SECOND], ['5 min ahead', 5 * MINUTE], ['2 h ahead', 2 * HOUR], ['in step', 0]] as const) {
      test(`a page and a fact written right after the session opens are delivered, clock ${label}`, async () => {
        const id = `skew-${++session}`;
        await wake(offsetMs, id);
        await new Promise((resolve) => setTimeout(resolve, 25));
        await writePage('notes/after-open');
        await writeFact('synthetic fact written after the session opened');
        const got = await wake(offsetMs, id);
        expect(got.pages.map((p) => p.slug)).toEqual(['notes/after-open']);
        expect(got.facts.map((f) => f.fact)).toEqual(['synthetic fact written after the session opened']);
      });

      test(`a page and a fact written right after an empty poll are delivered, clock ${label}`, async () => {
        const id = await established();
        expect(await wake(offsetMs, id)).toMatchObject({ pages: [], facts: [] });
        await writePage('notes/after-empty-poll');
        await writeFact('synthetic fact written after an empty poll');
        const got = await wake(offsetMs, id);
        expect(got.pages.map((p) => p.slug)).toEqual(['notes/after-empty-poll']);
        expect(got.facts.map((f) => f.fact)).toEqual(['synthetic fact written after an empty poll']);
      });
    }

    for (const [label, offsetMs] of [['5 min behind', -5 * MINUTE], ['2 h behind', -2 * HOUR], ['in step', 0]] as const) {
      test(`a page older than the commit lag is delivered once, clock ${label}`, async () => {
        const id = await established();
        await writePage('notes/settled');
        await engine.executeRaw(`UPDATE pages SET updated_at = now() - interval '1 minute'`);
        expect((await wake(offsetMs, id)).pages.map((p) => p.slug)).toEqual(['notes/settled']);
        expect((await wake(offsetMs, id)).pages).toEqual([]);
      });
    }
  });
}
