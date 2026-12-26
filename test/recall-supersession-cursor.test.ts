import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { runRecall } from '../src/commands/recall.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { writeCursor } from '../src/core/recall-cursor-state.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { emptyHome, withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let home: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  home = emptyHome();
  await resetPgliteState(engine);
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

async function recall(...args: string[]): Promise<string[]> {
  const write = process.stdout.write;
  let output = '';
  process.stdout.write = (chunk: string | Uint8Array) => {
    output += chunk.toString();
    return true;
  };
  try {
    await runRecall(engine, ['--since-last-run', ...args, '--json']);
  } finally {
    process.stdout.write = write;
  }
  return (JSON.parse(output).facts as { fact: string }[]).map(row => row.fact);
}

async function supersede(at: Date) {
  const fact = { entity_slug: 'projects/example', source: 'unit' };
  const scope = { source_id: 'default' };
  const old = await engine.insertFact({ ...fact, fact: 'draft' }, scope);
  const current = await engine.insertFact({ ...fact, fact: 'approved' }, scope);
  await engine.executeRaw('UPDATE facts SET created_at = $1 WHERE id IN ($2, $3)', [at, old.id, current.id]);
  await engine.expireFact(old.id, { supersededBy: current.id, at });
}

test('the briefing reads supersessions and new facts once each from an existing checkpoint', async () => {
  await withEnv({ GBRAIN_HOME: home }, async () => {
    const day = 86_400_000;
    const start = new Date(Date.now() - 3 * day);
    writeCursor('default', start, 'briefing');
    await supersede(new Date(start.getTime() + day));

    expect(await recall('--supersessions', '--pending', '--rollup')).toEqual(['draft']);
    expect(await recall()).toEqual(['approved']);
    expect(await recall('--supersessions')).toEqual([]);
    expect(await recall()).toEqual([]);
  });
});

test('reading new facts first leaves recent supersessions available', async () => {
  await withEnv({ GBRAIN_HOME: home }, async () => {
    await supersede(new Date(Date.now() - 60_000));
    expect(await recall()).toEqual(['approved']);
    expect(await recall('--supersessions')).toEqual(['draft']);
    expect(await recall('--supersessions')).toEqual([]);
  });
});
