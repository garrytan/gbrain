/**
 * A paid command asks first, and a plain yes is enough: the user does not have to invent an amount.
 *
 * 1. Protects: a cost cap GBrain cannot read (`1,50`, `$1`, `0`, nothing) refuses before anything is sent instead of
 *    being replaced by a larger one (gbrain#13605); a standing per-run preapproval covers only a known estimate;
 *    `onboard --auto` and MCP `run_onboard` accept a yes, and `run_onboard` runs under the plan's own amount.
 * 2. Fails when `parseConsentFlags` reads a bad amount as "no cap given", when `coverEffect` approves an unknown
 *    cost, or when a yes counts the manual-only steps that never run.
 * 3. consent.test.ts pins the consent matrix with readable amounts only; cap-flag.test.ts pins the commands that
 *    parse their own cap flag.
 * 4. No new seam: the embedding transport stub counts provider calls.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run as runEmbedCli } from '../src/cli/commands/embed.ts';
import { run as runReindexCli } from '../src/cli/commands/reindex.ts';
import { remediateConsent, remediateFlags } from '../src/commands/doctor/remediate-consent.ts';
import { parseFlags } from '../src/commands/eval-suspected-contradictions.ts';
import { runOnboard } from '../src/commands/onboard.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { isConsentRefusal, parseConsentFlags, requireConsent, type ConsentEnv, type ConsentRequest } from '../src/core/consent.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { approvedRunCapUsd } from '../src/core/remediation/index.ts';
import { withEnv } from './helpers/with-env.ts';

const DIMS = 1536;
/** `bash.50` is what bash passes for an unquoted `$0.50`; an unquoted `$5` passes nothing. */
const UNREADABLE = [['--max-usd', '1,50'], ['--max-usd', '$1'], ['--max-usd', 'bash.50'], ['--max-usd', '0'], ['--max-usd=1,50'], ['--max-usd']];

let engine: PGLiteEngine;
let home: string;
let embedCalls = 0;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-ask-first-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);
afterAll(async () => {
  await engine.disconnect();
  rmSync(home, { recursive: true, force: true });
});

beforeEach(async () => {
  _resetCliExitVerdictForTests();
  embedCalls = 0;
  configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'sk-test' } });
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    embedCalls++;
    return { embeddings: values.map(() => Array.from({ length: DIMS }, () => 0.01)), usage: { tokens: 1 } };
  }) as never);
  await engine.executeRaw('DELETE FROM content_chunks');
  await engine.executeRaw('DELETE FROM pages');
  for (const slug of ['notes/one', 'notes/two']) {
    await importFromContent(engine, slug, `---\ntype: note\ntitle: ${slug}\n---\n# ${slug}\n\nA synthetic paragraph about ${slug}.\n`, { noEmbed: true });
  }
  await engine.executeRaw('UPDATE pages SET chunker_version = 1');
});
afterEach(() => {
  __setEmbedTransportForTests(null);
  resetGateway();
  _resetCliExitVerdictForTests();
  process.exitCode = 0;
});

/** One command with its output captured: the exit code it ends with, or the code of the error it throws. */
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

const reindex = async (...args: string[]) => (await outcome(() => runReindexCli(engine, ['--markdown', ...args]))).result;
const embed = async (...args: string[]) => (await outcome(() => runEmbedCli(engine, ['--stale', ...args], { SELECTED_CONFIG_BY_ENGINE: new WeakMap() } as never))).result;

const paid = (args: string[], over: Partial<ConsentRequest> = {}): ConsentRequest => ({
  command: 'demo', effects: ['paid'], actor: 'agent', what: 'Demo', why: 'Demo.', risk: 'Demo.', user_message: 'Run it?',
  argv: ['gbrain', 'demo'], est_usd: 20, args, ...over,
});
const quiet: ConsentEnv = { interactive: false, preapprovals: {}, note: () => {} };
const refusal = (req: ConsentRequest, env: ConsentEnv = quiet) => requireConsent(req, env).then(() => null, (e: Error & { code?: string }) => e);

describe('a cost cap GBrain cannot read', () => {
  test('reindex and embed --stale stop before the provider is called', async () => {
    for (const flag of UNREADABLE) {
      expect({ flag, reindex: await reindex('--yes', ...flag), embed: await embed('--yes', ...flag) }).toEqual({ flag, reindex: 'exit 2', embed: 'invalid_params' });
    }
    expect(embedCalls).toBe(0);
  }, 120_000);

  test('the refusal quotes the value and comes before the question at a terminal', async () => {
    let asked = 0;
    const terminal: ConsentEnv = { ...quiet, interactive: true, readLine: async () => { asked++; return { kind: 'line', text: 'y' }; } };
    const refused = await refusal(paid(['--max-usd', '1,50']), terminal);
    expect(refused?.code).toBe('invalid_params');
    expect(refused?.message).toContain("--max-usd must be an amount in USD above 0; got '1,50'. Nothing ran.");
    expect(asked).toBe(0);
    expect((await refusal(paid(['--max-cost', '$1']), { ...quiet, getConfig: async () => 'tokenmax' }))?.code).toBe('invalid_params');
  });

  test('a run nobody approved still gets the consent payload', async () => {
    expect(isConsentRefusal(await refusal(paid(['--max-usd', '1,50'])))).toBe(true);
  });

  test('doctor --remediate --max-usd 0 still runs the free steps, and only 0 does', async () => {
    const consent = (...args: string[]) => remediateConsent(engine, ['--remediate', '--yes', ...args], remediateFlags(args), null);
    expect(await consent('--max-usd', '0')).toMatchObject({ via: 'yes' });
    expect((await consent('--max-usd', '1,50').then(() => null, (e: { code?: string }) => e))?.code).toBe('invalid_params');
  });

  test('eval suspected-contradictions refuses a budget or a limit that is no number', () => {
    for (const args of [['--budget-usd', '$5'], ['--budget-usd', '2,50'], ['--limit', 'ten']]) expect(() => parseFlags(args)).toThrow(args[0]);
    expect(parseFlags(['--budget-usd', '2.5', '--limit', '10'])).toMatchObject({ budgetUsd: 2.5, budgetUsdExplicit: true, limit: 10 });
  });

  test('a readable amount is the limit; no amount and an off word mean no limit', async () => {
    expect(await requireConsent(paid(['--yes', '--max-usd', '1.50']), quiet)).toMatchObject({ cap_usd: 1.5, cap_source: 'user' });
    for (const args of [['--yes'], ['--yes', '--max-usd', 'off']]) {
      expect(await requireConsent(paid(args), quiet)).toMatchObject({ cap_usd: null, cap_source: null });
    }
    expect(await reindex('--yes', '--max-usd', '1.50')).toBe('exit 0');
    expect(embedCalls).toBeGreaterThan(0);
  }, 120_000);
});

test('every cap flag is read: a second one that is no amount, or an amount beside off, is refused', () => {
  const caps = (...args: string[]) => { const { maxUsd, unreadableCap } = parseConsentFlags(args); return { maxUsd, value: unreadableCap?.value ?? null }; };
  expect(caps('--yes', '--max-usd', 'off', '--max-usd', '0')).toEqual({ maxUsd: null, value: 'off and 0' });
  expect(caps('--max-usd', '5', '--max-cost=1,50')).toEqual({ maxUsd: null, value: '5 and 1,50' });
  expect(caps('--max-usd', '5', '--max-usd', 'off')).toEqual({ maxUsd: null, value: '5 and off' });
  expect(caps('--max-usd', '5', '--max-usd')).toEqual({ maxUsd: null, value: '5 and nothing' });
  expect(caps('--max-usd', 'off', '--max-cost', 'off')).toEqual({ maxUsd: null, value: null });
  expect(caps('--max-usd', '5', '--max-usd', '2')).toEqual({ maxUsd: 5, value: null });
  expect(caps('--max-usd', 'off', '--', '--max-usd', '0')).toEqual({ maxUsd: null, value: null });
});

test('a standing per-run approval asks when the cost is unknown', async () => {
  const env: ConsentEnv = { ...quiet, preapprovals: { paid: { max_usd_per_run: 5 } } };
  expect(isConsentRefusal(await refusal(paid([], { est_usd: null }), env))).toBe(true);
  expect(isConsentRefusal(await refusal(paid([], { est_usd: undefined }), env))).toBe(true);
  expect(await requireConsent(paid([], { est_usd: 5 }), env)).toMatchObject({ via: 'preapproval', cap_usd: 5 });
});

describe('gbrain onboard --auto and MCP run_onboard', () => {
  // An empty brain plans no job, so no worker is needed.
  beforeEach(async () => { await engine.executeRaw('DELETE FROM pages'); });
  const onboard = (...args: string[]) => outcome(() => runOnboard(engine, ['--auto', '--target-score', '0', '--json', ...args]));
  const jobs = async () => (await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM minion_jobs'))[0]!.n;
  const op = operations.find(o => o.name === 'run_onboard')!;
  const ctx = () => ({ engine, config: {} as never, logger: console as never, dryRun: false, remote: true, auth: { scopes: ['admin'] } as never }) as unknown as OperationContext;

  test('a yes is enough: on the command line it has no limit, over MCP it prints what it may spend', async () => {
    const run = await onboard('--yes');
    expect(run.result).toBe('exit 0');
    expect(run.text).toMatch(/--yes: running the plan, estimated at \$\d+\.\d{2}\. No limit is set\./);
    expect(await op.handler(ctx(), { mode: 'auto', target_score: 0, yes: true })).toMatchObject({ approved_max_usd: 0.25 });
  }, 120_000);

  /** With a page to embed and an ask amount of 0 the plan has something to ask about. */
  const somethingToAsk = async () => {
    await importFromContent(engine, 'notes/ask', '---\ntype: note\ntitle: Ask\n---\n# Ask\n\nA synthetic paragraph.\n', { noEmbed: true });
    await engine.setConfig('sync.cost_gate_min_usd', '0');
  };
  afterEach(async () => { await engine.unsetConfig('sync.cost_gate_min_usd'); });

  test('without a yes or an amount nothing starts, and the refusal names both', async () => {
    await somethingToAsk();
    const before = await jobs();
    const run = await onboard();
    expect(run.result).toBe('exit 2');
    expect(run.text).toContain('gbrain onboard --auto --yes');
    expect(run.text).toContain('gbrain onboard --auto --max-usd 5');
    expect((await onboard('--yes', '--max-usd', '1,50')).result).toBe('exit 2');
    for (const p of [{}, { yes: false }, { yes: 'true' }]) await expect(op.handler(ctx(), { mode: 'auto', target_score: 0, ...p })).rejects.toMatchObject({ code: 'invalid_params' });
    expect(await jobs()).toBe(before);
  }, 120_000);

  test('a --yes after -- is no yes, and a mode run_onboard does not know starts nothing', async () => {
    await somethingToAsk();
    const before = await jobs();
    expect((await onboard('--', '--yes')).result).toBe('exit 2');
    for (const mode of ['check ', 'Auto', 'preview', 1]) await expect(op.handler(ctx(), { mode, target_score: 0, yes: true })).rejects.toMatchObject({ code: 'invalid_params' });
    expect(op.params.mode).toMatchObject({ enum: ['check', 'auto', 'auto-with-prompt'] });
    expect(await jobs()).toBe(before);
  }, 120_000);

  test('the amount leaves out steps that never run by themselves', () => {
    const step = (job: string, est_usd_cost: number) => ({ job, est_usd_cost }) as never;
    expect(approvedRunCapUsd({ plan: [step('embed-backfill', 2), step('extract-takes-from-pages', 5)] })).toBe(3);
  });
});
