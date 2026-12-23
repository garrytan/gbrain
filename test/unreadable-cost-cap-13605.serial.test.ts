/**
 * #13605: a spending cap gbrain could not read (`1,50`, `$1`, `0`, no value)
 * counted as "no cap given", so `--yes` ran under 1.5 times the estimate.
 * Protects: a paid command stops before its first provider call, and a cap
 * that can be read is the cap.
 * Serial: configures the AI gateway and patches console for the whole file.
 * Seams: __setEmbedTransportForTests counts the provider calls.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CliDispatchContext } from '../src/cli/command-table.ts';
import { run as runEmbedCli } from '../src/cli/commands/embed.ts';
import { run as runReindexCli } from '../src/cli/commands/reindex.ts';
import { parseFlags as parseContradictionFlags } from '../src/commands/eval-suspected-contradictions.ts';
import { runEvalCrossModal } from '../src/commands/eval-cross-modal.ts';
import { runFeatures } from '../src/commands/features.ts';
import { remediateConsent, remediateFlags } from '../src/commands/doctor/remediate-consent.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { isConsentRefusal, requireConsent, type ConsentRequest } from '../src/core/consent.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

const UNREADABLE = [['--max-usd', '1,50'], ['--max-usd=1,50'], ['--max-usd', '$1'], ['--max-usd', '-1'], ['--max-usd', '0'], ['--max-usd', ''], ['--max-usd'], ['--max-cost', 'two'], ['--max-usd', '1', '--max-cost', '5']];
const DIMS = 1536;
let engine: PGLiteEngine;
let home: string;
let calls = 0;
const ctx = { SELECTED_CONFIG_BY_ENGINE: new Map() } as unknown as CliDispatchContext;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-unreadable-cap-'));
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'sk-test-fake' } });
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    calls++;
    return { embeddings: values.map(() => new Array(DIMS).fill(0.001)), usage: { tokens: 1 } };
  }) as never);
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
afterAll(async () => { __setEmbedTransportForTests(null); resetGateway(); await engine.disconnect(); rmSync(home, { recursive: true, force: true }); });
beforeEach(async () => {
  calls = 0;
  await resetPgliteState(engine);
  for (const slug of ['notes/a', 'notes/b']) await importFromContent(engine, slug, `---\ntitle: ${slug}\ntype: note\n---\n\nA short synthetic note, ${slug}.\n`, { noEmbed: true });
  await engine.executeRaw('UPDATE pages SET chunker_version = 1');
});

/** The exit code a command ends with, or the code of the error the CLI would render. */
async function outcome(run: () => Promise<unknown>): Promise<number | string> {
  const saved = { log: console.log, error: console.error };
  const write = { out: process.stdout.write, err: process.stderr.write };
  console.log = console.error = () => {};
  process.stdout.write = process.stderr.write = (() => true) as typeof process.stdout.write;
  _resetCliExitVerdictForTests();
  try {
    await withEnv({ GBRAIN_HOME: home, HOME: home, GBRAIN_AUDIT_DIR: home }, run);
    return currentExitCode();
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  } finally {
    Object.assign(console, saved);
    process.stdout.write = write.out;
    process.stderr.write = write.err;
    _resetCliExitVerdictForTests();
  }
}

const request = (args: string[], extra: Partial<ConsentRequest> = {}): ConsentRequest => ({
  command: 'example', effects: ['paid'], actor: 'agent', what: 'Example', why: 'Example.', risk: 'Example.', user_message: 'Run?', argv: ['gbrain', 'example'], est_usd: 20, args, ...extra,
});
const quiet = { interactive: false, preapprovals: {}, note: () => {} };
const settle = (p: Promise<unknown>) => p.then(v => v, (e: unknown) => e);

describe('a spending cap gbrain cannot read', () => {
  for (const flag of UNREADABLE) {
    test(`${flag.join(' ')} stops embed, reindex and features before the first provider call`, async () => {
      expect(await outcome(() => runEmbedCli(engine, ['--stale', '--yes', ...flag], ctx))).toBe('invalid_params');
      expect([2, 'invalid_params']).toContain(await outcome(() => runReindexCli(engine, ['--markdown', '--yes', ...flag])));
      expect(await outcome(() => runFeatures(engine, ['--json', '--auto-fix', '--yes', ...flag]))).toBe('invalid_params');
      expect(calls).toBe(0);
    });
  }

  test('a cap that can be read runs, and is the cap', async () => {
    expect(await outcome(() => runEmbedCli(engine, ['--stale', '--yes', '--max-usd', '1.50'], ctx))).toBe(0);
    expect(calls).toBeGreaterThan(0);
    for (const args of [['--max-usd', '1.50'], ['--max-usd=1.50'], ['--max-cost', '1.5', '--max-usd', '1.50']]) {
      expect(await requireConsent(request(['--yes', ...args]), quiet)).toMatchObject({ cap_usd: 1.5, cap_source: 'user' });
    }
  });

  test('the refusal names the flag and what was typed, whichever way the run was approved', async () => {
    expect(await settle(requireConsent(request(['--yes', '--max-usd', '1,50']), quiet))).toMatchObject({
      code: 'invalid_params', message: 'example: --max-usd must be one amount in USD above 0, such as 1.50 (got "1,50"). Nothing ran and nothing was spent.',
    });
    expect(await settle(requireConsent(request(['--max-cost', '$1']), { ...quiet, getConfig: async () => 'tokenmax' }))).toMatchObject({ code: 'invalid_params' });
    expect(await settle(requireConsent(request(['--max-usd', '$1']), { ...quiet, preapprovals: { paid: { max_usd_per_run: 50 } } }))).toMatchObject({ code: 'invalid_params' });
    expect(await settle(requireConsent(request(['--max-usd', '$1']), { ...quiet, interactive: true, readLine: async () => { throw new Error('prompted'); } }))).toMatchObject({ code: 'invalid_params' });
  });

  test('a run nobody approved still asks first, no cap and off still derive one, and free work ignores the flag', async () => {
    expect(isConsentRefusal(await settle(requireConsent(request(['--max-usd', '1,50']), quiet)))).toBe(true);
    for (const args of [['--yes'], ['--yes', '--max-usd', 'off'], ['--yes', '--', '--max-usd', '1,50']]) expect(await requireConsent(request(args), quiet)).toMatchObject({ cap_usd: 30, cap_source: 'derived' });
    expect(await requireConsent(request(['--yes', '--max-usd', '1,50'], { effects: ['egress'] }), quiet)).toMatchObject({ via: 'yes' });
  });

  test('doctor --remediate --max-usd 0 still means free steps only', async () => {
    const args = ['--remediate', '--yes', '--max-usd', '0'];
    let auth: unknown;
    await outcome(async () => { auth = await remediateConsent(engine, args, remediateFlags(args), null); });
    expect(auth).toMatchObject({ via: 'yes' });
  });

  test('the eval budgets refuse too', async () => {
    for (const args of [['--budget-usd', '$5'], ['--budget-usd', '2,50'], ['--budget-usd', ''], ['--limit', 'ten']]) expect(() => parseContradictionFlags(args)).toThrow(args[0]);
    expect(parseContradictionFlags(['--budget-usd', '2.5', '--limit', '10'])).toMatchObject({ budgetUsd: 2.5, budgetUsdExplicit: true, limit: 10 });
    expect(await outcome(() => runEvalCrossModal(['--batch', 'missing.jsonl', '--max-usd']))).toContain('--max-usd requires a value');
  });
});
