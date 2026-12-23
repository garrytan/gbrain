/**
 * Recall without a lower bound must not cut facts whose event time is before 1970.
 *
 * The no-filter recall arms read with an event-time floor. A floor of the Unix
 * epoch silently dropped any fact whose valid_from is earlier (a founding date,
 * a birth), while entity recall still returned it. The floor is now the
 * earliest valid_from that remember accepts (0001-01-01).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { runRecall } from '../src/commands/recall.ts';
import { EARLIEST_FACT_EVENT_TIME } from '../src/core/facts/event-time.ts';
import { withEnv } from './helpers/with-env.ts';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {} };
const ENTITY = 'companies/acme-example';
const DATED: Array<[string, string]> = [
  ['Acme Example opened its second plant', '1985-03-01T00:00:00.000Z'],
  ['Acme Example signed its first lease', '1969-12-31T23:59:59.000Z'],
  ['Acme Example was founded in a garage', '1962-05-01T00:00:00.000Z'],
  ['Acme Example traces its guild charter', '0500-01-01T00:00:00.000Z'],
];
const UNDATED = 'Acme Example keeps an undated archive';
const ALL = [...DATED.map(([f]) => f), UNDATED];

async function captureStdout(fn: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;
  try {
    await fn();
  } finally {
    process.stdout.write = origWrite;
  }
  return chunks.join('');
}

describe('recall keeps facts dated before 1970', () => {
  let engine: BrainEngine;
  let home: string;

  const ctx = (): OperationContext => ({
    engine,
    config: {} as never,
    logger: noopLogger,
    dryRun: false,
    remote: false,
    sourceId: 'default',
  });

  const cli = async (args: string[]): Promise<string[]> => {
    const raw = await withEnv({ GBRAIN_HOME: home, GBRAIN_SOURCE: undefined }, () => captureStdout(() => runRecall(engine, [...args, '--json'])));
    return (JSON.parse(raw) as { facts: Array<{ fact: string }> }).facts.map(f => f.fact);
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-recall-pre-1970-'));
    const pg = new PGLiteEngine();
    await pg.connect({});
    await pg.initSchema();
    engine = pg;
    for (const [fact, validFrom] of DATED) {
      await engine.insertFact({ entity_slug: ENTITY, fact, kind: 'fact', visibility: 'world', source: 'synthetic', confidence: 0.9, valid_from: new Date(validFrom) }, { source_id: 'default' });
    }
    await engine.insertFact({ entity_slug: ENTITY, fact: UNDATED, kind: 'fact', visibility: 'world', source: 'synthetic', confidence: 0.9 }, { source_id: 'default' });
  });

  afterAll(async () => {
    await (engine as PGLiteEngine).disconnect();
    rmSync(home, { recursive: true, force: true });
  });

  test('the floor is the earliest valid_from remember accepts', () => {
    expect(EARLIEST_FACT_EVENT_TIME.toISOString()).toBe('0001-01-01T00:00:00.000Z');
  });

  test('entity recall (unchanged path) returns every fact', async () => {
    expect((await cli([ENTITY])).sort()).toEqual([...ALL].sort());
  });

  test('the recall op with no filter returns the pre-1970 facts', async () => {
    const result = await operationsByName.recall.handler(ctx(), {}) as { facts: Array<{ fact: string }> };
    expect(result.facts.map(f => f.fact).sort()).toEqual([...ALL].sort());
  });

  test('bare CLI recall returns the pre-1970 facts, newest event first', async () => {
    const facts = await cli([]);
    expect([...facts].sort()).toEqual([...ALL].sort());
    const dated = facts.filter(f => f !== UNDATED);
    expect(dated).toEqual(DATED.map(([f]) => f));
  });

  test('recall --grep returns the matching pre-1970 facts', async () => {
    expect(await cli(['--grep', 'garage'])).toEqual(['Acme Example was founded in a garage']);
    expect(await cli(['--grep', 'charter'])).toEqual(['Acme Example traces its guild charter']);
  });

  test('the entity text fallback finds a pre-1970 fact', async () => {
    expect(await cli(['charter'])).toContain('Acme Example traces its guild charter');
  });

  test('an explicit --since window still excludes older facts', async () => {
    const facts = await cli(['--since', '1980-01-01']);
    expect(facts).toContain('Acme Example opened its second plant');
    expect(facts).not.toContain('Acme Example was founded in a garage');
    expect(facts).not.toContain('Acme Example signed its first lease');
  });
});
