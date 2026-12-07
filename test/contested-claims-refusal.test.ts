/**
 * The contested label for facts in a pending decide proposal keeps two promises on a Rust brain.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Protects: (a) withDecideContested lets an engine's engine_capability_missing refusal out, as every other fail-open
 *     reader does, and still reports contested_unavailable for any other failed read; (b) the Rust member
 *     listContestedProposalPairs serves a caller that reads as an audience of several identities, sending the store the
 *     audience policy, so the contested read hides what the audience cannot read.
 *  2. Fails when: the catch swallows the refusal (the recall then ranks and labels as if the store served it), or the
 *     member refuses an audience caller (the label then fails open on every audience read).
 *  3. Existing coverage: test/claim-conflicts.test.ts mocks the engine and checks only the degraded report for a plain error.
 *  4. Seams: none; the store brain is a stub that records the policy it is sent.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { withDecideContested, type ContestedLookup } from '../src/core/facts/contested-claims.ts';
import { listContestedProposalPairs } from '../src/core/rust-engine/store-members/facts-rest.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';

const POLICY = { remote: true, excludePrivate: true } as const;
const ROWS = [{ id: 7 }];

const refusal = Object.assign(new Error('listContestedProposalPairs is not served'), { code: 'engine_capability_missing' });
const engineThatThrows = (error: unknown) => ({ listContestedProposalPairs: async () => { throw error; } }) as unknown as Pick<BrainEngine, 'listContestedProposalPairs'>;

describe('withDecideContested', () => {
  test('an engine_capability_missing refusal propagates instead of reading as contested_unavailable', async () => {
    const state: ContestedLookup = {};
    await expect(withDecideContested(engineThatThrows(refusal), ROWS, POLICY, state)).rejects.toBe(refusal);
    expect(state.degraded).toBeUndefined();
  });

  test('a refusal carried in an operator envelope propagates too', async () => {
    const enveloped = Object.assign(new Error('refused'), { envelope: { code: 'engine_capability_missing' } });
    await expect(withDecideContested(engineThatThrows(enveloped), ROWS, POLICY, {})).rejects.toBe(enveloped);
  });

  test('any other failed read still degrades and leaves the rows unlabeled', async () => {
    const state: ContestedLookup = {};
    expect(await withDecideContested(engineThatThrows(new Error('relation missing')), ROWS, POLICY, state)).toEqual(ROWS);
    expect(state.degraded).toEqual({ reason: 'contested_unavailable' });
  });
});

describe('the Rust listContestedProposalPairs member for an audience caller', () => {
  const AUDIENCE = {
    identity: [] as string[], hidePrivate: true, restricted: true, owner: false, privateReadableSources: [] as string[],
    audience: ['member:tess-example', 'member:bob-example'], audienceIdentities: [['member:tess-example'], ['member:bob-example']],
  };

  test('is served with the audience policy, not refused', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const brain = { listContestedProposalPairs: async (arg: Record<string, unknown>) => { sent.push(arg); return []; } } as never;
    const rows = await withCallerAccess(AUDIENCE, () => listContestedProposalPairs(brain, [7], { remote: true, excludePrivate: true }));
    expect(rows).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.excludePrivate).toMatchObject({ audience: [['member:tess-example'], ['member:bob-example']] });
  });
});
