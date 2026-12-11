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

  test('a non-destructive (paid-only) refusal is not settled by a confirmed event', () => {
    const check = agentContractCheck([
      { ts: minsAgo(10), command: 'enrich', transport: 'cli', code: 'confirmation_required', effects: ['paid'], outcome: 'refused' },
      { ts: minsAgo(5), command: 'enrich', transport: 'cli', code: 'confirmation_required', effects: ['paid'], outcome: 'confirmed' },
    ], now);
    expect(check.status).toBe('warn');
    expect(check.details).toMatchObject({ consent_refused: 1 });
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
