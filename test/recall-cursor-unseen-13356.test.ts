/**
 * #13356: the --since-last-run position may only pass facts that were printed.
 *
 * 1. Protects: the briefing skill's two commands, run in its order, print the new facts; a call narrowed to the
 *    supersession log, an entity, a text or a session leaves the other new facts for the next call; a supersession log
 *    longer than its page does not lose the rest; --rollup counts the window; a page cut at the 100-fact cap says so.
 * 2. Fails when: a run moves the shared position past facts it did not print, or counts only the printed page.
 * 3. Real seams: runRecall on a real engine (PGLite; Postgres with DATABASE_URL), real cursor files. created_at is
 *    pinned with SQL so the order is exact.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runRecall } from '../src/commands/recall.ts';
import { writeCursor } from '../src/core/recall-cursor-state.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const ALICE = 'people/alice-example';
const BOB = 'people/bob-example';
const SKILL = readFileSync(new URL('../skills/briefing/SKILL.md', import.meta.url), 'utf8');

interface Reply { facts: Array<{ fact: string }>; total: number; window_full?: boolean; top_entities?: Array<{ entity_slug: string; count: number }>; top_entities_counted?: number }

for (const backend of testBackends()) describe(`recall never passes a fact it did not print (${backend})`, () => {
  let engine: BrainEngine;
  let home: string;
  const stdout = process.stdout.write.bind(process.stdout), stderr = process.stderr.write.bind(process.stderr);
  const start = Date.now() - 60 * 60_000;

  beforeAll(async () => {
    if (backend === 'postgres') {
      const { setupDB, getEngine } = await import('./e2e/helpers.ts');
      await setupDB();
      engine = getEngine();
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }
  }, 120_000);
  afterAll(async () => {
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine?.disconnect();
  });
  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-recall-unseen-'));
    if (backend === 'postgres') await engine.executeRaw('DELETE FROM facts');
    else await resetPgliteState(engine as PGLiteEngine);
  });
  afterEach(() => {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
    rmSync(home, { recursive: true, force: true });
  });

  async function recall(...args: string[]): Promise<{ reply: Reply; texts: string[]; err: string }> {
    let out = '', err = '';
    // A fact saved in the very millisecond a run starts is shown again by the next run rather than missed.
    await Bun.sleep(2);
    process.stdout.write = ((chunk: string | Uint8Array) => { out += chunk.toString(); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array) => { err += chunk.toString(); return true; }) as typeof process.stderr.write;
    try {
      await runRecall(engine, args);
    } finally {
      process.stdout.write = stdout;
      process.stderr.write = stderr;
    }
    const reply = JSON.parse(out) as Reply;
    return { reply, texts: reply.facts.map(f => f.fact), err };
  }

  async function save(entity: string, fact: string, second: number, session?: string): Promise<number> {
    const { id } = await engine.insertFact(
      { fact, kind: 'fact', entity_slug: entity, source: 'unit', ...(session ? { source_session: session } : {}) }, { source_id: 'default' });
    await engine.executeRaw('UPDATE facts SET created_at = $1::timestamptz WHERE id = $2', [new Date(start + second * 1000).toISOString(), id]);
    return id;
  }
  async function saveMany(entity: string, n: number, from: number): Promise<void> {
    for (let i = 0; i < n; i++) await save(entity, `${entity} note ${i}`, from + i);
  }
  const withCursor = (body: () => Promise<void>) => withEnv({ GBRAIN_HOME: home, GBRAIN_SOURCE: undefined }, async () => {
    writeCursor('default', new Date(start - 1000), 'briefing');
    await body();
  });

  test('the briefing skill\'s two commands, in its order, print the replaced fact and then the new ones', async () => {
    const commands = [...SKILL.matchAll(/gbrain (recall --since-last-run[^`\n]*--json)/g)].map(m => m[1]!.split(' ').slice(1));
    expect(commands).toEqual([['--since-last-run', '--supersessions', '--pending', '--rollup', '--json'], ['--since-last-run', '--json']]);
    await withCursor(async () => {
      const old = await save(ALICE, 'Alice works at Widget Labs', 1);
      const now = await save(ALICE, 'Alice works at Acme Example', 2);
      await engine.expireFact(old, { supersededBy: now });
      await save(BOB, 'Bob signed the lease', 3);

      expect((await recall(...commands[0]!)).texts).toEqual(['Alice works at Widget Labs']);
      expect((await recall(...commands[1]!)).texts).toEqual(['Bob signed the lease', 'Alice works at Acme Example']);
      // The next morning, with nothing new, both are empty.
      expect((await recall(...commands[0]!)).texts).toEqual([]);
      expect((await recall(...commands[1]!)).texts).toEqual([]);
    });
  }, 60_000);

  test.each([
    ['an entity', [ALICE]],
    ['a text', ['--grep', 'alice']],
    ['a session', ['--session-id', 'session-a']],
  ])('a call narrowed to %s leaves the other new facts for the next call', async (_name, narrow) => {
    await withCursor(async () => {
      await save(ALICE, 'Alice prefers mornings', 1, 'session-a');
      await save(BOB, 'Bob signed the lease', 2, 'session-b');
      expect((await recall(...narrow, '--since-last-run', '--json')).texts).toEqual(['Alice prefers mornings']);
      expect((await recall(...narrow, '--since-last-run', '--json')).texts).toEqual([]);
      expect((await recall('--since-last-run', '--json')).texts).toContain('Bob signed the lease');
      expect((await recall('--since-last-run', '--json')).texts).toEqual([]);
    });
  }, 60_000);

  test('a supersession log longer than --limit keeps its position until the rest is printed', async () => {
    await withCursor(async () => {
      const now = await save(ALICE, 'Alice works at Acme Example', 1);
      for (let i = 0; i < 4; i++) await engine.expireFact(await save(ALICE, `Alice worked at place ${i}`, 2 + i), { supersededBy: now });
      const cut = await recall('--since-last-run', '--supersessions', '--limit', '3', '--json');
      expect(cut.texts).toHaveLength(3);
      expect(cut.err).toContain('--limit');
      // A --grep is applied to the page after it is cut, so it does not make the page complete.
      expect((await recall('--since-last-run', '--supersessions', '--grep', 'place 0', '--limit', '3', '--json')).texts).toEqual([]);
      expect((await recall('--since-last-run', '--supersessions', '--grep', 'place 0', '--limit', '10', '--json')).texts).toEqual(['Alice worked at place 0']);
      expect((await recall('--since-last-run', '--supersessions', '--limit', '10', '--json')).texts).toHaveLength(4);
      expect((await recall('--since-last-run', '--supersessions', '--limit', '10', '--json')).texts).toEqual([]);
    });
  }, 60_000);

  test('a supersession log that was cut keeps its own position while the plain run moves on', async () => {
    await withCursor(async () => {
      const now = await save(ALICE, 'Alice works at Acme Example', 1);
      for (let i = 0; i < 4; i++) await engine.expireFact(await save(ALICE, `Alice worked at place ${i}`, 2 + i), { supersededBy: now });
      expect((await recall('--since-last-run', '--supersessions', '--limit', '3', '--json')).texts).toHaveLength(3);
      expect((await recall('--since-last-run', '--json')).texts).toEqual(['Alice works at Acme Example']);
      expect((await recall('--since-last-run', '--supersessions', '--limit', '10', '--json')).texts).toHaveLength(4);
    });
  }, 60_000);

  test('without --limit, 60 replaced facts are printed at once and not again', async () => {
    await withCursor(async () => {
      const now = await save(ALICE, 'Alice works at Acme Example', 1);
      for (let i = 0; i < 60; i++) await engine.expireFact(await save(ALICE, `Alice worked at place ${i}`, 2 + i), { supersededBy: now });
      const runs: number[] = [];
      for (let i = 0; i < 2; i++) runs.push((await recall('--since-last-run', '--supersessions', '--json')).texts.length);
      expect(runs).toEqual([60, 0]);
    });
  }, 60_000);

  test('--rollup counts every fact of the window, not the printed page', async () => {
    await withCursor(async () => {
      await saveMany(ALICE, 80, 0);
      await saveMany(BOB, 60, 100);
      const top = [{ entity_slug: ALICE, count: 80 }, { entity_slug: BOB, count: 60 }];
      const since = await recall('--since', new Date(start - 1000).toISOString(), '--rollup', '--json');
      // Undated facts are outside an event-time --since window.
      expect(since.texts).toEqual([]);
      await engine.executeRaw('UPDATE facts SET valid_from = created_at');
      const dated = await recall('--since', new Date(start - 1000).toISOString(), '--rollup', '--json');
      expect(dated.texts).toHaveLength(50);
      expect(dated.reply.top_entities).toEqual(top);

      const first = await recall('--since-last-run', '--rollup', '--json');
      expect(first.texts).toHaveLength(50);
      expect(first.reply.top_entities).toEqual(top);
      expect(first.reply.top_entities_counted).toBeUndefined();
      // The next run counts what is left.
      const second = await recall('--since-last-run', '--rollup', '--json');
      expect(second.reply.top_entities).toEqual([{ entity_slug: BOB, count: 60 }, { entity_slug: ALICE, count: 30 }]);
    });
  }, 120_000);

  test('a page cut at the 100-fact cap says so; one that fits does not', async () => {
    await withCursor(async () => {
      await saveMany(ALICE, 130, 0);
      const cut = await recall(ALICE, '--limit', '500', '--json');
      expect(cut.texts).toHaveLength(100);
      expect(cut.reply.window_full).toBe(true);
      expect(cut.err).toContain('at most 100');
      await saveMany(BOB, 3, 200);
      const fits = await recall(BOB, '--limit', '500', '--json');
      expect(fits.texts).toHaveLength(3);
      expect(fits.reply.window_full).toBeUndefined();
      expect(fits.err).not.toContain('at most 100');
    });
  }, 120_000);
});
