/**
 * Write sampling ships off on Postgres (POSTGRES_SAMPLING_OFF, ruling EMBER-lane12:0658-PST).
 * 1. Protects: a pilot write the sampler draws on an engine with `postgres_admin` runs at once, with no preimage read and no hold, and is counted
 *    uncomparable (`postgres_sampling_off`); a write inside a transaction is judged by the engine that opened it; only tests turn sampling back on.
 * 2. Regression it catches: a sampled Postgres write held until its preimage was read, so a later write saved first (test/e2e/shadow-write-order.test.ts
 *    has the measured case); and a src/ caller turning the test switch on in production.
 * 3. Existing coverage: test/e2e/shadow-write-order.test.ts on real Postgres; the comparison itself keeps its suites with the switch on.
 * 4. No production seam: the real wrapShadowEngine + createWriteSampler around an engine stub that reports `postgres_admin` and records each statement.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { newMirrorCounters } from '../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../src/shadow/wrapper.ts';
import { createWriteSampler, POSTGRES_SAMPLING_OFF, samplePostgresWritesForTests } from '../src/shadow/write-capture.ts';

function postgresStub(log: string[]) {
  const engine: Record<string, unknown> = {
    kind: 'postgres',
    capabilities: new Set(['postgres_admin']),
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

describe('the Postgres sampling and transaction capture switches are for tests only', () => {
  test('nothing in src/ turns Postgres write sampling back on', () => {
    const root = join(import.meta.dir, '..'); // paths are reported relative to the checkout, whatever directories hold it
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx|mjs|js)$/.test(name) && readFileSync(p, 'utf8').includes('samplePostgresWritesForTests')) hits.push(relative(root, p).split(sep).join('/'));
      }
    };
    walk(join(root, 'src'));
    expect(hits).toEqual(['src/shadow/write-capture.ts']);
    // test-reads-source-ok[structural]: the claim is that no production code calls a test-only switch, including its own module; no runtime probe can show a call site is absent.
    const own = readFileSync(join(import.meta.dir, '..', 'src/shadow/write-capture.ts'), 'utf8');
    expect(own.match(/samplePostgresWritesForTests\(/g)).toHaveLength(1); // its definition only
  });

  test('nothing in src/ turns transaction capture on: captureTransactionWritesForTests is called nowhere, and defined once, in write-capture.ts', () => {
    const root = join(import.meta.dir, '..');
    const calls: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx|mjs|js)$/.test(name)) for (const _ of readFileSync(p, 'utf8').matchAll(/captureTransactionWritesForTests\s*\(/g)) calls.push(relative(root, p).split(sep).join('/'));
      }
    };
    walk(join(root, 'src'));
    // test-reads-source-ok[structural]: the claim is that no production code calls a test-only switch; no runtime probe can show a call site is absent.
    expect(calls).toEqual(['src/shadow/write-capture.ts']); // its definition only
    expect(readFileSync(join(root, 'src/shadow/write-capture.ts'), 'utf8')).toMatch(/export function captureTransactionWritesForTests\(/);
  });
});
