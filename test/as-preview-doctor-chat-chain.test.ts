/**
 * run_doctor's tier and only paths pass the host-form flag to the checks that name the brain host's configuration. With a chat
 * fallback chain configured, a remote member's admin key gets a message that says a chain exists and withholds its entries, the
 * providers it reaches and the local fix; the trusted local CLI gets all of them. A local `--as <member>` preview took the flag
 * from the bare transport flag (remote false), so it was handed the chain's entries, providers and the local fix the key never
 * gets. Under --as the check now matches the member's key.
 *
 * Controls: the member's admin key is the reference (it names no entry); the trusted local CLI still names the chain.
 * The projection readiness check rides the same flag; its output with no queued work does not differ, so it is a pin.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { testBackends } from './helpers/test-backends.ts';
import { openMemberBrain, type MemberBrain, type MemberCaller } from './helpers/as-member-brain.ts';
import { payloadOf } from './helpers/as-payload.ts';
import { withEnv } from './helpers/with-env.ts';

const CHAIN = 'zqchainprov:zq-chain-model-one,zqchainprov2:zq-chain-model-two';
const checkOf = (out: unknown, name: string) => ((payloadOf(out)?.checks ?? []) as Array<{ name: string; status: string; message?: string; details?: unknown; fix?: { actor?: string } }>).find(c => c.name === name);

for (const kind of testBackends()) {
  describe(`--as run_doctor chat fallback chain (${kind})`, () => {
    let brain: MemberBrain;
    let admin: MemberCaller;
    beforeAll(async () => {
      brain = await openMemberBrain(kind, 'as-doctor-chain');
      admin = await brain.mint('as-doctor-chain-admin', { scopes: ['read', 'admin'], sources: ['default'] });
    }, 120_000);
    afterAll(async () => { await brain?.close(); });
    const withChain = <T>(fn: () => Promise<T>) => withEnv({ GBRAIN_CHAT_FALLBACK_CHAIN: CHAIN }, fn);

    for (const [label, params] of [['only chat_fallback_chain', { only: ['chat_fallback_chain'] }]] as const) {
      test(`${label}: the preview names no chain entry or provider, as the member's key`, () => withChain(async () => {
        const remote = checkOf(await brain.rawRemote('run_doctor', params, admin), 'chat_fallback_chain')!;
        const as = checkOf(await brain.rawAs('run_doctor', params), 'chat_fallback_chain')!;
        expect(remote).toBeDefined();
        expect(JSON.stringify(remote)).not.toContain('zqchainprov');
        expect({ status: as.status, message: as.message, fix: as.fix?.actor, details: as.details }).toEqual({ status: remote.status, message: remote.message, fix: remote.fix?.actor, details: remote.details });
        expect(JSON.stringify(as)).not.toContain('zq-chain-model');
      }), 120_000);
    }

    test('the trusted local CLI still names the chain', () => withChain(async () => {
      const local = checkOf(await brain.rawLocal('run_doctor', { only: ['chat_fallback_chain'] }), 'chat_fallback_chain')!;
      expect(JSON.stringify(local)).toContain('zq-chain-model-one');
    }), 120_000);

    test('text_projection_readiness: the preview matches the member\'s key (pin)', async () => {
      const params = { only: ['text_projection_readiness'] };
      const remote = checkOf(await brain.rawRemote('run_doctor', params, admin), 'text_projection_readiness')!;
      const as = checkOf(await brain.rawAs('run_doctor', params), 'text_projection_readiness')!;
      expect(remote).toBeDefined();
      const { as_of: _a, ...asDetails } = as.details as Record<string, unknown>, { as_of: _r, ...remoteDetails } = remote.details as Record<string, unknown>;
      expect({ status: as.status, message: as.message, details: asDetails }).toEqual({ status: remote.status, message: remote.message, details: remoteDetails });
    }, 120_000);
  });
}
