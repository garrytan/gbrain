/**
 * Regression tests for #10647: a destructive consent refusal is settled once a
 * later consented run of the same command exits 0, while failed runs, other
 * commands, later refusals, and non-destructive refusals remain unsettled.
 *
 * 1. Protects: agentContractCheck settles destructive refusals matched by a later
 *    confirmed event for the same command; requireConsent writes the confirmed
 *    event on process exit 0 only.
 * 2. Fails when: resolved destructive refusals warn for 7 days, or a non-zero exit
 *    clears an unsettled refusal.
 * 3. Real seams: agentContractCheck directly and real Bun subprocesses running requireConsent.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentContractCheck } from '../src/commands/doctor/checks/agent-contract.ts';
import { runMigrateGraduation } from '../src/commands/migrate-graduation.ts';
import { readAgentContractEvents, recordAgentContractEvent } from '../src/core/agent-contract-log.ts';
import { withEnv } from './helpers/with-env.ts';

const now = Date.parse('2026-12-09T00:00:00Z');
const minsAgo = (m: number) => new Date(now - m * 60_000).toISOString();

let root = '';
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-10647-'));
});
afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('agentContractCheck settles destructive refusals (#10647)', () => {
  test('a destructive refusal followed by a confirmed run of the same command clears to ok', () => {
    const check = agentContractCheck([
      { ts: minsAgo(10), command: 'repair provenance', transport: 'cli', code: 'confirmation_required', effects: ['destructive'], outcome: 'refused' },
      { ts: minsAgo(5), command: 'repair provenance', transport: 'cli', code: 'confirmation_required', effects: ['destructive'], outcome: 'confirmed' },
    ], now);
    expect(check.status).toBe('ok');
    expect(check.details).toMatchObject({ consent_refused: 0 });
  });

  test('a confirmation for a different command does not settle the refusal', () => {
    const check = agentContractCheck([
      { ts: minsAgo(10), command: 'repair provenance', transport: 'cli', code: 'confirmation_required', effects: ['destructive'], outcome: 'refused' },
      { ts: minsAgo(5), command: 'repair generations', transport: 'cli', code: 'confirmation_required', effects: ['destructive'], outcome: 'confirmed' },
    ], now);
    expect(check.status).toBe('warn');
    expect(check.details).toMatchObject({ consent_refused: 1 });
  });

  test('a new refusal after an earlier confirmation still warns', () => {
    const check = agentContractCheck([
      { ts: minsAgo(15), command: 'repair provenance', transport: 'cli', code: 'confirmation_required', effects: ['destructive'], outcome: 'refused' },
      { ts: minsAgo(10), command: 'repair provenance', transport: 'cli', code: 'confirmation_required', effects: ['destructive'], outcome: 'confirmed' },
      { ts: minsAgo(5), command: 'repair provenance', transport: 'cli', code: 'confirmation_required', effects: ['destructive'], outcome: 'refused' },
    ], now);
    expect(check.status).toBe('warn');
    expect(check.details).toMatchObject({ consent_refused: 1 });
  });

  test('a non-destructive refusal is not settled by a confirmed event', () => {
    const check = agentContractCheck([
      { ts: minsAgo(10), command: 'autopilot', transport: 'cli', code: 'confirmation_required', effects: ['persistent_install'], outcome: 'refused' },
      { ts: minsAgo(5), command: 'autopilot', transport: 'cli', code: 'confirmation_required', effects: ['persistent_install'], outcome: 'confirmed' },
    ], now);
    expect(check.status).toBe('warn');
    expect(check.details).toMatchObject({ consent_refused: 1 });
  });

  test('a paid-only refusal is not a problem: asking before a paid run is the normal outcome', () => {
    const check = agentContractCheck([
      { ts: minsAgo(10), command: 'enrich', transport: 'cli', code: 'confirmation_required', effects: ['paid'], outcome: 'refused' },
    ], now);
    expect(check.status).toBe('ok');
    expect(check.details).toMatchObject({ consent_refused: 0 });
  });
});

describe('requireConsent exit-0 confirmation logging (#10647)', () => {
  function runSubprocess(gbrainHome: string, exitCode: number, repeat = 1) {
    const script = `
      import { requireConsent } from './src/core/consent.ts';
      for (let i = 0; i < ${repeat}; i++) {
        await requireConsent({
          command: 'repair provenance',
          what: 'repair provenance',
          effects: ['destructive'],
          actor: 'agent',
          why: 'test',
          risk: 'test',
          user_message: 'test',
          argv: ['gbrain', 'repair', 'provenance', '--yes'],
          args: ['--yes'],
        }, { interactive: false, preapprovals: {} });
      }
      process.exit(${exitCode});
    `;
    return spawnSync(process.execPath, ['-e', script], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, GBRAIN_HOME: gbrainHome },
    });
  }

  test('exit 0 writes confirmed event and settles an earlier destructive refusal without listener leak', async () => {
    const gbrainHome = join(root, 'home-ok');
    await withEnv({ GBRAIN_HOME: gbrainHome }, () => {
      recordAgentContractEvent({
        command: 'repair provenance',
        transport: 'cli',
        code: 'confirmation_required',
        effects: ['destructive'],
        outcome: 'refused',
      });
    });

    const proc = runSubprocess(gbrainHome, 0, 12);
    expect(proc.status).toBe(0);
    expect(proc.stderr).not.toContain('MaxListenersExceededWarning');

    const events = await withEnv({ GBRAIN_HOME: gbrainHome }, () => readAgentContractEvents(Infinity));
    expect(events.some((e) => e.command === 'repair provenance' && e.outcome === 'confirmed')).toBe(true);
    expect(agentContractCheck(events).status).toBe('ok');
  });

  test('non-zero exit does not write a confirmed event and leaves the refusal unsettled', async () => {
    const gbrainHome = join(root, 'home-fail');
    await withEnv({ GBRAIN_HOME: gbrainHome }, () => {
      recordAgentContractEvent({
        command: 'repair provenance',
        transport: 'cli',
        code: 'confirmation_required',
        effects: ['destructive'],
        outcome: 'refused',
      });
    });

    const proc = runSubprocess(gbrainHome, 1, 1);
    expect(proc.status).toBe(1);

    const events = await withEnv({ GBRAIN_HOME: gbrainHome }, () => readAgentContractEvents(Infinity));
    expect(events.some((e) => e.outcome === 'confirmed')).toBe(false);
    expect(agentContractCheck(events).status).toBe('warn');
  });
});

describe('migrate graduation settles its destructive consent refusal (#10647)', () => {
  const fakePlan = {
    planHash: 'ph_1234567890abcdef',
    routes: { main: 'db.acme-example.test:5432/brain' },
    target: { host: 'db.acme-example.test', port: 5432, database: 'brain', displayUrl: 'postgresql://db.acme-example.test:5432/brain' },
    source: { dataDir: '/tmp/pglite', brainId: 'brain-1', bytes: 1024 },
    blockers: [],
    tables: [],
    estimateSeconds: { copy: 1, verify: 1, doctor: 1, total: 3 },
  };
  const baseReceipt = {
    runId: 'run-1',
    state: 'authoritative',
    source: { dataDir: '/tmp/pglite', brainId: 'brain-1', movedTo: '/tmp/pglite.graduated' },
    target: { displayUrl: 'postgresql://db.acme-example.test:5432/brain' },
    tables: [],
    timings: { totalMs: 10 },
    replay: { status: 'ok' },
  };
  const quietDeps = (api: Record<string, unknown>) => ({
    api: api as never,
    env: { GBRAIN_TARGET_URL: 'postgresql://db.acme-example.test:5432/brain' },
    out: () => {},
    err: () => {},
    signal: new AbortController().signal,
  });

  test('approved migration settles prior refusal, while plan, failed, and rolled_back runs do not', async () => {
    const gbrainHome = join(root, 'home-migrate');
    await withEnv({ GBRAIN_HOME: gbrainHome }, async () => {
      const refuseCode = await runMigrateGraduation(
        ['--to', 'postgres', '--url-env', 'GBRAIN_TARGET_URL', '--json'],
        quietDeps({ planGraduation: async () => fakePlan }),
      );
      expect(refuseCode).toBe(3);
      expect(agentContractCheck(readAgentContractEvents(Infinity)).status).toBe('warn');

      const planCode = await runMigrateGraduation(
        ['--plan', '--to', 'postgres', '--url-env', 'GBRAIN_TARGET_URL', '--json'],
        quietDeps({ planGraduation: async () => fakePlan }),
      );
      expect(planCode).toBe(0);
      expect(agentContractCheck(readAgentContractEvents(Infinity)).status).toBe('warn');

      const rolledBackCode = await runMigrateGraduation(
        ['--to', 'postgres', '--url-env', 'GBRAIN_TARGET_URL', '--yes', '--expect', fakePlan.planHash, '--json'],
        quietDeps({ runGraduation: async () => ({ ...baseReceipt, state: 'rolled_back' }) }),
      );
      expect(rolledBackCode).toBe(0);
      expect(agentContractCheck(readAgentContractEvents(Infinity)).status).toBe('warn');

      const okCode = await runMigrateGraduation(
        ['--to', 'postgres', '--url-env', 'GBRAIN_TARGET_URL', '--yes', '--expect', fakePlan.planHash, '--json'],
        quietDeps({ runGraduation: async () => baseReceipt }),
      );
      expect(okCode).toBe(0);
      expect(agentContractCheck(readAgentContractEvents(Infinity))).toMatchObject({
        status: 'ok',
        details: { consent_refused: 0 },
      });
    });

    const failHome = join(root, 'home-migrate-fail');
    await withEnv({ GBRAIN_HOME: failHome }, async () => {
      const refuseCode = await runMigrateGraduation(
        ['--to', 'postgres', '--url-env', 'GBRAIN_TARGET_URL', '--json'],
        quietDeps({ planGraduation: async () => fakePlan }),
      );
      expect(refuseCode).toBe(3);
      const failCode = await runMigrateGraduation(
        ['--to', 'postgres', '--url-env', 'GBRAIN_TARGET_URL', '--yes', '--expect', fakePlan.planHash, '--json'],
        quietDeps({ runGraduation: async () => { throw new Error('copy failed'); }, writeError: () => 1 }),
      );
      expect(failCode).toBe(1);
      const events = readAgentContractEvents(Infinity);
      expect(events.some((e) => e.outcome === 'confirmed')).toBe(false);
      expect(agentContractCheck(events)).toMatchObject({
        status: 'warn',
        details: { consent_refused: 1 },
      });
    });

    const replayHome = join(root, 'home-migrate-resume-replay');
    await withEnv({ GBRAIN_HOME: replayHome }, async () => {
      recordAgentContractEvent({
        command: 'migrate',
        transport: 'cli',
        code: 'confirmation_required',
        effects: ['egress', 'destructive'],
        outcome: 'refused',
      });
      const replayCalls: string[] = [];
      let replayStdout = '';
      const replayCode = await runMigrateGraduation(
        ['--resume', '--json'],
        {
          ...quietDeps({
            resumeGraduation: async () => { replayCalls.push('resume'); return { ...baseReceipt, alreadyGraduated: true }; },
          }),
          out: (text: string) => { replayStdout += text; },
        },
      );
      expect(replayCode).toBe(0);
      expect(replayCalls).toEqual(['resume']);
      expect('alreadyGraduated' in JSON.parse(replayStdout).receipt).toBe(false);
      const afterReplay = readAgentContractEvents(Infinity);
      expect(afterReplay.some((e) => e.outcome === 'confirmed')).toBe(false);
      expect(agentContractCheck(afterReplay)).toMatchObject({ status: 'warn', details: { consent_refused: 1 } });

      const abandonedCode = await runMigrateGraduation(
        ['--resume', '--json'],
        quietDeps({
          resumeGraduation: async () => ({ ...baseReceipt, state: 'abandoned' }),
        }),
      );
      expect(abandonedCode).toBe(0);
      expect(readAgentContractEvents(Infinity).some((e) => e.outcome === 'confirmed')).toBe(false);

      const finishCode = await runMigrateGraduation(
        ['--resume', '--json'],
        quietDeps({
          resumeGraduation: async () => baseReceipt,
        }),
      );
      expect(finishCode).toBe(0);
      const afterFinish = readAgentContractEvents(Infinity);
      expect(afterFinish.some((e) => e.command === 'migrate' && e.outcome === 'confirmed')).toBe(true);
      expect(agentContractCheck(afterFinish)).toMatchObject({ status: 'ok', details: { consent_refused: 0 } });
    });
  });
});
