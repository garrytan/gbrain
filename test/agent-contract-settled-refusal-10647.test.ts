import { describe, expect, test } from 'bun:test';
import { agentContractCheck } from '../src/commands/doctor/checks/agent-contract.ts';

const now = Date.parse('2026-11-29T00:00:00Z');
const t = (m: number) => new Date(now - m * 60_000).toISOString();

describe('agent_contract settles destructive refusals (#10647)', () => {
  test('a refusal followed by a confirmed run of the same command no longer warns', () => {
    const c = agentContractCheck([
      { ts: t(10), command: 'repair provenance', transport: 'cli', code: 'confirmation_required', effects: ['destructive'], outcome: 'refused' },
      { ts: t(5), command: 'repair provenance', transport: 'cli', code: 'confirmation_required', effects: ['destructive'], outcome: 'confirmed' },
    ], now);
    expect(c.status).toBe('ok');
  });
  test('a refusal with no later confirmation, or for another command, still warns', () => {
    const c = agentContractCheck([
      { ts: t(10), command: 'repair provenance', transport: 'cli', code: 'confirmation_required', effects: ['destructive'], outcome: 'refused' },
      { ts: t(5), command: 'repair generations', transport: 'cli', code: 'confirmation_required', effects: ['destructive'], outcome: 'confirmed' },
    ], now);
    expect(c.status).toBe('warn');
    expect(c.details).toMatchObject({ consent_refused: 1 });
  });
});
