/**
 * Astra 6.3 P8-G1-6: `gbrain takes horizon set|clear` resolves "the live page at this slug, and its take at this row"
 * in one statement (master's JOIN), not as a live-page read followed by a take read. Two reads let a rename of the page
 * and a take added at the row, landing between them, select a take that never matched slug, liveness and row together.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the take a horizon is written to is the one that matched the typed slug, the live page and the row at one
 *    moment; when the page moves away between the two lookups of a split read, the command still answers "No take".
 *  - Regression: the lookup split in two statements (readLivePageIdBySlug then findTakeId) wrote the horizon to a take
 *    on a page that no longer had the typed slug.
 *  - Why existing coverage misses it: takes-horizon-cli.test.ts runs the command with nothing writing in between.
 *  - Seam: the engine is wrapped so the first lookup of the command is followed, once it has answered, by a rename of the
 *    page and a take at the row. Whichever lookup the command uses is followed by that write.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { runTakes } from '../src/commands/takes.ts';
import { readTakeHorizons } from '../src/core/takes-horizon.ts';

let engine: PGLiteEngine;

async function exitOf(fn: () => Promise<void>): Promise<{ code: number | undefined; stderr: string }> {
  const origExit = process.exit;
  const origErr = process.stderr.write.bind(process.stderr);
  let stderr = '';
  process.stderr.write = ((chunk: unknown) => { stderr += String(chunk); return true; }) as typeof process.stderr.write;
  process.exit = ((code?: number) => { throw Object.assign(new Error('EXIT'), { exitCode: code }); }) as typeof process.exit;
  try { await fn(); return { code: undefined, stderr }; }
  catch (e) { if ((e as Error).message === 'EXIT') return { code: (e as { exitCode?: number }).exitCode, stderr }; throw e; }
  finally { process.exit = origExit; process.stderr.write = origErr; }
}

/** Runs `afterFirstLookup` once, right after the first live-page or take lookup of the command has answered. */
function interleaved(inner: PGLiteEngine, afterFirstLookup: () => Promise<void>): BrainEngine {
  let fired = false;
  const lookups = new Set(['readLivePageIdBySlug', 'findTakeId', 'findLiveTakeId']);
  return new Proxy(inner, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      if (typeof prop !== 'string' || !lookups.has(prop)) return value.bind(target);
      return async (...args: unknown[]) => {
        const answer = await value.apply(target, args);
        if (!fired) { fired = true; await afterFirstLookup(); }
        return answer;
      };
    },
  }) as unknown as BrainEngine;
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);

afterAll(async () => { await engine.disconnect(); });

describe('takes horizon set|clear resolve the live page and its take in one statement', () => {
  for (const sub of ['set', 'clear'] as const) {
    test(`${sub}: a page renamed away and a take added at the row between the lookups is no take at the typed slug`, async () => {
      const slug = `notes/horizon-race-${sub}`;
      const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug} body.`, timeline: '' });
      const wrapped = interleaved(engine, async () => {
        await engine.executeRaw('UPDATE pages SET slug = $1 WHERE id = $2', [`${slug}-moved`, page.id]);
        await engine.addTakesBatch([{ page_id: page.id, row_num: 1, claim: 'A take that landed late', kind: 'bet', holder: 'world', weight: 0.5, since_date: '2024-01-01' }]);
      });
      const args = sub === 'set' ? ['horizon', 'set', slug, '--row', '1', '--date', '2030-01-01'] : ['horizon', 'clear', slug, '--row', '1'];
      const out = await exitOf(() => runTakes(wrapped, args));
      expect(out).toMatchObject({ code: 1, stderr: expect.stringContaining(`No take ${slug}#1`) });
      expect((await readTakeHorizons(engine)).size).toBe(0);
    });
  }
});
