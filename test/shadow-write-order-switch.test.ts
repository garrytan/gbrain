/**
 * Write sampling ships off on Postgres (POSTGRES_SAMPLING_OFF, ruling EMBER-lane12:0658-PST).
 * 1. Protects: a pilot write the sampler draws on an engine with `postgres_admin` runs at once, with no preimage read and no hold, and is counted
 *    uncomparable (`postgres_sampling_off`); a write inside a transaction is judged by the engine that opened it; only tests turn sampling back on.
 * 2. Regression it catches: a sampled Postgres write held until its preimage was read, so a later write saved first (test/e2e/shadow-write-order.test.ts
 *    has the measured case); and a src/ caller turning the test switch on in production.
 * 3. Existing coverage: test/e2e/shadow-write-order.test.ts on real Postgres; the comparison itself keeps its suites with the switch on.
 * 4. No production seam: the real wrapShadowEngine + createWriteSampler around an engine stub that reports `postgres_admin` and records each statement.
 *
 * Write sampling ships off on PGLite too (PGLITE_SAMPLING_OFF, owner ruling of 2026-11-29), checked the same way: the same stub without
 * `postgres_admin` books `pglite_sampling_off`, reads nothing first and gets no hold facade; the PGLite switch is for tests only. Regression it catches: a
 * sampled PGLite write held for its preimage, which can reorder, lose or wedge writes on PGLite's one connection (test/shadow-pglite-sampling-off.test.ts
 * runs those schedules on a real PGLite brain).
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { newMirrorCounters } from '../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../src/shadow/wrapper.ts';
import { createWriteSampler, PGLITE_SAMPLING_OFF, POSTGRES_SAMPLING_OFF, samplePgliteWritesForTests, samplePostgresWritesForTests } from '../src/shadow/write-capture.ts';

function postgresStub(log: string[], kind: 'postgres' | 'pglite' = 'postgres') {
  const engine: Record<string, unknown> = {
    kind,
    capabilities: new Set(kind === 'postgres' ? ['postgres_admin'] : []),
    async executeRaw(sql: string) { log.push(sql); return []; },
    async setPageEmbeddingSignature(slug: string) { log.push(`write ${slug}`); },
    async transaction<T>(run: (tx: unknown) => Promise<T>) { log.push('BEGIN'); const r = await run(engine); log.push('COMMIT'); return r; },
  };
  return engine;
}

describe('write sampling is off on Postgres', () => {
  test('a sampled write runs at once, reads nothing first and books postgres_sampling_off, at the root and in a transaction', async () => {
    samplePostgresWritesForTests(false);
    const log: string[] = []; const events: Array<{ outcome?: string; reason?: string }> = [];
    const sampler = createWriteSampler({ rate: 1, active: () => true, send: (line) => { events.push(JSON.parse(line)); return true; } });
    const wrapped = wrapShadowEngine(postgresStub(log) as never, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler }) as unknown as {
      setPageEmbeddingSignature(slug: string, o: unknown): Promise<void>; transaction<T>(run: (tx: { setPageEmbeddingSignature(slug: string, o: unknown): Promise<void> }) => Promise<T>): Promise<T>;
    };
    await wrapped.setPageEmbeddingSignature('notes/a', { signature: 's' });
    await wrapped.transaction((tx) => tx.setPageEmbeddingSignature('notes/b', { signature: 's' }));
    await sampler.settle(1_000);
    expect(log.filter((s) => s.includes('shadow write preimage'))).toEqual([]);
    expect(log.filter((s) => s.startsWith('write '))).toEqual(['write notes/a', 'write notes/b']);
    expect(events.map((e) => [e.outcome, e.reason])).toEqual([['uncomparable', POSTGRES_SAMPLING_OFF], ['uncomparable', POSTGRES_SAMPLING_OFF]]);
  });
});

describe('write sampling is off on PGLite', () => {
  test('a sampled write runs at once, reads nothing first and books pglite_sampling_off, at the root and in a transaction', async () => {
    samplePgliteWritesForTests(false);
    const log: string[] = []; const events: Array<{ outcome?: string; reason?: string }> = [];
    const sampler = createWriteSampler({ rate: 1, active: () => true, send: (line) => { events.push(JSON.parse(line)); return true; } });
    const engine = postgresStub(log, 'pglite');
    expect(sampler.samples(engine)).toBe(false); // the wrapper builds no hold facade for it
    const wrapped = wrapShadowEngine(engine as never, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler }) as unknown as {
      setPageEmbeddingSignature(slug: string, o: unknown): Promise<void>; transaction<T>(run: (tx: { setPageEmbeddingSignature(slug: string, o: unknown): Promise<void> }) => Promise<T>): Promise<T>;
    };
    await wrapped.setPageEmbeddingSignature('notes/a', { signature: 's' });
    await wrapped.transaction((tx) => tx.setPageEmbeddingSignature('notes/b', { signature: 's' }));
    await sampler.settle(1_000);
    expect(log.filter((s) => s.includes('shadow write preimage'))).toEqual([]);
    expect(log.filter((s) => s.startsWith('write '))).toEqual(['write notes/a', 'write notes/b']);
    expect(events.map((e) => [e.outcome, e.reason])).toEqual([['uncomparable', PGLITE_SAMPLING_OFF], ['uncomparable', PGLITE_SAMPLING_OFF]]);
  });
});

describe('the Postgres and PGLite sampling switches are for tests only', () => {
  for (const name of ['samplePostgresWritesForTests', 'samplePgliteWritesForTests']) {
    test(`nothing in src/ calls ${name}`, () => {
      const root = join(import.meta.dir, '..'); // paths are reported relative to the checkout, whatever directories hold it
      const hits: string[] = [];
      const walk = (dir: string): void => {
        for (const entry of readdirSync(dir)) {
          const p = join(dir, entry);
          if (statSync(p).isDirectory()) walk(p);
          else if (/\.(ts|tsx|mjs|js)$/.test(entry) && readFileSync(p, 'utf8').includes(name)) hits.push(relative(root, p).split(sep).join('/'));
        }
      };
      walk(join(root, 'src'));
      expect(hits).toEqual(['src/shadow/write-capture.ts']);
      // test-reads-source-ok[structural]: the claim is that no production code calls a test-only switch, including its own module; no runtime probe can show a call site is absent.
      const own = readFileSync(join(import.meta.dir, '..', 'src/shadow/write-capture.ts'), 'utf8');
      expect(own.match(new RegExp(`${name}\\(`, 'g'))).toHaveLength(1); // its definition only
    });
  }

  test('only the test switch sets the PGLite sampling flag: it starts false, and no environment variable or config key reaches it', () => {
    // test-reads-source-ok[structural]: the claim is that no production input can turn the flag on; no runtime probe can show an assignment is absent.
    const own = readFileSync(join(import.meta.dir, '..', 'src/shadow/write-capture.ts'), 'utf8');
    expect(own.match(/\bpgliteWritesSampled\s*=(?!=)/g)).toEqual(['pgliteWritesSampled =', 'pgliteWritesSampled =']); // the declaration and the switch
    expect(own).toContain('let pgliteWritesSampled = false;');
    expect(own).toContain('export function samplePgliteWritesForTests(on: boolean): void { pgliteWritesSampled = on; }');
  });

  test('nothing in src/ turns the in-transaction sampling switch on: its setter is defined once, in write-capture.ts, and called nowhere', () => {
    const root = join(import.meta.dir, '..');
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx|mjs|js)$/.test(name) && readFileSync(p, 'utf8').includes('sampleTransactionWritesForTests')) hits.push(p.slice(root.length + 1));
      }
    };
    walk(join(root, 'src'));
    expect(hits).toEqual(['src/shadow/write-capture.ts']);
    // test-reads-source-ok[structural]: the claim is that no production code calls a test-only switch; no runtime probe can show a call site is absent.
    const own = readFileSync(join(root, 'src/shadow/write-capture.ts'), 'utf8');
    expect(own.match(/sampleTransactionWritesForTests\(/g)).toHaveLength(1); // its definition only
  });
});
