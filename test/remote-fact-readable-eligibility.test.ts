/**
 * The read eligibility the server sets for a remote caller (served/remote-fact-readable.ts serverReadEligibility; multi-user
 * lane L3, slice g4, review round 2).
 *
 * 1. Protects: `trust.read_policy` is read strictly (a failed read refuses with `trust_policy_unreadable`, never label mode);
 *    the agent activation setting is required only for a proactive call (an explicit read keeps its default when only that
 *    setting cannot be read); a `suppress` activation applies to a proactive call alone; the filter floor still applies.
 * 2. Fails on: a refusal of an explicit read because the activation setting is unreadable; a proactive call that answers
 *    without its activation setting; a read policy that is dropped when unreadable.
 * 3. Seam: a stand-in for the engine's config read, nothing else; the served routes are in test/rust-served-a1-g4-rules.serial.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { serverReadEligibility } from '../src/core/rust-engine/served/remote-fact-readable.ts';

const engineWith = (config: Record<string, string | Error>): BrainEngine => ({
  getConfig: async (key: string) => { const v = config[key]; if (v instanceof Error) throw v; return v ?? null; },
}) as unknown as BrainEngine;
const refused = async (run: () => Promise<unknown>): Promise<string> => { try { await run(); return 'answered'; } catch (e) { return `${(e as { code?: string }).code}:${(e as { reason?: string }).reason}`; } };
const broken = new Error('config unreadable');

describe('serverReadEligibility', () => {
  test('an explicit read answers when only the activation setting cannot be read, with the read policy floor', async () => {
    expect(await serverReadEligibility(engineWith({ 'trust.read_policy': 'filter', 'trust.agent_activation': broken }))).toEqual({ floor: 'unknown' });
    expect(await serverReadEligibility(engineWith({ 'trust.agent_activation': broken }))).toEqual({});
  });

  test('a read policy that cannot be read refuses, for an explicit and a proactive call', async () => {
    const engine = engineWith({ 'trust.read_policy': broken });
    expect(await refused(() => serverReadEligibility(engine))).toBe('permission_denied:trust_policy_unreadable');
    expect(await refused(() => serverReadEligibility(engine, { proactive: true }))).toBe('permission_denied:trust_policy_unreadable');
  });

  test('a proactive call needs the activation setting, and a suppress setting applies to it alone', async () => {
    expect(await refused(() => serverReadEligibility(engineWith({ 'trust.agent_activation': broken }), { proactive: true }))).toBe('permission_denied:trust_policy_unreadable');
    const suppress = engineWith({ 'trust.agent_activation': 'suppress' });
    expect(await serverReadEligibility(suppress)).toEqual({});
    expect(await serverReadEligibility(suppress, { proactive: true })).toEqual({ suppressFlagged: true });
  });
});
