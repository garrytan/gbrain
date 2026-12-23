/**
 * GBrain asks before it embeds only above one amount, `sync.cost_gate_min_usd`.
 *
 * 1. Protects: an embedding run at or below the amount starts without a question; above it, or without a price, it asks,
 *    and with nobody there it stops and names the setting. A model change counts: every vector it re-embeds is in the
 *    estimate, so re-embedding a whole brain still asks. `--all`, held pages and other paid steps always ask.
 * 2. Fails when the estimate leaves out what `--stale` really embeds, when an unknown price counts as cheap, or when
 *    "don't ask again" is not saved.
 * 3. consent.test.ts pins the consent matrix without the amount; sync-cost-gate.serial.test.ts pins sync without a terminal.
 * 4. No new seam: the embedding transport stub counts provider calls.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run as runEmbedCli } from '../src/cli/commands/embed.ts';
import { embedOnlyEstimateUsd, remediateConsent, remediateFlags } from '../src/commands/doctor/remediate-consent.ts';
import { runJobs } from '../src/commands/jobs.ts';
import { runOnboard } from '../src/commands/onboard.ts';
import { agentContractCheck } from '../src/commands/doctor/checks/agent-contract.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { ASK_ABOVE_KEY, askAboveFor, askToSpend } from '../src/core/ask-above.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { isConsentRefusal, requireConsent, type ConsentEnv, type ConsentRefusal, type ConsentRequest } from '../src/core/consent.ts';
import { estimateEmbedBackfillUsd } from '../src/core/embed-consent.ts';
import { currentEmbeddingSignature } from '../src/core/embedding.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { jobSpendAuthorization } from '../src/core/minions/spend-authorization.ts';
import { parseSpendAuthorization } from '../src/core/minions/spend-record.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { makeRemediationStep } from '../src/core/remediation-step.ts';
import type { RemediationPlan } from '../src/core/remediation/types.ts';
import { runInlineCostGate } from '../src/core/sync-cost-gate.ts';
import { withEnv } from './helpers/with-env.ts';

const DIMS = 1536;
const CHEAP = 'openai:text-embedding-3-small';

let engine: PGLiteEngine;
let home: string;
let embedCalls = 0;

function useModel(model: string) {
  configureGateway({ embedding_model: model, embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'sk-test' } });
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-ask-above-'));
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
  useModel(CHEAP);
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    embedCalls++;
    return { embeddings: values.map(() => Array.from({ length: DIMS }, () => 0.01)), usage: { tokens: 1 } };
  }) as never);
  await engine.unsetConfig(ASK_ABOVE_KEY);
  await engine.executeRaw('DELETE FROM minion_jobs');
  await engine.executeRaw('DELETE FROM content_chunks');
  await engine.executeRaw('DELETE FROM pages');
  await importFromContent(engine, 'notes/one', '---\ntype: note\ntitle: One\n---\n# One\n\nA synthetic paragraph about a garden.\n', { noEmbed: true });
});
afterEach(() => {
  __setEmbedTransportForTests(null);
  resetGateway();
  _resetCliExitVerdictForTests();
  process.exitCode = 0;
});

/** One command with nobody at the terminal: the exit code it ends with and everything it printed. */
async function outcome(run: () => Promise<unknown>): Promise<{ exit: string; text: string }> {
  _resetCliExitVerdictForTests();
  const { log, error } = console;
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  const exit = process.exit;
  let text = '';
  const take = (chunk: unknown) => { text += `${String(chunk)}\n`; return true; };
  console.log = console.error = (...parts: unknown[]) => { take(parts.join(' ')); };
  process.stdout.write = process.stderr.write = take as typeof process.stdout.write;
  process.exit = ((code?: number) => { throw Object.assign(new Error('exit'), { exitCode: code }); }) as typeof process.exit;
  try {
    await withEnv({ GBRAIN_HOME: home, GBRAIN_NON_INTERACTIVE: '1', DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, run);
    return { exit: String(currentExitCode()), text };
  } catch (e) {
    const code = (e as { exitCode?: number }).exitCode;
    if (code === undefined) throw e;
    return { exit: String(code), text };
  } finally {
    console.log = log;
    console.error = error;
    process.stdout.write = out;
    process.stderr.write = err;
    process.exit = exit;
  }
}
const embed = (...args: string[]) => outcome(() => runEmbedCli(engine, args, { SELECTED_CONFIG_BY_ENGINE: new WeakMap() } as never));
const onboard = (...args: string[]) => outcome(() => runOnboard(engine, args));

/** Below what re-embedding the page of `embeddedWithOldModel` costs. */
const TINY_USD = 0.0005;

/** The page as a brain that was embedded with another model has it: 200,000 characters whose vectors are now stale. */
async function embeddedWithOldModel() {
  await engine.setConfig(ASK_ABOVE_KEY, String(TINY_USD));
  await engine.executeRaw(`UPDATE content_chunks SET chunk_text = repeat('a ', 100000), model = 'openai:old-model', embedding = ('[' || array_to_string(array_fill(0.01, ARRAY[${DIMS}]), ',') || ']')::vector`);
  await engine.executeRaw(`UPDATE pages SET embedding_signature = 'openai:old-model:${DIMS}'`);
}

const paid = (est_usd: number | null, over: Partial<ConsentRequest> = {}): ConsentRequest => ({
  command: 'demo', effects: ['paid'], actor: 'agent', what: 'Demo', why: 'Demo.', risk: 'Demo.', user_message: 'Run it?', argv: ['gbrain', 'demo'], args: [], est_usd, ...over,
});
const env = async (over: ConsentEnv = {}): Promise<ConsentEnv> => ({ interactive: false, preapprovals: {}, note: () => {}, askAbove: await askAboveFor(engine), ...over });
const ask = async (req: ConsentRequest, over?: ConsentEnv) => requireConsent(req, await env(over)).then(a => a.via as string, (e: unknown) => {
  if (!isConsentRefusal(e)) throw e;
  return 'asks';
});

describe('the amount', () => {
  test('$0.50 by default: at the amount a run starts, above it or without a price it asks', async () => {
    expect([await ask(paid(0.5)), await ask(paid(0.51)), await ask(paid(null))]).toEqual(['below_ask_amount', 'asks', 'asks']);
    await engine.setConfig(ASK_ABOVE_KEY, '3');
    expect([await ask(paid(3)), await ask(paid(3.01))]).toEqual(['below_ask_amount', 'asks']);
  });

  test('0 asks for every paid run, off never asks', async () => {
    await engine.setConfig(ASK_ABOVE_KEY, '0');
    expect([await ask(paid(0.01)), await ask(paid(null))]).toEqual(['asks', 'asks']);
    await engine.setConfig(ASK_ABOVE_KEY, 'off');
    expect([await ask(paid(900)), await ask(paid(null))]).toEqual(['below_ask_amount', 'below_ask_amount']);
  });

  test('a setting that cannot be read asks', async () => {
    const broken = await askAboveFor({ getConfig: async () => { throw new Error('down'); }, setConfig: async () => {} });
    expect(await ask(paid(0.01), { askAbove: broken })).toBe('asks');
  });

  test('it never approves deleting, an amount GBrain cannot read, or a command that did not opt in', async () => {
    await engine.setConfig(ASK_ABOVE_KEY, 'off');
    expect(await ask(paid(0.01, { effects: ['paid', 'destructive'], plan_hash: 'ph_1' }))).toBe('asks');
    expect(await ask(paid(0.01, { args: ['--max-usd', '1,50'] }))).toBe('asks');
    expect(await ask(paid(0.01), { askAbove: undefined })).toBe('asks');
  });

  test('a queued job stores no approval a gbrain without this amount would refuse to run', async () => {
    const auth = await requireConsent(paid(0.1), await env());
    const record = jobSpendAuthorization(auth, { command: 'embed', of: 1 });
    expect(record).not.toHaveProperty('via');
    expect(parseSpendAuthorization(JSON.stringify(record))).toMatchObject({ kind: 'authorized', cap_usd: null, uncapped: true });
  });
});

describe('the question', () => {
  const answer = (text: string | null, prompts: string[] = []): ConsentEnv => ({ interactive: true, readLine: async ({ prompt }) => {
    prompts.push(prompt);
    return text === null ? { kind: 'timeout' } : { kind: 'line', text };
  } });

  test('offers "don\'t ask again" and saves it only on that answer', async () => {
    const prompts: string[] = [];
    expect(await ask(paid(4), answer('y', prompts))).toBe('tty_prompt');
    expect(prompts[0]).toContain("[y/N, a = yes and don't ask again]");
    expect(await ask(paid(4), answer('n'))).toBe('asks');
    expect(await ask(paid(4), answer(null))).toBe('asks');
    expect(await engine.getConfig(ASK_ABOVE_KEY)).toBeNull();
    expect(await ask(paid(4), answer('a'))).toBe('tty_prompt');
    expect(await engine.getConfig(ASK_ABOVE_KEY)).toBe('off');
    expect(await ask(paid(4))).toBe('below_ask_amount');
  });

  test('a command that always asks does not offer it, and "a" is no yes there', async () => {
    const prompts: string[] = [];
    expect(await ask(paid(4), { ...answer('a', prompts), askAbove: undefined })).toBe('asks');
    expect(prompts[0]).toEndWith('[y/N] ');
  });

  test('a choice that cannot be saved still runs this time and says so', async () => {
    const notes: string[] = [];
    const stopAsking = async () => { throw new Error('read-only brain'); };
    expect(await askToSpend('Proceed?', { stopAsking, readLine: async () => ({ kind: 'line', text: 'a' }), note: l => notes.push(l) })).toBe('yes');
    expect(notes.join()).toContain('read-only brain');
  });

  test('with nobody there the refusal names the setting and how to stop the questions', async () => {
    const refusal = await requireConsent(paid(4), await env()).then(() => null, (e: ConsentRefusal) => e);
    expect(refusal?.consent.message).toContain('above $0.50');
    expect(refusal?.consent.message).toContain(ASK_ABOVE_KEY);
    expect(refusal?.consent.suggestion).toContain(`gbrain config set ${ASK_ABOVE_KEY} off`);
  });

  test('gbrain sync asks the same way', async () => {
    await engine.setConfig(ASK_ABOVE_KEY, '0');
    const tty = [process.stdin.isTTY, process.stdout.isTTY];
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-ask-above-sync-'));
    await Bun.write(join(dir, 'a.md'), '# A\n\nSome text to embed.\n');
    const gate = async (text: string | null) => {
      let action = '';
      const { text: printed } = await outcome(async () => {
        process.stdin.isTTY = process.stdout.isTTY = true;
        action = (await runInlineCostGate(engine, {
          sources: [{ local_path: dir, config: {}, last_commit: null, chunker_version: null }], mode: 'inline', dryRun: false, jsonOut: false, yesFlag: false, full: false,
          label: 'sync', workerSurface: { status: 'no_worker_surface' } as never, autoSubmitEnabled: true, readLine: answer(text).readLine,
        })).action;
      });
      return { action, printed };
    };
    try {
      expect((await gate('n')).action).toBe('stop');
      const silent = await gate(null);
      expect(silent.action).toBe('stop');
      expect(silent.printed).toContain(`gbrain config set ${ASK_ABOVE_KEY} off`);
      expect((await gate('a')).action).toBe('proceed');
      expect(await engine.getConfig(ASK_ABOVE_KEY)).toBe('off');
    } finally {
      [process.stdin.isTTY, process.stdout.isTTY] = tty as [boolean, boolean];
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('gbrain embed', () => {
  test('a small backlog is embedded without a question', async () => {
    const r = await embed('--stale');
    expect(r.exit).toBe('0');
    expect(embedCalls).toBeGreaterThan(0);
  });

  test('a model change asks when re-embedding everything costs more, though no vector is missing', async () => {
    await embeddedWithOldModel();
    expect(await estimateEmbedBackfillUsd(engine, {})).toBeGreaterThan(TINY_USD);
    const r = await embed('--stale');
    expect(r.exit).toBe('3');
    expect(r.text).toContain(ASK_ABOVE_KEY);
    expect(embedCalls).toBe(0);
  }, 60_000);

  test('the estimate counts what --stale embeds: no held page, no embed_skip page, unstamped pages only when asked for', async () => {
    await embeddedWithOldModel();
    await engine.executeRaw(`UPDATE pages SET embedding_signature = NULL`);
    expect(await estimateEmbedBackfillUsd(engine, {})).toBe(0);
    expect(await estimateEmbedBackfillUsd(engine, { includeNullSignature: true })).toBeGreaterThan(TINY_USD);
    await engine.executeRaw(`UPDATE pages SET frontmatter = '{"embed_skip":true}'::jsonb`);
    expect(await estimateEmbedBackfillUsd(engine, { includeNullSignature: true })).toBe(0);
    await engine.executeRaw(`UPDATE pages SET frontmatter = '{}'::jsonb, embedding_signature = $1`, [currentEmbeddingSignature()]);
    expect(await estimateEmbedBackfillUsd(engine, {})).toBe(0);
  }, 60_000);

  test('--all and --held always ask, also when the setting is off', async () => {
    await engine.setConfig(ASK_ABOVE_KEY, 'off');
    for (const args of [['--all'], ['--held']]) {
      const r = await embed(...args);
      expect({ args, exit: r.exit }).toEqual({ args, exit: '3' });
      expect(r.text).not.toContain(ASK_ABOVE_KEY);
    }
    expect(embedCalls).toBe(0);
  });

  test('jobs submit embed follows the amount, and "all" asks however it is written', async () => {
    const submit = (params: string) => outcome(() => runJobs(engine, ['submit', 'embed', '--follow', '--params', params]));
    const jobs = async () => (await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM minion_jobs WHERE name = 'embed'"))[0]!.n;
    expect((await submit('{"all":1}')).exit).toBe('3');
    expect(await jobs()).toBe(0);
    expect(await submit('{"stale":true}')).toMatchObject({ exit: '0' });
    expect(await jobs()).toBe(1);
  });
});

describe('doctor --remediate and onboard --auto', () => {
  const step = (job: string, usd = 0) => makeRemediationStep({ id: `x.${job}`, job, params: {}, severity: 'medium', est_seconds: 1, est_usd_cost: usd, rationale: 'synthetic', status: 'remediable' });
  const plan = (...steps: ReturnType<typeof step>[]) => ({
    brain_score_current: 50, est_total_seconds: 1, est_total_usd_cost: steps.reduce((sum, s) => sum + (s.est_usd_cost ?? 0), 0), plan: steps.map((s, i) => ({ step: i + 1, ...s })),
  }) as unknown as RemediationPlan;

  test('only embedding counts as cheap work; any other paid step asks', async () => {
    expect(await embedOnlyEstimateUsd(engine, plan(step('embed', 0.02), step('backlinks')))).toBe(0.02);
    expect(await embedOnlyEstimateUsd(engine, plan(step('extract-ner')))).toBe(0);
    expect(await embedOnlyEstimateUsd(engine, plan(step('embed', 0.02), step('extract-takes-from-pages', 5)))).toBe(0.02);
    for (const other of [step('extract-conversation-facts', 5), step('autopilot-cycle'), step('unknown-job', 0.01)]) {
      expect(await embedOnlyEstimateUsd(engine, plan(step('embed', 0.02), other))).toBeUndefined();
    }
  });

  test('the step\'s own estimate is not trusted: a model change or a model without a price asks', async () => {
    await embeddedWithOldModel();
    expect(await embedOnlyEstimateUsd(engine, plan(step('embed-catch-up', 0.01)))).toBeGreaterThan(TINY_USD);
    useModel('openai:model-nobody-priced');
    expect(await embedOnlyEstimateUsd(engine, plan(step('embed', 0)))).toBeNull();
  }, 60_000);

  test('doctor --remediate: a small embedding plan runs, repairs and a resumed run still ask', async () => {
    const via = async (...args: string[]) => {
      let auth: Awaited<ReturnType<typeof remediateConsent>> = null;
      await outcome(async () => { auth = await remediateConsent(engine, ['--remediate', ...args], remediateFlags(args), plan(step('embed', 0.02))); });
      return (auth as { via?: string } | null)?.via ?? 'asks';
    };
    expect([await via(), await via('--include-repairs'), await via('--resume')]).toEqual(['below_ask_amount', 'asks', 'asks']);
    await engine.setConfig(ASK_ABOVE_KEY, '0');
    expect(await via()).toBe('asks');
  });

  test('onboard --auto starts for a small backlog and stops for a large one, naming the setting', async () => {
    const small = await onboard('--auto', '--target-score', '0');
    expect(small.text).toContain('[onboard] running the plan');
    expect(small.exit).toBe('0');
    expect(await engine.executeRaw('SELECT name, status FROM minion_jobs ORDER BY id')).toContainEqual({ name: 'embed-catch-up', status: 'completed' });
    await embeddedWithOldModel();
    await engine.executeRaw('UPDATE content_chunks SET embedding = NULL');
    embedCalls = 0;
    const large = await onboard('--auto', '--target-score', '0');
    expect(large.exit).toBe('2');
    expect(large.text).toContain(`gbrain config set ${ASK_ABOVE_KEY} off`);
    expect(embedCalls).toBe(0);
  }, 120_000);
});

test('doctor does not report a paid run that stopped to ask, and still reports a refused install', () => {
  const ts = new Date().toISOString();
  const refused = (effects: ['paid'] | ['persistent_install'] | ['paid', 'destructive']) => ({ ts, command: 'embed', transport: 'cli' as const, code: 'confirmation_required', effects, outcome: 'refused' as const });
  expect(agentContractCheck([refused(['paid'])])).toMatchObject({ status: 'ok', details: { consent_refused: 0 } });
  for (const effects of [['persistent_install'], ['paid', 'destructive']] as const) {
    expect(agentContractCheck([refused(effects as never)])).toMatchObject({ status: 'warn', details: { consent_refused: 1 } });
  }
});
