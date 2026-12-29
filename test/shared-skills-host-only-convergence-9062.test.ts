/**
 * #9062 Pt 2: shared-skills enrollment and bootstrap harness cleanup converge when every blocked skill
 * is blocked only by surface-unservable requirements (host tools, local-only ops, non-tool preconditions)
 * while still refusing admission of blocked skills and still blocking on policy drift or missing MCP grants.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { SHARED_SKILLS_SCHEMA_STATEMENTS } from '../src/core/shared-skills/schema.ts';
import { SHARED_SKILLS_MEMBERSHIP_SCHEMA_STATEMENTS } from '../src/core/shared-skills/membership-schema.ts';
import { isSurfaceUnservableRequirement, joinBrain } from '../src/core/shared-skills/membership.ts';
import { createSharedSkillsAdapter, type SharedSkillsToolCaller } from '../src/core/shared-skills/adapter.ts';
import { sharedSkillKey } from '../src/core/shared-skills/membership-types.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import type { SkillMetadata } from '../src/core/shared-skills/model.ts';
import { applyHarness, parseHarnessArgs, type HarnessDeps } from '../src/core/bootstrap/harness.ts';
import { refreshHarnessSkills } from '../src/core/bootstrap/harness-skills.ts';
import { installSharedSkillsConnection } from '../src/core/harness/shared-skills.ts';
import { readHarnessReceiptState } from '../src/core/bootstrap/format.ts';
import { withEnv } from './helpers/with-env.ts';
import { guardInheritedInstructionLedger } from './helpers/inherited-ledger-guard.ts';

guardInheritedInstructionLedger();

const roots: string[] = [];
let sharedEngine: PGLiteEngine;
beforeAll(async () => {
  sharedEngine = new PGLiteEngine();
  await sharedEngine.connect({});
  await sharedEngine.initSchema();
}, 240_000);
beforeEach(async () => {
  await resetPgliteState(sharedEngine);
}, 120_000);
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
afterAll(async () => { await sharedEngine.disconnect(); });

const OPS = ['join_brain', 'sync_brain_skills', 'leave_brain', 'list_skills', 'get_skill', 'get_skill_asset', 'recall'];
const UNSERVABLE_REQS = [
  'tool:shell', 'tool:exec', 'tool:read', 'tool:write', 'tool:edit', 'tool:web_search', 'tool:web_fetch',
  'tool:sync_brain', 'tool:file_upload', 'tool:purge_fact', 'source', 'dir:conversations/',
];

async function setupMembershipBrain() {
  const engine = sharedEngine;
  for (const s of [...SHARED_SKILLS_SCHEMA_STATEMENTS, ...SHARED_SKILLS_MEMBERSHIP_SCHEMA_STATEMENTS]) await engine.executeRaw(s);
  await engine.transaction(async tx => {
    await declarePersistenceProtocol(tx);
    await tx.executeRaw("SELECT set_config('gbrain.writer_quiesced','true',true)");
    await tx.executeRaw('UPDATE persistence_brain SET enabled=true,skill_bundles_enabled=true,writer_protocol_floor=2 WHERE singleton=1');
  });
  await engine.setConfig('mcp.publish_skills', 'true');
  const [source] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation FROM sources WHERE id='default'");
  const incarnation = source.incarnation;
  const policyEpoch = randomUUID();

  async function setPolicy(requirements: string[], epoch = policyEpoch) {
    const policy = { version: 1, enabled: true, classes: ['prose'], audiences: ['readers'], requirements, allow_follow: true };
    await engine.executeRaw(
      `INSERT INTO shared_skill_policies(source_id,source_incarnation,epoch,policy)
       VALUES('default',$1::uuid,$2::uuid,$3::text::jsonb)
       ON CONFLICT (source_id, source_incarnation) DO UPDATE SET epoch=excluded.epoch, policy=excluded.policy`,
      [incarnation, epoch, JSON.stringify(policy)],
    );
  }

  async function publishSkill(name: string, requirements: string[], epoch = policyEpoch) {
    const revision = randomUUID();
    const content = `---\nname: ${name}\ndescription: Synthetic ${name}\n---\n\n# ${name}\n`;
    const sha = new Bun.CryptoHasher('sha256').update(content).digest('hex');
    const files = [{ path: `skills/${name}/SKILL.md`, sha256: sha, size: Buffer.byteLength(content), content: Buffer.from(content, 'utf8').toString('base64'), file_class: 'prose', audience: ['readers'], depends_on: [] }];
    const metadata: SkillMetadata = {
      description: `Synthetic ${name}`, triggers: [name], requirements, private: false,
      audience: ['readers'], writes_pages: false, mutating: false, file_policy: [{ file_class: 'prose', audience: ['readers'] }],
    };
    await engine.transaction(async tx => {
      await declarePersistenceProtocol(tx);
      await tx.executeRaw("SELECT set_config('gbrain.write_sources',$1,true)", [JSON.stringify(['default'])]);
      await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true)");
      await tx.executeRaw(
        `INSERT INTO shared_skill_heads(source_id,source_incarnation,pack_id,name,revision,metadata,policy_epoch)
         VALUES('default',$1::uuid,'example',$2,$3::uuid,$4::text::jsonb,$5)
         ON CONFLICT(source_id,source_incarnation,pack_id,name) DO UPDATE SET revision=excluded.revision,metadata=excluded.metadata,policy_epoch=excluded.policy_epoch`,
        [incarnation, name, revision, JSON.stringify(metadata), epoch],
      );
      await tx.executeRaw(
        `INSERT INTO shared_skill_revisions(source_id,source_incarnation,pack_id,name,revision,metadata,files,policy_epoch,request_id)
         VALUES('default',$1::uuid,'example',$2,$3::uuid,$4::text::jsonb,$5::text::jsonb,$6,gen_random_uuid())
         ON CONFLICT(source_id,source_incarnation,pack_id,name,revision) DO NOTHING`,
        [incarnation, name, revision, JSON.stringify(metadata), JSON.stringify(files), epoch],
      );
    });
  }

  async function makeClientCtx(allowedOperations = OPS): Promise<OperationContext> {
    const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
    const created = await provider.registerClientManual(`client-${randomUUID()}`, ['client_credentials'], 'read skills_member_self', [], 'default');
    await engine.executeRaw('UPDATE oauth_clients SET allowed_operations=$2::text[] WHERE client_id=$1', [created.clientId, allowedOperations]);
    return {
      engine, config: { engine: 'pglite' }, remote: true, sourceId: 'default', dryRun: false,
      logger: { info() {}, warn() {}, error() {} },
      auth: {
        token: '', clientId: created.clientId, principal: { kind: 'oauth_client', id: created.clientId },
        scopes: ['read', 'skills_member_self'], issuedScopes: ['read', 'skills_member_self'],
        allowedOperations, sourceId: 'default', allowedSources: ['default'],
      },
    };
  }

  return { engine, setPolicy, publishSkill, makeClientCtx };
}

describe('#9062 Pt 2 host-only shared-skills convergence', () => {
  test('skills blocked only by host tools, local-only ops, or non-tool preconditions stay blocked for admission while enrollment converges', async () => {
    const { engine, setPolicy, publishSkill, makeClientCtx } = await setupMembershipBrain();
    const root = mkdtempSync(join(tmpdir(), 'gbrain-9062-'));
    roots.push(root);
    try {
      await setPolicy(['tool:recall', ...UNSERVABLE_REQS]);
      await publishSkill('usable-recall', ['tool:recall']);
      await publishSkill('host-tools-only', ['tool:shell', 'tool:exec', 'tool:read', 'tool:write', 'tool:edit', 'tool:web_search', 'tool:web_fetch']);
      await publishSkill('local-ops-only', ['tool:sync_brain', 'tool:file_upload']);
      await publishSkill('cli-only-purge', ['tool:purge_fact']);
      await publishSkill('precondition-only', ['source', 'dir:conversations/']);

      expect(isSurfaceUnservableRequirement('tool:constructor', operationsByName)).toBe(true);
      expect(isSurfaceUnservableRequirement('tool:purge_fact', operationsByName)).toBe(true);
      expect(isSurfaceUnservableRequirement('tool:recall', operationsByName)).toBe(false);

      const ctx = await makeClientCtx();
      const snapshot = await joinBrain(ctx, { adapter: 'codex', follow_policy: { approved: true } });
      expect(snapshot.skills.map(s => s.name)).toEqual(['usable-recall']);
      expect(snapshot.blocked_skills.map(s => s.name).sort()).toEqual([
        'cli-only-purge', 'host-tools-only', 'local-ops-only', 'precondition-only',
      ]);
      // All blocked skills are surface-unservable only, so catalog converges cleanly
      expect(snapshot.status).toBe('catalog_visible');
      for (const blocked of snapshot.blocked_skills) {
        expect(blocked.block_reason).toBe('surface_unservable');
      }

      // Adapter reports restart_required (ready!), keeps blocked_skills out of active.json, and refuses admission
      const call: SharedSkillsToolCaller = async <T>(name: string, params: Record<string, unknown>) =>
        operationsByName[name].handler(ctx, params) as Promise<T>;
      const cacheRoot = join(root, 'cache');
      const adapter = createSharedSkillsAdapter({ root: cacheRoot, adapter: 'codex', call });
      const receipt = await adapter.join({ approved: true });
      expect(receipt.status).toBe('restart_required');
      expect(receipt.blocked_skills?.length).toBe(4);
      for (const b of receipt.blocked_skills ?? []) expect(b.reason).toBe('surface_unservable');
      const active = JSON.parse(readFileSync(join(cacheRoot, 'active.json'), 'utf8')) as { skills: Record<string, unknown> };
      expect(Object.keys(active.skills)).toEqual([sharedSkillKey(snapshot.skills[0]!)]);
      for (const blocked of snapshot.blocked_skills) {
        expect(active.skills[sharedSkillKey(blocked)]).toBeUndefined();
      }
      await expect(adapter.admit(sharedSkillKey(snapshot.blocked_skills[0]!))).rejects.toMatchObject({ code: 'requirements_changed' });
    } finally {
      // sharedEngine disconnected in afterAll
    }
  }, 60_000);

  test('negative controls: missing MCP tool grant or unapproved policy requirement still returns requirements_changed', async () => {
    const { engine, setPolicy, publishSkill, makeClientCtx } = await setupMembershipBrain();
    try {
      // Case A: MCP-servable tool (remember) approved in policy, NOT granted to token (alone and mixed with tool:shell) -> requirements_changed
      await setPolicy(['tool:recall', 'tool:remember', 'tool:shell']);
      await publishSkill('needs-remember', ['tool:remember']);
      await publishSkill('mixed-host-and-remember', ['tool:shell', 'tool:remember']);
      await publishSkill('host-only', ['tool:shell']);

      const ctxA = await makeClientCtx();
      const snapA = await joinBrain(ctxA, { adapter: 'codex', follow_policy: { approved: true } });
      expect(snapA.status).toBe('requirements_changed');
      const rem = snapA.blocked_skills.find(s => s.name === 'needs-remember')!;
      const mixed = snapA.blocked_skills.find(s => s.name === 'mixed-host-and-remember')!;
      const host = snapA.blocked_skills.find(s => s.name === 'host-only')!;
      expect(rem.block_reason).toBe('requirements_changed');
      expect(mixed.block_reason).toBe('requirements_changed');
      expect(host.block_reason).toBe('surface_unservable');

      // Adapter negative control: missing MCP grant keeps receipt.status at requirements_changed
      const negRoot = mkdtempSync(join(tmpdir(), 'gbrain-9062-neg-'));
      roots.push(negRoot);
      const negCall: SharedSkillsToolCaller = async <T>(name: string, params: Record<string, unknown>) =>
        operationsByName[name].handler(ctxA, params) as Promise<T>;
      const negAdapter = createSharedSkillsAdapter({ root: join(negRoot, 'cache'), adapter: 'codex', call: negCall });
      const negReceipt = await negAdapter.join({ approved: true });
      expect(negReceipt.status).toBe('requirements_changed');

      // Case B: host-only requirement NOT approved in owner policy -> requirements_changed (fail-closed)
      await setPolicy(['tool:recall'], randomUUID());
      const ctxB = await makeClientCtx();
      const snapB = await joinBrain(ctxB, { adapter: 'codex', follow_policy: { approved: true } });
      expect(snapB.status).toBe('requirements_changed');
      expect(snapB.blocked_skills.find(s => s.name === 'host-only')?.block_reason).toBe('requirements_changed');
    } finally {
      // sharedEngine disconnected in afterAll
    }
  }, 60_000);

  test('bootstrap harness rotation leaves old enrollment and revokes old token when blocked skills are surface-unservable only, and --refresh-skills succeeds', async () => {
    const { engine, setPolicy, publishSkill, makeClientCtx } = await setupMembershipBrain();
    const root = mkdtempSync(join(tmpdir(), 'gbrain-9062-harness-'));
    roots.push(root);
    try {
      await setPolicy(['tool:recall', ...UNSERVABLE_REQS]);
      await publishSkill('usable-recall', ['tool:recall']);
      await publishSkill('host-only', ['tool:shell', 'tool:sync_brain', 'source']);

      const home = join(root, '.gbrain');
      const tokens = new Map<string, { token: string; revoked: boolean; ctx: OperationContext }>();
      const revokedIds: string[] = [];
      const deps: HarnessDeps = {
        gbrainHome: home, isTTY: false, gbrainBin: '/synthetic/gbrain',
        userSettingsPath: join(root, 'claude', 'settings.json'),
        codexConfig: join(root, 'codex', 'config.toml'),
        opencodeConfig: join(root, 'opencode', 'opencode.json'),
        loadFileConfig: () => null,
        nativeSkillsDir: host => join(root, host, 'skills'),
        detectClaude: () => true, detectCodex: () => true, detectOpencode: () => true,
        resolveHookSource: async explicit => ({ source_id: explicit ?? 'default', grant: [explicit ?? 'default'] }),
        fetchFn: (async () => new Response(JSON.stringify({ status: 'ok', engine: 'postgres', version: '0.60.768.0' }))) as unknown as typeof fetch,
        probeIdentity: async (_url, token) => [...tokens.values()].some(t => t.token === token && !t.revoked)
          ? { ok: true, identity: 'fixture brain' } : { ok: false, reason: 'auth', message: 'denied' },
        mint: async options => {
          const id = randomUUID();
          const token = `gbrain_${randomUUID().replaceAll('-', '').repeat(2)}`;
          const ctx = await makeClientCtx();
          tokens.set(id, { token, revoked: false, ctx });
          return { ...options, id, token };
        },
        revokeById: async id => {
          const row = tokens.get(id);
          if (!row || row.revoked) return false;
          row.revoked = true;
          revokedIds.push(id);
          return true;
        },
        tokenStates: async ids => Object.fromEntries(ids.map(id => [id, !tokens.has(id) ? 'missing' : tokens.get(id)!.revoked ? 'revoked' : 'active'] as const)),
        pgliteLiveServe: () => false,
        runner: async () => ({ code: 0, stdout: '', stderr: '' }),
        installSharedSkills: async (credentials, options) => {
          const row = [...tokens.values()].find(t => t.token === credentials.access_token);
          const call: SharedSkillsToolCaller = async <T>(name: string, params: Record<string, unknown>) => {
            if (!row || row.revoked) throw new Error('401 unauthorized');
            return operationsByName[name].handler(row.ctx, params) as Promise<T>;
          };
          return installSharedSkillsConnection(credentials, { ...options, toolCaller: options.toolCaller ?? call });
        },
        log: () => {}, logError: () => {},
      };

      const flags = parseHarnessArgs(['--yes', '--no-hooks', '--harness', 'codex', '--skills', 'follow']);
      await withEnv({ GBRAIN_HOME: home }, async () => {
        expect(await applyHarness(flags, deps)).toBe(0);
        const firstTokenId = [...tokens.keys()][0]!;
        // Rotate: second applyHarness must leave prior enrollment and revoke prior token (exit 0, not 14)
        expect(await applyHarness(flags, deps)).toBe(0);
        expect(revokedIds).toContain(firstTokenId);
        const receiptState = readHarnessReceiptState(home);
        expect(receiptState.state).toBe('ok');
        if (receiptState.state === 'ok') {
          expect(receiptState.receipt.token.previous_ids ?? []).toEqual([]);
          expect((receiptState.receipt.shared_skills ?? []).length).toBe(1);
          expect(receiptState.receipt.shared_skills![0]!.status).toBe('restart_required');
        }
        // --refresh-skills also succeeds with exit 0
        expect(await refreshHarnessSkills(deps)).toBe(0);
      });
    } finally {
      // sharedEngine disconnected in afterAll
    }
  }, 60_000);
});
