/**
 * A run the user started and approved has no limit unless he named one.
 *
 * 1. Protects: `reindex`, `enrich` and `doctor --remediate` finish an approved run that costs more than its estimate, and
 *    run a model GBrain knows no price for; a typed `--max-usd` still stops the run; a held page keeps its own amount.
 * 2. Fails when `requireConsent` hands an approved run an amount again (1.5 times the estimate, or $5), or when a
 *    command turns "no amount" back into its own default.
 * 3. consent.test.ts pins the authorization object only; these tests drive the commands against a counting provider stub.
 * 4. No new seam: the embedding and text transport stubs count provider calls.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run as runReindexCli } from '../src/cli/commands/reindex.ts';
import { runEnrich } from '../src/commands/enrich.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests, __setGenerateTextTransportForTests } from '../src/core/ai/gateway.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { unpricedPlan } from '../src/core/unpriced-work.ts';
import { budgetRows, gbrain, makeHeldBrain, seedHeldPage, startFakeEmbeddings, withBrain } from './helpers/held-embedding-fixture.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

const DIMS = 1536;
/** At $0.02 per million tokens one answer costs $1, far above what the page's text suggests. */
const TOKENS_PER_ANSWER = 50_000_000;
const UNPRICED = 'anthropic:claude-unpriced-example';

let engine: PGLiteEngine;
let home: string;
let embedCalls = 0;
let chatCalls = 0;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-no-default-limits-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);
afterAll(async () => {
  await engine.disconnect();
  rmSync(home, { recursive: true, force: true });
});
beforeEach(async () => {
  await resetPgliteState(engine);
  embedCalls = chatCalls = 0;
  configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS, chat_model: UNPRICED, env: { OPENAI_API_KEY: 'sk-test', ANTHROPIC_API_KEY: 'sk-test' } });
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    embedCalls++;
    return { embeddings: values.map(() => Array.from({ length: DIMS }, () => 0.01)), usage: { tokens: TOKENS_PER_ANSWER } };
  }) as never);
  __setGenerateTextTransportForTests((async () => {
    chatCalls++;
    return { content: [{ type: 'text', text: '## Overview\nAlice Example leads design at WidgetCo. [Source: notes/meeting]' }], finishReason: 'stop', usage: { inputTokens: 900, outputTokens: 200 } };
  }) as never);
});
afterEach(() => {
  __setEmbedTransportForTests(null);
  __setGenerateTextTransportForTests(null);
  resetGateway();
  _resetCliExitVerdictForTests();
  process.exitCode = 0;
});

/** One command with its output captured, and the exit code it ends with. */
async function outcome(run: () => Promise<unknown>): Promise<{ result: string; text: string }> {
  _resetCliExitVerdictForTests();
  const { log, error } = console;
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  const exit = process.exit;
  let text = '';
  const take = (chunk: unknown) => { text += `${String(chunk)}\n`; return true; };
  console.log = console.error = (...parts: unknown[]) => { take(parts.join(' ')); };
  process.stdout.write = process.stderr.write = take as typeof process.stdout.write;
  process.exit = ((code?: number) => { throw Object.assign(new Error('exit'), { code: `exit ${code}` }); }) as typeof process.exit;
  try {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, run);
    return { result: `exit ${currentExitCode()}`, text };
  } catch (e) {
    return { result: (e as { code?: string }).code ?? String(e), text };
  } finally {
    console.log = log;
    console.error = error;
    process.stdout.write = out;
    process.stderr.write = err;
    process.exit = exit;
  }
}

describe('an approved run that costs more than its estimate', () => {
  const reindex = (...args: string[]) => outcome(() => runReindexCli(engine, ['--markdown', ...args]));
  const outdated = async () => (await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM pages WHERE chunker_version = 1"))[0]!.n;

  beforeEach(async () => {
    for (const slug of ['notes/one', 'notes/two', 'notes/three']) {
      await importFromContent(engine, slug, `---\ntype: note\ntitle: ${slug}\n---\n# ${slug}\n\nA synthetic paragraph about ${slug}.\n`, { noEmbed: true });
    }
    await engine.executeRaw('UPDATE pages SET chunker_version = 1');
  });

  test('reindex --yes goes to the end and says that no limit is set', async () => {
    const run = await reindex('--yes');
    expect({ result: run.result, embedCalls, outdated: await outdated() }).toEqual({ result: 'exit 0', embedCalls: 3, outdated: 0 });
    expect(run.text).toMatch(/\[consent\] reindex: the estimate is \$0\.\d+, and no limit is set/);
  }, 120_000);

  test('a typed --max-usd still stops it after the first answer', async () => {
    const run = await reindex('--yes', '--max-usd', '0.50');
    expect(run.result).not.toBe('exit 0');
    expect({ embedCalls, outdated: await outdated() > 0 }).toEqual({ embedCalls: 1, outdated: true });
  }, 120_000);
});

describe('a model without a known price', () => {
  const enrich = (...args: string[]) => outcome(() => runEnrich(engine, ['--workers', '1', '--limit', '2', '--model', UNPRICED, ...args]));

  beforeEach(async () => {
    const context = 'Alice Example co-founded WidgetCo in 2025 and leads its product design team. She previously built the finance UI at a large company and presented the new design system at the 2026 summit.';
    await engine.putPage('people/alice-example', { type: 'person' as never, title: 'Alice Example', compiled_truth: 'Stub page.', timeline: '', frontmatter: {} });
    await engine.putPage('notes/meeting', { type: 'note' as never, title: 'Meeting', compiled_truth: `Notes about people/alice-example. ${context}`, timeline: '', frontmatter: {} });
    await engine.addLink('notes/meeting', 'people/alice-example', context);
  });

  test('enrich --yes writes the page', async () => {
    const run = await enrich('--yes');
    expect({ result: run.result, chatCalls }).toEqual({ result: 'exit 0', chatCalls: 1 });
    expect((await engine.getPage('people/alice-example'))!.compiled_truth).toContain('leads design at WidgetCo');
  }, 120_000);

  test('the question says so before the yes, and the run says what it has cost so far', async () => {
    const asked = await enrich('--json');
    expect({ result: asked.result, chatCalls }).toEqual({ result: 'exit 3', chatCalls: 0 });
    expect(asked.text).toContain(`GBrain has no price for ${UNPRICED}, so it can't say what this costs.`);
    expect(asked.text).toContain('"est_usd": null');
    const run = await enrich('--yes');
    expect(run.text).toContain('so far, without 1 call(s) that have no known price. Ctrl-C stops the run.');
  }, 120_000);

  test('a remediation plan that embeds with one says so', async () => {
    configureGateway({ embedding_model: 'openai:text-embedding-unpriced-example', embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'sk-test' } });
    const plan = (job: string) => ({ plan: [{ job }] }) as never;
    expect(await unpricedPlan(engine, plan('embed-catch-up'))).toBe("GBrain has no price for openai:text-embedding-unpriced-example, so it can't say what this costs.");
    expect(await unpricedPlan(engine, plan('extract'))).toBeNull();
  });

  test('a typed --max-usd still refuses it before the first call, because it cannot be counted', async () => {
    const run = await enrich('--yes', '--max-usd', '1');
    expect(chatCalls).toBe(0);
    expect(run.text).toContain('No pricing');
  }, 120_000);
});

test('a held page still gets the amount of its own text, not an open end', async () => {
  const fake = startFakeEmbeddings();
  const brain = await makeHeldBrain('openai:text-embedding-3-large', { OPENAI_API_KEY: ['sk', 'held', 'example'].join('-'), OPENAI_BASE_URL: fake.url });
  try {
    await withBrain(brain, held => seedHeldPage(held, 'archive/day-a', 'default', 3));
    const run = await gbrain(brain, ['embed', '--held', '--source', 'default', '--yes']);
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stderr + run.stdout).toContain('releasing 1 page(s) for about $');
    expect((await budgetRows(brain))[0]).toMatchObject({ state: 'open', embedded: 3, cap_usd: 2 });
  } finally {
    brain.cleanup();
    fake.stop();
  }
}, 120_000);
