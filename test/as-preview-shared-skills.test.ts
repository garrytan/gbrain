/**
 * The shared-skills catalog, policy and tool envelope decided read visibility on the bare `remote` flag, which a local
 * `gbrain <op> --as <member>` preview runs with false, so every read answered the preview as the trusted local CLI:
 * private heads and older private revisions came back, an owner-only source's skills were listed, files addressed to
 * the local writer were delivered, the tool envelope named every operation, and the mcp.publish_skills gate, the
 * skill_publisher capability and the host-only retention refusal never applied. Each case compares the member's remote
 * key, the `--as` preview and the trusted local caller; the preview answers what the member's key does (or, where a
 * preview cannot know the member's credential, refuses), and the remote and local callers keep their own answers.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { activateSharedSkillPersistence } from '../src/core/persistence/skill-activation.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { submitSharedSkillMutation } from '../src/core/shared-skills/publication.ts';
import { setSharedSkillPolicy as approvePolicy } from '../src/core/shared-skills/policy.ts';
import type { SharedSkillFileInput, SharedSkillPolicy } from '../src/core/shared-skills/model.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { asCliCall, asText } from './helpers/as-cli.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const dir = mkdtempSync(join(tmpdir(), 'gbrain-as-shared-skills-'));
const home = join(dir, 'home');
const TOOLS = ['tool:put_page', 'tool:get_skill_retention', 'tool:get_skill_policy'];
const policy: SharedSkillPolicy = { version: 1, enabled: true, classes: ['prose', 'reference', 'asset', 'script'],
  audiences: ['readers', 'local_cli'], requirements: TOOLS, allow_follow: true };
const prose = (name: string, body: string, extra: Partial<SharedSkillFileInput> = {}, fm = ''): SharedSkillFileInput => ({
  path: `skills/${name}/SKILL.md`, content: `---\nname: ${name}\ndescription: A synthetic fixture\ntriggers: [example task]\n${fm}---\n\n${body}\n`, file_class: 'prose', depends_on: [], ...extra });

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

for (const kind of testBackends()) {
  describe(`--as shared skills read policy (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let local: OperationContext;
    let bob: Caller;
    let ownerCaller: Caller;
    let incarnation: Record<string, string>;
    let oldPrivateRevision = '';
    const revisions: Record<string, string> = {};

    const bobCall = (auth: Caller, op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await dispatchToolCall(engine, op, { ...params }, { remote: true, transport: 'http', auth, sourceId: 'default' }));
    });
    const remote = (op: string, params: Record<string, unknown> = {}) => bobCall(bob, op, params);
    const as = (op: string, params: Record<string, unknown> = {}) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await asCliCall(engine, MEMBER, op, params));
    });
    const localCall = (op: string, params: Record<string, unknown> = {}) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await dispatchToolCall(engine, op, { ...params }, { remote: false, sourceId: 'default' }));
    });
    const names = (text: string) => [...new Set([...text.matchAll(/"name":\s*"(zq-[a-z-]+)"/g)].map(m => m[1]))].sort();

    async function put(sourceId: string, name: string, files: SharedSkillFileInput[], extra: Record<string, unknown> = {}) {
      const [head] = await engine.executeRaw<{ revision: string }>('SELECT revision FROM shared_skill_heads WHERE source_id=$1 AND name=$2', [sourceId, name]);
      const result = await submitSharedSkillMutation({ ...local, sourceId }, 'put_skill', { request_id: randomUUID(), expected_revision: head?.revision ?? null,
        source_id: sourceId, source_incarnation: incarnation[sourceId], pack_id: 'example-pack', name, files, ...extra });
      return result.revision as string;
    }

    // Read the URL before withEnv clears it: reading it inside the callback gave the postgres arm no URL, so it ran PGLite.
    const databaseUrl = kind === 'postgres' ? process.env.DATABASE_URL : undefined;
    beforeAll(async () => withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined }, async () => {
      if (kind === 'postgres' && !databaseUrl) throw new Error('the postgres arm needs DATABASE_URL');
      const isolated = await isolatedSharedSkillsEngine(databaseUrl);
      engine = isolated.engine; close = isolated.close;
      // A page in the default source, before shared-skill persistence is active, so the call's source resolves to default and not to the one other source.
      await engine.putPage('notes/zq-anchor', { type: 'note', title: 'Zq anchor', compiled_truth: 'Keeps the default source populated.', timeline: '' });
      const roots: Record<string, string> = { default: join(dir, 'default'), ownersrc: join(dir, 'ownersrc') };
      mkdirSync(roots.default, { recursive: true }); mkdirSync(roots.ownersrc, { recursive: true });
      await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [roots.default, 'default']);
      await engine.executeRaw(`INSERT INTO sources(id,name,local_path,config) VALUES($1,$2,$3,'{"owner_only":true}'::jsonb)`, ['ownersrc', 'Owner only fixtures', roots.ownersrc]);
      await claimWorktree(engine, 'default', roots.default); await claimWorktree(engine, 'ownersrc', roots.ownersrc);
      // A federated owner-only source with no skill until the last case puts one (a source cannot be added once persistence is active).
      mkdirSync(join(dir, 'fedowner'), { recursive: true });
      await engine.executeRaw(`INSERT INTO sources(id,name,local_path,config) VALUES($1,$2,$3,'{"federated":true,"owner_only":true}'::jsonb)`, ['fedowner', 'Federated owner only', join(dir, 'fedowner')]);
      await claimWorktree(engine, 'fedowner', join(dir, 'fedowner'));
      await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
      await engine.setConfig('mcp.publish_skills', 'true');
      await registerLocalWriter(engine, 'cli');
      local = { engine, config: { engine: kind }, remote: false, sourceId: 'default', dryRun: false, logger: { info() {}, warn() {}, error() {} } } as OperationContext;
      incarnation = Object.fromEntries((await engine.executeRaw<{ id: string; incarnation: string }>('SELECT id, incarnation FROM sources')).map(r => [r.id, r.incarnation]));
      for (const m of [OWNER, MEMBER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      const caller = async (name: string, member: string, scopes: string[]): Promise<Caller> => {
        const minted = await mintLegacyToken(engine, { name, scopes, sourceGrant: ['default', 'ownersrc'], takesHolders: ['world'] });
        await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
        return { token: '', clientId: name, principal: { kind: 'legacy_token', id: minted.id }, member: { id: member, groups: [] }, sourceId: 'default',
          allowedSources: ['default', 'ownersrc'], hasSourceGrant: true, scopes, readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
      };
      bob = await caller('as-skills-bob', MEMBER, ['read']);
      ownerCaller = await caller('as-skills-owner', OWNER, ['read']);
      for (const id of ['default', 'ownersrc']) await approvePolicy({ ...local, sourceId: id }, id, policy, null);
      revisions['zq-public'] = await put('default', 'zq-public', [prose('zq-public', 'Public instructions')]);
      await put('default', 'zq-private', [prose('zq-private', 'Private instructions')], { private: true });
      oldPrivateRevision = await put('default', 'zq-history', [prose('zq-history', 'Private first draft')], { private: true });
      revisions['zq-history'] = await put('default', 'zq-history', [prose('zq-history', 'Public second draft')]);
      await put('default', 'zq-local-only', [prose('zq-local-only', 'Only the local writer', { audience: ['local_cli'] })]);
      await put('default', 'zq-tools', [prose('zq-tools', 'Uses tools', {}, `tools: [put_page, get_skill_retention, get_skill_policy]\n`)], { requirements: TOOLS });
      await put('ownersrc', 'zq-owner-src', [prose('zq-owner-src', 'In an owner-only source')]);
    }), 240_000);
    afterAll(async () => { await disposePersistenceConsumer(engine); await close?.(); });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    /** The structured payload of a reply: a bare JSON reply, else the structured block of a tool result, else its text. */
    const parse = (text: string): Record<string, any> => {
      const lines = text.split('\n');
      for (const candidate of [text, lines[lines.length - 2] ?? '', lines.slice(0, -2).join('\n')]) {
        try { const value = JSON.parse(candidate); if (value && typeof value === 'object') return value; } catch { /* next */ }
      }
      return {};
    };
    const code = (text: string) => { const r = parse(text); return typeof r.error === 'string' ? r.error : null; };
    const trusted = (op: string, params: Record<string, unknown> = {}) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await asCliCall(engine, undefined as unknown as string, op, params));
    });
    const listed = (text: string) => ((parse(text).skills ?? []) as Array<{ name: string }>).map(s => s.name).sort();
    const gate = async (value: string, run: () => Promise<void>) => {
      await engine.setConfig('mcp.publish_skills', value);
      try { await run(); } finally { await engine.setConfig('mcp.publish_skills', 'true'); }
    };

    test('list_skills v2 hides private heads and files addressed to the local writer from the member and the preview, not from the trusted caller', async () => {
      const member = listed(await remote('list_skills', { schema_version: 2 }));
      expect(member).toEqual(['zq-history', 'zq-public', 'zq-tools']);
      expect(listed(await as('list_skills', { schema_version: 2 }))).toEqual(member);
      expect(listed(await localCall('list_skills', { schema_version: 2 }))).toEqual(['zq-history', 'zq-local-only', 'zq-private', 'zq-public', 'zq-tools']);
    });

    test('list_skills v2 lists an owner-only source to the owner (key and preview) and to neither the member key nor the member preview', async () => {
      const params = { schema_version: 2, source_id: 'ownersrc' };
      expect(listed(await remote('list_skills', params))).toEqual([]);
      expect(listed(await as('list_skills', { ...params, source: 'ownersrc' }))).toEqual([]);
      expect(listed(await bobCall(ownerCaller, 'list_skills', params))).toEqual(['zq-owner-src']);
      expect(listed(await withEnv({ GBRAIN_HOME: home }, async () => asText(await asCliCall(engine, OWNER, 'list_skills', { ...params, source: 'ownersrc' }))))).toEqual(['zq-owner-src']);
      // The preview's own source floor never lists the owner-only source for the member either.
      expect(await as('list_skills', { schema_version: 2 })).not.toContain('zq-owner-src');
    });

    test('get_skill v2 of an older private revision is unavailable to the member and the preview and readable by the trusted caller', async () => {
      const params = { schema_version: 2, name: 'zq-history', revision: oldPrivateRevision };
      expect(code(await remote('get_skill', params))).toBe('revision_unavailable');
      expect(code(await as('get_skill', params))).toBe('revision_unavailable');
      expect(parse(await localCall('get_skill', params)).private).toBe(true);
    });

    test('get_skill v2 of a skill the member cannot read is not found for the preview as for the member', async () => {
      for (const name of ['zq-private', 'zq-local-only']) {
        const params = { schema_version: 2, name };
        expect(code(await remote('get_skill', params))).toBe('skill_not_found');
        expect(code(await as('get_skill', params))).toBe('skill_not_found');
        expect(code(await localCall('get_skill', params))).toBeNull();
      }
    });

    test('the publish gate refuses the preview as it refuses the member, and the trusted caller reads on', async () => {
      await gate('false', async () => {
        for (const op of ['list_skills', 'get_skill']) {
          const params = op === 'get_skill' ? { schema_version: 2, name: 'zq-public' } : { schema_version: 2 };
          expect(code(await remote(op, params))).toBe('permission_denied');
          expect(code(await as(op, params))).toBe('permission_denied');
          expect(code(await localCall(op, params))).toBeNull();
        }
        const status = { schema_version: 2, source_id: 'default' };
        expect(parse(await remote('list_skills', status)).source_status ?? null).toBeNull();
        expect(parse(await as('list_skills', status)).source_status ?? null).toBeNull();
      });
    });

    test('the tool envelope names the tools the member key can call, for the preview as for the member, and every tool for the trusted caller', async () => {
      const params = { schema_version: 2, name: 'zq-tools' };
      const member = parse(await remote('get_skill', params));
      const preview = parse(await as('get_skill', params));
      const local = parse(await localCall('get_skill', params));
      expect(member.unavailable_tools).toEqual(['get_skill_policy', 'get_skill_retention', 'put_page']);
      expect(preview.usable_tools).toEqual(member.usable_tools);
      expect(preview.unavailable_tools).toEqual(member.unavailable_tools);
      expect(preview.unavailable_requirements).toEqual(member.unavailable_requirements);
      expect(preview.usable).toBe(member.usable);
      expect(local.usable_tools.length).toBe(3);
      // The catalog entry of the same skill carries the same envelope.
      const entry = (text: string) => (parse(text).skills as Array<Record<string, unknown>>).find(s => s.name === 'zq-tools')!;
      const memberEntry = entry(await remote('list_skills', { schema_version: 2 }));
      const previewEntry = entry(await as('list_skills', { schema_version: 2 }));
      expect(previewEntry.usable_tools).toEqual(memberEntry.usable_tools);
      expect(previewEntry.unavailable_tools).toEqual(memberEntry.unavailable_tools);
      expect(previewEntry.audience).toEqual(memberEntry.audience);
    });

    test('the v1 catalog answers the preview as the member (skills directory and publish gate), not as the trusted caller', async () => {
      const member = await remote('list_skills');
      const preview = await as('list_skills');
      expect(code(preview)).toBe(code(member));
      expect(parse(preview).message ?? null).toBe(parse(member).message ?? null);
      await gate('false', async () => {
        expect(code(await remote('list_skills'))).toBe('permission_denied');
        expect(code(await as('list_skills'))).toBe('permission_denied');
        expect(code(await trusted('list_skills'))).not.toBe('permission_denied');
      });
    });

    test('get_skill_policy is refused to the preview as to a member without skill_publisher, and the trusted caller reads the policy', async () => {
      const params = { source_id: 'default' };
      expect(code(await remote('get_skill_policy', params))).toBe('permission_denied');
      const preview = await as('get_skill_policy', params);
      expect(code(preview)).toBe('permission_denied');
      expect(preview).toContain('skill_publisher');
      expect(preview).not.toContain('"policy"');
      expect([...parse(await localCall('get_skill_policy', params)).policy.audiences].sort()).toEqual(['local_cli', 'readers']);
    });

    test('get_skill_retention is refused to the preview with the host-only refusal, and the trusted caller reads the counts', async () => {
      const preview = await as('get_skill_retention', { source_id: 'default' });
      expect(code(preview)).toBe('permission_denied');
      expect(preview).toContain('trusted local brain operator');
      expect(preview).not.toContain('brain_retained');
      expect(parse(await trusted('get_skill_retention', { source_id: 'default' })).retained_revisions).toBeGreaterThan(0);
    });

    test('prune_skill_revisions reports only the pruned count to the preview and the full status to the trusted caller', async () => {
      const preview = parse(await as('prune_skill_revisions', { source_id: 'default' }));
      expect(Object.keys(preview)).toEqual(['pruned_revisions']);
      expect(Object.keys(parse(await trusted('prune_skill_revisions', { source_id: 'default' }))).sort()).toContain('brain_retained_revisions');
    });

    test('a refused publication names no other skill to the preview (the bounded text a remote caller gets) and names them to the trusted caller', async () => {
      const shared = (audience: string[], name: string): SharedSkillFileInput[] => [
        { ...prose(name, `Uses ${name}`), depends_on: ['skills/conventions/zq-shared.md'] },
        { path: 'skills/conventions/zq-shared.md', content: 'Shared guidance\n', file_class: 'reference', depends_on: [], audience },
      ];
      await withEnv({ GBRAIN_HOME: home }, () => put('default', 'zq-dep-a', shared(['local_cli'], 'zq-dep-a')));
      const submit = (name: string, run: (params: Record<string, unknown>) => Promise<string>) => run({ request_id: randomUUID(), expected_revision: null,
        source_id: 'default', source_incarnation: incarnation.default, pack_id: 'example-pack', name, files: shared(['readers'], name) });
      const refused = async (text: string) => { expect(code(text)).toBe('local_conflict'); return String(parse(text).message); };
      const previewMessage = await refused(await submit('zq-dep-b', params => as('put_skill', params)));
      const localMessage = await refused(await submit('zq-dep-b', params => localCall('put_skill', params)));
      expect(previewMessage).not.toContain('zq-dep-a');
      expect(previewMessage).toContain('in 1 other skill that already holds it');
      expect(localMessage).toContain('zq-dep-a');
    });
    test('the membership operations hand the preview the member\'s catalog: no private, owner-only or local-writer skill', async () => {
      const joined = await as('join_brain', { adapter: 'generic', follow_policy: { approved: true } });
      expect(listed(joined)).toContain('zq-public');
      for (const name of ['zq-private', 'zq-owner-src', 'zq-local-only']) expect(joined).not.toContain(name);
      const synced = await as('sync_brain_skills', { installation_id: parse(joined).installation_id, enrollment_epoch: parse(joined).enrollment_epoch });
      for (const name of ['zq-private', 'zq-owner-src', 'zq-local-only']) expect(synced).not.toContain(name);
    });

    // Last in the file: the skill in the federated source would widen the trusted local caller's catalog the cases above pin.
    // Each of the two cases below calls fedFixture() itself, so either runs alone; the first call builds it, the second reuses it.
    let fedFixtureOnce: Promise<Caller[]> | undefined;
    const fedFixture = (): Promise<Caller[]> => fedFixtureOnce ??= (async () => {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        await approvePolicy({ ...local, sourceId: 'fedowner' }, 'fedowner', policy, null);
        await put('fedowner', 'zq-fed-owner', [prose('zq-fed-owner', 'In a federated owner-only source')]);
      });
      const key = async (name: string, grant: string[] | undefined): Promise<Caller> => {
        const minted = await mintLegacyToken(engine, { name, scopes: ['read'], sourceGrant: grant, takesHolders: ['world'] });
        await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
        return { token: '', clientId: name, principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] }, sourceId: 'default',
          ...(grant ? { allowedSources: grant, hasSourceGrant: true } : { hasSourceGrant: false }), scopes: ['read'], readsUnscoped: false,
          createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
      };
      return [await key('as-skills-bob-fed', ['default', 'fedowner']), await key('as-skills-bob-floor', undefined)];
    })();
    test('a federated owner-only source is listed to the owner and to neither a member key with a grant nor one with no grant', async () => {
      const fedKeys = await fedFixture();
      // The owner reads it, so the skill exists and each exclusion is the read policy, not a missing head.
      expect(await withEnv({ GBRAIN_HOME: home }, async () => asText(await asCliCall(engine, OWNER, 'list_skills', { schema_version: 2 })))).toContain('zq-fed-owner');
      for (const params of [{}, { schema_version: 2 }]) for (const k of fedKeys) expect(await bobCall(k, 'list_skills', params)).not.toContain('zq-fed-owner');
    });

    test('the preview leaves a federated owner-only source out of the catalog when the member floor holds one source', async () => {
      const fedKeys = await fedFixture();
      expect(fedKeys.length).toBe(2);
      // The owner reads it, so the skill exists and the preview's exclusion is the read policy, not a missing head.
      expect(await withEnv({ GBRAIN_HOME: home }, async () => asText(await asCliCall(engine, OWNER, 'list_skills', { schema_version: 2 })))).toContain('zq-fed-owner');
      for (const params of [{}, { schema_version: 2 }]) expect(await as('list_skills', params)).not.toContain('zq-fed-owner');
      const get = { schema_version: 2, name: 'zq-fed-owner', source_id: 'fedowner' };
      expect(code(await as('get_skill', get))).toBe(code(await bobCall(fedKeys[0]!, 'get_skill', get)));
      expect(listed(await as('list_skills', { schema_version: 2 }))).toEqual(listed(await remote('list_skills', { schema_version: 2 })));
    });
  });
}
