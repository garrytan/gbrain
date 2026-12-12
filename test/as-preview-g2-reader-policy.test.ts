/**
 * A local `--as <member>` preview runs with `remote` false and the member's read policy. Three readers decided what
 * to show on the bare `remote` flag and so answered the preview as the trusted local caller:
 *  - get_calibration_profile resolved the owner holder from the owner's identity (the remote shape reads only the
 *    configured holder or 'self'),
 *  - the calibration_profile cycle phase listed the other holders of the brain's takes in its cold-start report,
 *  - get_action answered an owner-only action to the preview.
 * Each case runs the read three ways (the member's remote key, the operator's `--as` preview composed as the CLI composes
 * it, and the trusted local caller); the preview must answer as the remote member does, while the trusted local caller
 * keeps the whole view. The phase has no operation behind it, so its preview is the context a preview builds
 * (remote false, applyRemoteReadPolicy on). Runs on the PGLite and Postgres arms.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { runPhaseCalibrationProfile } from '../src/core/cycle/calibration-profile.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { asCliCall, asText } from './helpers/as-cli.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const OTHER_HOLDER = 'people/carol-example';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
type Arm = { backend: string; engine: BrainEngine; close: () => Promise<void>; read?: Caller };
const arms: Arm[] = [];

beforeAll(async () => {
  for (const backend of testBackends()) {
    if (backend === 'pglite') {
      const engine = new PGLiteEngine();
      await engine.connect({ engine: 'pglite' } as never);
      await engine.initSchema();
      arms.push({ backend, engine, close: () => engine.disconnect() });
    } else {
      arms.push({ backend, ...(await isolatedPersistencePostgres(process.env.DATABASE_URL!)) });
    }
  }
  for (const arm of arms) arm.read = await seed(arm.engine);
}, 180_000);

afterAll(async () => {
  for (const arm of arms) await arm.close();
});

async function seed(engine: BrainEngine): Promise<Caller> {
  __resetPrivateVisibilityCacheForTests();
  for (const m of [OWNER, MEMBER]) await addMember(engine, m);
  await setOwner(engine, OWNER);
  const minted = await mintLegacyToken(engine, { name: 'g2-read-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  return { token: '', clientId: 'g2-read-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], hasSourceGrant: true, scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
}

function remote(engine: BrainEngine, auth: Caller, op: string, params: Record<string, unknown> = {}): Promise<string> {
  return dispatchToolCall(engine, op, { ...params }, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }).then(out => asText(out));
}
function local(engine: BrainEngine, op: string, params: Record<string, unknown> = {}): Promise<string> {
  return dispatchToolCall(engine, op, { ...params }, { remote: false, sourceId: 'default' }).then(out => asText(out));
}
const asBob = async (engine: BrainEngine, op: string, params: Record<string, unknown> = {}): Promise<string> => asText(await asCliCall(engine, MEMBER, op, params));

/** The reply's JSON: the text a call returns, whole or followed by its structured and meta lines (asText). */
function json(text: string): Record<string, unknown> {
  const lines = text.split('\n');
  for (let n = lines.length; n > 0; n--) {
    try { return JSON.parse(lines.slice(0, n).join('\n')) as Record<string, unknown>; } catch { /* a shorter prefix */ }
  }
  throw new Error(`no JSON in reply: ${text.slice(0, 200)}`);
}

function phaseCtx(engine: BrainEngine, flags: { remote: boolean; applyRemoteReadPolicy?: boolean }): OperationContext {
  return { engine, config: {} as never, logger: { info() {}, warn() {}, error() {} } as never, dryRun: false, sourceId: 'default', ...flags } as unknown as OperationContext;
}

describe('readers that decided on the bare remote flag, under a --as preview', () => {
  for (const backend of testBackends()) {
    const ctx = () => { const arm = arms.find(a => a.backend === backend)!; return { engine: arm.engine, read: arm.read! }; };

    test(`get_calibration_profile: a --as member resolves the owner holder as its own key does (${backend})`, async () => {
      const { engine, read } = ctx();
      const holders = async (call: () => Promise<string>): Promise<string> => {
        const spy = spyOn(engine, 'getLatestCalibrationProfile');
        try { await call(); return JSON.stringify(spy.mock.calls.map(([spec]) => spec.holder)); } finally { spy.mockRestore(); }
      };
      const seen = {
        remote: await holders(() => remote(engine, read, 'get_calibration_profile')),
        as: await holders(() => asBob(engine, 'get_calibration_profile')),
        local: await holders(() => local(engine, 'get_calibration_profile')),
      };
      expect(seen.remote).toBe('["self"]');
      expect(seen.as).toBe(seen.remote);
      expect(seen.local).not.toBe(seen.remote);
    });

    test(`calibration_profile phase: a preview context lists no other holder in the cold-start report (${backend})`, async () => {
      const { engine } = ctx();
      await engine.putPage('companies/g2-acme-example', { type: 'company', title: 'Acme Example', compiled_truth: 'Notes on Acme Example', timeline: '' });
      const [page] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', ['companies/g2-acme-example']);
      await engine.addTakesBatch([{ page_id: page!.id, row_num: 1, claim: 'A bet held by another holder', kind: 'bet', holder: OTHER_HOLDER, weight: 0.8, since_date: '2024-01-01' }]);
      const view = async (flags: { remote: boolean; applyRemoteReadPolicy?: boolean }) => {
        const res = await runPhaseCalibrationProfile(phaseCtx(engine, flags), {});
        const details = res.details as Record<string, unknown>;
        return { reason: details.reason, listsHolder: JSON.stringify(details).includes(OTHER_HOLDER) || res.summary.includes(OTHER_HOLDER) };
      };
      const seen = {
        remote: await view({ remote: true }),
        as: await view({ remote: false, applyRemoteReadPolicy: true }),
        local: await view({ remote: false }),
      };
      expect(seen.remote.listsHolder).toBe(false);
      expect(seen.as).toEqual(seen.remote);
      expect(seen.local.listsHolder).toBe(true);
    });

    test(`get_action: a --as member reads no owner-only action by id (${backend})`, async () => {
      const { engine, read } = ctx();
      const logged = json(await local(engine, 'log_action', { verb: 'send', summary: 'zqG2OwnerOnlyAction sent a note', owner_only: true, request_id: '5c1a7f0e-0000-4000-8000-0000000000b2' })) as { action_id: string };
      const seen = {
        remote: await remote(engine, read, 'get_action', { action_id: logged.action_id }),
        as: await asBob(engine, 'get_action', { action_id: logged.action_id }),
        local: await local(engine, 'get_action', { action_id: logged.action_id }),
      };
      expect(seen.remote).toContain('ledger_action_not_found');
      expect(seen.as).toContain('ledger_action_not_found');
      expect(seen.local).toContain('zqG2OwnerOnlyAction');
    });
  }
});
