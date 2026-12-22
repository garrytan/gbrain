import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runEvalWhoknows, type EvalWhoknowsReport } from '../src/commands/eval-whoknows.ts';
import { runWhoknows, type WhoknowsResult } from '../src/commands/whoknows.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { find_experts } from '../src/core/ops/insights.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withEnv } from './helpers/with-env.ts';

const topic = 'ceramic glazing';
let engine: PGLiteEngine;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'whoknows-federated-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  for (const id of ['default', 'shared', 'isolated']) {
    if (id !== 'default') {
      await engine.insertSource({ id, name: id, local_path: null, config: { federated: id === 'shared' } });
    }
    const body = `---\ntype: person\ntitle: ${id} specialist\n---\n\nSpecializes in ceramic glazing.`;
    await importFromContent(engine, `people/${id}-specialist`, body, { sourceId: id, noEmbed: true });
  }
  writeFileSync(join(dir, 'fixture.jsonl'), JSON.stringify({ query: topic, expected_top_3_slugs: ['people/shared-specialist'] }));
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(dir, { recursive: true, force: true });
});

async function jsonOutput<T>(run: () => Promise<unknown>, source?: string): Promise<T> {
  const log = spyOn(console, 'log').mockImplementation(() => {});
  try {
    await withEnv({ GBRAIN_HOME: join(dir, 'home'), GBRAIN_SOURCE: source }, run);
    return JSON.parse(log.mock.calls.map(args => args.join(' ')).join('\n'));
  } finally {
    log.mockRestore();
  }
}

const sources = (rows: WhoknowsResult[]) => rows.map(row => row.source_id).sort();

test('whoknows spans federated sources unless a source was selected', async () => {
  const run = () => runWhoknows(engine, [topic, '--json']);
  expect(sources(await jsonOutput<WhoknowsResult[]>(run))).toEqual(['default', 'shared']);
  expect(sources(await jsonOutput<WhoknowsResult[]>(run, 'default'))).toEqual(['default']);
  expect(sources(await jsonOutput<WhoknowsResult[]>(run, 'shared'))).toEqual(['shared']);
});

test('eval grades the same federated candidates as whoknows', async () => {
  const report = await jsonOutput<EvalWhoknowsReport>(() => runEvalWhoknows(engine, [join(dir, 'fixture.jsonl'), '--skip-replay', '--json']));
  expect(report.quality.rows[0]!.actual_top_3.sort()).toEqual(['people/default-specialist', 'people/shared-specialist']);
});

test('only an unqualified local find_experts call uses the federated default', async () => {
  const ctx = {
    engine, config: { engine: 'pglite' as const }, dryRun: false, logger: console,
    sourceId: 'default', localFederatedSourceIds: ['default', 'shared'],
  };
  const search = async (remote: boolean, source_ids?: string[]) =>
    sources(await find_experts.handler({ ...ctx, remote }, { topic, source_ids }) as WhoknowsResult[]);
  expect(await search(true)).toEqual(['default']);
  expect(await search(false, ['shared'])).toEqual(['shared']);
  expect(await search(false)).toEqual(['default', 'shared']);
});
