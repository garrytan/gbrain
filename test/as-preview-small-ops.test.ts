/**
 * A local `--as <member>` preview runs with `remote` false and the member's read policy. The small ops here told the
 * trusted local caller from a remote one by the bare `remote` flag, so the preview took the operator's side: host
 * credential status, raw transcripts, the owner's agent policy, the owner's job proposals, the local session outcome
 * and every job in the queue. They now follow the read policy, so a
 * preview of bob-example answers as bob-example's own key would.
 * The control on every row: bob-example's remote key gets the refusal or the narrowed answer, and the trusted local
 * caller (no --as) still gets the whole answer.
 *
 * Seams: the install owner, a member (bob-example) with a legacy token, a second member (carol-example), an owner policy page, jobs bound to two admin clients.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { bindMemberSource } from '../src/core/access/member-sources.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { operationsByName } from '../src/core/operations.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { applyPolicyChange } from '../src/core/policy/store.ts';
import type { PolicyRule } from '../src/core/policy/fence.ts';
import type { TerminalProbe } from '../src/core/policy/authority.ts';
import { __resetPrivateVisibilityCacheForTests, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { asCliCall } from './helpers/as-cli.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const OTHER = 'carol-example';
const HIDDEN_SOURCE = 'dm-carol-example';
const owner: TerminalProbe = { env: {}, stdinIsTTY: true, stderrIsTTY: true,
  readAnswer: async (prompt: string) => /Type ([0-9a-f]{8})/.exec(prompt)?.[1] ?? null };
const spendRules: PolicyRule[] = [{ id: 'spend', verb: 'spend', decision: 'ask' }];

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
type Err = { error: string; message: string };
const isErr = (out: unknown): out is Err => !!out && typeof out === 'object' && typeof (out as Err).error === 'string';
const logger = { info() {}, warn() {}, error() {}, debug() {} } as unknown as OperationContext['logger'];

for (const kind of testBackends()) {
  describe(`--as small ops (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let bob: Caller;
    const jobs: { mine: number; theirs: number } = { mine: 0, theirs: 0 };

    beforeAll(async () => {
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`, [HIDDEN_SOURCE]);
      for (const m of [OWNER, MEMBER, OTHER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      await bindMemberSource(engine, OTHER, HIDDEN_SOURCE);
      const minted = await mintLegacyToken(engine, { name: 'small-ops-token', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
      bob = { token: '', clientId: 'small-ops-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
        sourceId: 'default', allowedSources: ['default'], hasSourceGrant: true, scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
      await applyPolicyChange(engine, { scope: 'owner', rules: spendRules, change: 'owner spend rule', probe: owner });
      const queue = new MinionQueue(engine);
      const seed = async (who: string) => (await queue.add('subagent', { prompt: `job-${who}`, __owner_client_id: who }, { queue: 'default' }, { allowProtectedSubmit: true })).id;
      jobs.mine = await seed('small-ops-token');
      jobs.theirs = await seed('someone-else-example');
    }, 120_000);
    afterAll(async () => { resetGateway(); await close?.(); });

    const baseCtx = (over: Partial<OperationContext>): OperationContext => ({ engine, config: {}, dryRun: false, sourceId: 'default', logger, ...over }) as OperationContext;
    /** bob-example's own remote key (HTTP), calling the handler directly so hidden and host-only ops are reachable. */
    async function remote(op: string, params: Record<string, unknown> = {}, access: Parameters<typeof withCallerAccess>[0] = { owner: false, identity: [`member:${MEMBER}`] }, over: Partial<OperationContext> = {}): Promise<unknown> {
      try { return await withCallerAccess(access, () => operationsByName[op]!.handler(baseCtx({ remote: true, transport: 'http', auth: bob, ...over }), params)); }
      catch (e: unknown) { return { error: (e as { code?: string }).code ?? 'error', message: String((e as Error).message) }; }
    }
    async function local(op: string, params: Record<string, unknown> = {}, over: Partial<OperationContext> = {}): Promise<unknown> {
      try { return await operationsByName[op]!.handler(baseCtx({ remote: false, ...over }), params); }
      catch (e: unknown) { return { error: (e as { code?: string }).code ?? 'error', message: String((e as Error).message) }; }
    }
    const as = (op: string, params: Record<string, unknown> = {}) => asCliCall(engine, MEMBER, op, params);
    const json = (v: unknown) => JSON.stringify(v).replace(/"written_at":"[^"]*"/, '"written_at":"-"');

    test('connectors_status: a preview is refused the host credential status as the member key is', async () => {
      const [r, a, l] = [await remote('connectors_status'), await as('connectors_status'), await local('connectors_status')];
      expect(isErr(r) && r.error).toBe('permission_denied');
      expect(isErr(a) && a.error).toBe('permission_denied');
      expect(isErr(l)).toBe(false);
    });

    test('get_recent_transcripts: a preview is refused raw transcripts as the member key is', async () => {
      const [r, a, l] = [await remote('get_recent_transcripts'), await as('get_recent_transcripts'), await local('get_recent_transcripts')];
      expect(isErr(r) && r.error).toBe('permission_denied');
      expect(isErr(a) && a.error).toBe('permission_denied');
      expect(isErr(l) && l.error === 'permission_denied').toBe(false);
    });

    for (const [name, params] of [['policy_check', { verb: 'spend' }], ['agent_policy', {}], ['policy_snapshot', {}]] as const) {
      test(`${name}: a preview of a member reads the company policy only, never the owner's`, async () => {
        const [r, a, l] = [json(await remote(name, params)), json(await as(name, params)), json(await local(name, params))];
        expect(l).toContain('"scope":"owner"');
        expect(r).not.toContain('"scope":"owner"');
        expect(a).not.toContain('"scope":"owner"');
        expect(a).toBe(r);
        expect(l).not.toBe(r);
      });
    }

    test('propose_jobs: a preview of a member is refused as the member key is; the local caller is the owner', async () => {
      const [r, a, l] = [await remote('propose_jobs'), await as('propose_jobs'), await local('propose_jobs')];
      expect(isErr(r) && r.error).toBe('propose_owner_only');
      expect(isErr(a) && a.error).toBe('propose_owner_only');
      expect(isErr(l)).toBe(false);
    });

    test('onboarding_status: a preview carries no local session outcome, as a member over HTTP gets none', async () => {
      const [r, a, l] = [await remote('onboarding_status'), await as('onboarding_status'), await local('onboarding_status')];
      expect('last_session' in (r as object)).toBe(false);
      expect('last_session' in (a as object)).toBe(false);
      expect('last_session' in (l as object)).toBe(true);
    });

    test('list_jobs, get_job, get_job_stats: a preview of a member is refused the queue; the local operator reads it all', async () => {
      for (const [name, params] of [['list_jobs', {}], ['get_job', { id: jobs.theirs }], ['get_job_stats', {}]] as const) {
        const a = await as(name, params);
        expect({ name, refused: isErr(a) && a.error }).toEqual({ name, refused: 'permission_denied' });
        expect(isErr(await local(name, params))).toBe(false);
      }
      const ids = (rows: unknown) => (rows as Array<{ id: number }>).map(j => j.id).sort((x, y) => x - y);
      expect(ids(await remote('list_jobs', {}, undefined, { auth: { clientId: 'small-ops-token', scopes: ['admin'] } as never }))).toEqual([jobs.mine]);
      expect(ids(await local('list_jobs'))).toEqual([jobs.mine, jobs.theirs]);
    });

    test('code_def, code_refs, code_callers, code_callees: the local caller reads, a preview and the member key are refused alike', async () => {
      for (const [name, params] of [['code_def', { symbol: 'main' }], ['code_refs', { symbol: 'main' }], ['code_callers', { symbol: 'main' }], ['code_callees', { symbol: 'main' }]] as const) {
        const [r, a, l] = [await remote(name, params), await as(name, params), await local(name, params)];
        expect({ name, r: isErr(r) && r.error, a: isErr(a) && a.error, l: isErr(l) && l.error }).toEqual({ name, r: 'permission_denied', a: 'permission_denied', l: false });
      }
    });

    test('get_ingest_log and storage_list: a preview answers as the member key does', async () => {
      for (const name of ['get_ingest_log', 'storage_list'] as const) {
        const [r, a] = [await remote(name), await as(name)];
        expect({ name, same: json(a) === json(r) }).toEqual({ name, same: true });
      }
    });
  });
}
