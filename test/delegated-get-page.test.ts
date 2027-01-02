/** Owner-delegated get uses the same page and edition boundaries as a direct CLI read. */
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test';
import { runDelegatedCliOperation } from '../src/commands/persistence-delegate.ts';
import { formatResult } from '../src/cli/main.ts';
import * as cli from '../src/core/cli-force-exit.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import * as client from '../src/core/persistence/local-client.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importSegmented } from './helpers/segmented-privacy-fixture.ts';

const slug = 'policies/returns';
const body = Array.from({ length: 12_000 }, (_, i) => `Clause ${i}. ${'Return items in the original packaging. '.repeat(2)}`).join('\n').trimEnd();
let engine: PGLiteEngine;
const priorExit = process.exitCode;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await importSegmented(engine, slug, `---\ntitle: Returns\ntype: note\nvalid_from: '2025-01-01'\n---\n\n${body}\n`);
}, 120_000);
afterAll(async () => { await engine.disconnect(); });
afterEach(() => {
  cli._resetCliExitVerdictForTests();
  process.exitCode = priorExit;
});

async function read(params: Record<string, unknown>, room?: string) {
  cli._resetCliExitVerdictForTests();
  const chunks: string[] = [];
  const emitted: string[] = [];
  const output = spyOn(cli, 'writeStdoutFinal').mockImplementation(async s => { chunks.push(s); });
  // Exercise the CLI at the transport boundary. Each window is answered by get_page on the same brain.
  const owner = spyOn(client, 'maybeDelegateLocalOperation').mockImplementation(async (op, p) => {
    const ctx: OperationContext = { engine, remote: false, config: { engine: 'pglite' }, sourceId: 'default',
      logger: { info() {}, warn() {}, error() {} }, dryRun: false };
    return { handled: true, result: await operationsByName[op]!.handler(ctx, p), meta: { retrieval: {} } };
  });
  try {
    const handled = await runDelegatedCliOperation('get_page', { slug, ...params }, null,
      { room, emitResponseMeta: key => emitted.push(key) }, formatResult);
    expect(handled).toBe(true);
    const windows = owner.mock.calls.filter(([, p]) => p.body === 'window');
    return { stdout: chunks.join(''), exit: cli.currentExitCode(), emitted,
      windowSources: windows.map(([, p]) => p.source_id), windowGuards: windows.map(([, , , o]) => (o as any)?.refuseEnvMismatch) };
  } finally {
    owner.mockRestore();
    output.mockRestore();
  }
}

test('a whole segmented page reaches stdout in text and JSON', async () => {
  const text = await read({});
  expect(text.exit).toBe(0);
  expect(text.stdout.includes(body)).toBe(true);
  const json = await read({ json: true });
  expect(json.exit).toBe(0);
  const { content, ...metadata } = JSON.parse(json.stdout);
  expect(content === text.stdout).toBe(true);
  expect(json.windowSources.length).toBeGreaterThan(1);
  expect(new Set(json.windowSources)).toEqual(new Set(['default']));
  expect(new Set(json.windowGuards)).toEqual(new Set([true]));
  expect(metadata).toEqual({ slug, revision: expect.any(String), windows: json.windowSources.length });
}, 120_000);

test('an in-force edition prints through its last window', async () => {
  const edition = await read({ as_of: '2025-06-01' });
  expect(edition.exit).toBe(0);
  expect(edition.stdout.includes(body)).toBe(true);
}, 120_000);

test('an edition outside its valid dates keeps exit 15, including with room diagnostics', async () => {
  for (const room of [undefined, 'public']) {
    const edition = await read({ as_of: '2024-12-01', json: true }, room);
    expect(edition.exit).toBe(15);
    expect(JSON.parse(edition.stdout).valid_time.status).toBe('not_yet_in_force');
  }
});

test('an explicit full-body request still receives the segmented-body refusal', async () => {
  const full = await read({ body: 'full', json: true });
  expect(full.exit).toBe(1);
  expect(JSON.parse(full.stdout).code).toBe('page_body_segmented');
});
