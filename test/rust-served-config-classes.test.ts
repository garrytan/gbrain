/**
 * The config read classes and the source-registry and config guard a member key meets on the served wire (multi-user
 * trunk; ruling EMBER-mu2-srcconfig-A:0335-PST).
 *
 * 1. Protects:
 *    - every config key the registries list has a read class (served/remote-config-classes.ts): a key gbrain reads
 *      that no row classes is owner-only, so it is refused to a member key; this guard makes a new key fail here
 *      until a reviewer gives it a class;
 *    - the pinned classes: policy approvals, the owner token lists and provider keys are owner-only; a per-source key is
 *      readable only for a source in the grant; an unclassed key is refused;
 *    - the guard runs only for a member-key caller on a remote call: a local caller, an owner token and the owner's
 *      own process run every read unchanged;
 *    - a refused read never reaches the engine, and its refusal has one shape for a CLI and an MCP caller.
 * 2. Fails on: a registered key with no class, a widened owner-only class, a guard that runs for a caller without
 *    the member-key mark, or a refused read that still touches the engine.
 * 3. Seam: none: the class table, the guard and the ambient caller marks, with a recording engine stand-in.
 *    The served wire proof is test/rust-served-member-source-config.serial.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { KNOWN_CONFIG_KEYS, KNOWN_CONFIG_KEY_PREFIXES } from '../src/core/config.ts';
import { ENUMERATED_TEMPLATE_PREFIXES, INTERNAL_CONFIG_STATE } from './helpers/config-reader-registry.ts';
import { CONFIG_CLASS_ROWS, configClassRow, memberMayReadConfig, memberMayReadConfigValue } from '../src/core/rust-engine/served/remote-config-classes.ts';
import { REGISTRY_GUARD_MEMBERS, registryReadRefusal, remoteRegistryGuard } from '../src/core/rust-engine/served/remote-registry-guard.ts';
import { withMemberKeyCaller } from '../src/core/rust-engine/served/member-key-caller.ts';
import { withMemberClaim } from '../src/core/member-claim.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { cliRenderContext, toAgentError } from '../src/core/agent-output.ts';

const GRANT = new Set(['default', 'team-open']);
const CLAIM = { clientId: 'legacy_token:bob', sourceId: 'default', allowedSources: ['default', 'team-open'] };

describe('config read classes for a member key', () => {
  test('every key the config registries list has a read class', () => {
    const listed = [...KNOWN_CONFIG_KEYS, ...KNOWN_CONFIG_KEY_PREFIXES, ...INTERNAL_CONFIG_STATE.map(s => s.key), ...ENUMERATED_TEMPLATE_PREFIXES.map(p => p.prefix)];
    expect(listed.length).toBeGreaterThan(600);
    expect(listed.filter(key => !configClassRow(key))).toEqual([]);
  });

  test('every row is unique and says why', () => {
    const ids = CONFIG_CLASS_ROWS.map(r => `${r.prefix ? 'prefix' : 'key'}:${r.key}`);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
    expect(CONFIG_CLASS_ROWS.filter(r => !r.why.trim()).map(r => r.key)).toEqual([]);
  });

  test('the pinned classes', () => {
    const read = (key: string, grant: ReadonlySet<string> = GRANT) => memberMayReadConfig(key, grant);
    expect({
      approvalOwner: read('policy.approved.owner'), approvalCompany: read('policy.approved.company'), approvalIndex: read('policy.approval.by.abc'),
      ownerTokens: read('rust_server.owner_token_ids'), ownerTokenExpiry: read('rust_server.owner_token_expires'), probeTokens: read('rust_server.probe_token_ids'),
      providerKey: read('openai_api_key'), databaseUrl: read('database_url'), ledgerIndex: read('ledger.dispatched.0123abcd'),
      mentionSlugs: read('mentions.exclude_slugs'), aliasDeny: read('mentions.alias_deny'), orphanSlugs: read('orphans.exclude_slugs'), mentionTypes: read('mentions.entity_types'),
      decide: read('decide.slots.rerank.mode'), pricing: read('pricing.overrides'),
      outOfGrant: read('transcripts.archive.audience.team-secret'), inGrant: read('transcripts.archive.audience.team-open'),
      outOfGrantOnly: read('transcripts.archive.audience.team-secret', new Set(['team-secret'])),
      searchMode: read('search.mode'), enforcement: read('policy.enforcement'), toolMap: read('policy.tool_map'), defaultSource: read('sources.default'),
      otherSourcesKey: read('sources.archive_after_days'), unclassed: read('zz_unclassed.example'),
      unregisteredUnderMember: read('secrets.connector_token'), unregisteredUnderSearch: read('trust.zz_unregistered_token'),
      registeredUnderMember: read('secrets.on_write'), templateUnderMember: read('models.zz_task_override'), internalMember: read('access.serves_since'),
    }).toEqual({
      approvalOwner: false, approvalCompany: false, approvalIndex: false,
      ownerTokens: false, ownerTokenExpiry: false, probeTokens: false,
      providerKey: false, databaseUrl: false, ledgerIndex: false,
      mentionSlugs: false, aliasDeny: false, orphanSlugs: false, mentionTypes: true,
      decide: false, pricing: false,
      outOfGrant: false, inGrant: true,
      outOfGrantOnly: true,
      searchMode: true, enforcement: true, toolMap: true, defaultSource: true,
      otherSourcesKey: false, unclassed: false,
      unregisteredUnderMember: false, unregisteredUnderSearch: false,
      registeredUnderMember: true, templateUnderMember: true, internalMember: true,
    });
    expect(configClassRow('zz_unclassed.example')).toBeUndefined();
    expect([
      memberMayReadConfigValue('sources.default', 'team-secret', GRANT), memberMayReadConfigValue('sources.default', ' team-open ', GRANT),
      memberMayReadConfigValue('sources.default', null, GRANT), memberMayReadConfigValue('search.mode', 'team-secret', GRANT),
    ]).toEqual([false, true, true, true]);
  });
});

describe('the source-registry and config guard', () => {
  /** A recording engine stand-in: every member answers `answer(member)` and records the call. */
  const recorder = () => {
    const calls: string[] = [];
    const engine = {
      readSourceRow: async (id: string) => { calls.push(`readSourceRow:${id}`); return { id, local_path: `/srv/${id}` }; },
      listGuestSourceIds: async (ids: string[]) => { calls.push(`listGuestSourceIds:${ids.join(',')}`); return []; },
    };
    const plain = (member: string, answer: unknown) => async (...args: unknown[]) => { calls.push(`${member}(${JSON.stringify(args)})`); return answer; };
    return { calls, engine, plain };
  };
  const asMemberKey = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withMemberClaim(CLAIM, () => withMemberKeyCaller(true, fn)));
  const settle = (p: Promise<unknown>) => p.then(v => ({ ok: v }), (e: { code?: string; reason?: string }) => ({ err: `${e.code}:${e.reason}` }));

  test('cuts exactly the seven source-registry and config reads', () => {
    expect([...REGISTRY_GUARD_MEMBERS].sort()).toEqual(['getConfig', 'getConfigValues', 'getSourceStrictness', 'hasGuestSource', 'listConfigKeys', 'listSourceLocalPaths', 'readSourceRow']);
    const { engine, plain } = recorder();
    for (const member of ['getWorktreeBinding', 'readOwnerOnlySourceConfig', 'readScopeSourceConfigs', 'getPage']) {
      expect(remoteRegistryGuard(engine, member, plain(member, null))).toBeUndefined();
    }
  });

  test('a member key: out-of-grant sources read as missing and owner-only keys are refused before the engine', async () => {
    const { calls, engine, plain } = recorder();
    const guard = (member: string, answer: unknown) => remoteRegistryGuard(engine, member, plain(member, answer))!;
    const got = await asMemberKey(async () => ({
      rowOut: await settle(guard('readSourceRow', { id: 'team-secret' })('team-secret')),
      rowIn: await settle(guard('readSourceRow', { id: 'team-open' })('team-open')),
      strictOut: await settle(guard('getSourceStrictness', true)('team-secret')),
      paths: await settle(guard('listSourceLocalPaths', ['/srv/team-secret', '/srv/team-open', '/srv/default', '/srv/team-open'])()),
      guest: await settle(guard('hasGuestSource', true)()),
      ownerKey: await settle(guard('getConfig', 'secret')('rust_server.owner_token_ids')),
      approval: await settle(guard('getConfig', 'secret')('policy.approved.owner')),
      valuesOut: await settle(guard('getConfigValues', [])(['search.mode', 'transcripts.archive.audience.team-secret'])),
      valuesBad: await settle(guard('getConfigValues', [])('search.mode')),
      listed: await settle(guard('listConfigKeys', ['transcripts.archive.audience.team-open', 'transcripts.archive.audience.team-secret'])('transcripts.archive.audience.')),
    }));
    const REFUSED = 'permission_denied:read_out_of_scope';
    expect(got).toEqual({
      rowOut: { ok: null }, rowIn: { ok: { id: 'team-open' } }, strictOut: { ok: false },
      paths: { ok: ['/srv/team-open', '/srv/default'] }, guest: { ok: false },
      ownerKey: { err: REFUSED }, approval: { err: REFUSED }, valuesOut: { err: REFUSED }, valuesBad: { err: REFUSED },
      listed: { ok: ['transcripts.archive.audience.team-open'] },
    });
    expect(calls.filter(c => /^(getConfig|getConfigValues|readSourceRow|getSourceStrictness|hasGuestSource)\(/.test(c))).toEqual(['readSourceRow(["team-open"])']);
    expect(calls).toContain('listGuestSourceIds:default,team-open');
  });

  test('a caller without the member-key mark runs every read unchanged', async () => {
    const { calls, engine, plain } = recorder();
    const guarded = remoteRegistryGuard(engine, 'getConfig', plain('getConfig', 'secret'))!;
    const rows = remoteRegistryGuard(engine, 'readSourceRow', plain('readSourceRow', { id: 'team-secret' }))!;
    const got = {
      local: await withRemoteCaller(false, () => withMemberKeyCaller(true, () => settle(guarded('rust_server.owner_token_ids')))),
      remoteOwner: await withRemoteCaller(true, () => withMemberClaim(CLAIM, () => settle(guarded('rust_server.owner_token_ids')))),
      inProcess: await settle(guarded('policy.approved.owner')),
      rowRemoteOwner: await withRemoteCaller(true, () => settle(rows('team-secret'))),
    };
    expect(got).toEqual({ local: { ok: 'secret' }, remoteOwner: { ok: 'secret' }, inProcess: { ok: 'secret' }, rowRemoteOwner: { ok: { id: 'team-secret' } } });
    expect(calls).toEqual(['getConfig(["rust_server.owner_token_ids"])', 'getConfig(["rust_server.owner_token_ids"])', 'getConfig(["policy.approved.owner"])', 'readSourceRow(["team-secret"])']);
  });

  test('the key list keeps a default-source key only when its value was read and names a granted source', async () => {
    const run = (values: Array<{ key: string; value: string }>) => {
      const engine = { getConfigValues: async () => values };
      const listed = remoteRegistryGuard(engine, 'listConfigKeys', async () => ['sources.default', 'search.mode'])!;
      return asMemberKey(() => listed('') as Promise<string[]>);
    };
    expect({
      granted: await run([{ key: 'sources.default', value: 'team-open' }]),
      outside: await run([{ key: 'sources.default', value: 'team-secret' }]),
      goneMeanwhile: await run([]),
    }).toEqual({ granted: ['sources.default', 'search.mode'], outside: ['search.mode'], goneMeanwhile: ['search.mode'] });
  });

  test('a call run with the mark cleared runs unchanged, even inside a member key\'s call', async () => {
    const { engine, plain } = recorder();
    const guarded = remoteRegistryGuard(engine, 'getConfig', plain('getConfig', 'secret'))!;
    const got = await asMemberKey(async () => ({
      member: await settle(guarded('rust_server.owner_token_ids')),
      cleared: await withMemberKeyCaller(false, () => settle(guarded('rust_server.owner_token_ids'))),
    }));
    expect(got).toEqual({ member: { err: 'permission_denied:read_out_of_scope' }, cleared: { ok: 'secret' } });
  });

  test('a refused read has one shape, the same for a CLI and an MCP caller', () => {
    const shape = (e: unknown, transport: 'cli' | 'stdio' | 'http') => {
      const env = toAgentError(e, { transport, op: 'search', mutating: false, idempotent: true, outcome: 'failed', render: cliRenderContext() });
      return { code: env.code, reason: env.reason, message: env.message, suggestion: env.suggestion, why: env.why, detail: env.detail, retryable: env.retryable };
    };
    const refusal = registryReadRefusal('getConfig', 'the config key is owner-only or names a source outside the grant');
    const cli = shape(refusal, 'cli');
    expect(cli).toEqual({
      code: 'permission_denied', reason: 'read_out_of_scope',
      message: 'getConfig was refused for this member key: the config key is owner-only or names a source outside the grant, so nothing was read.',
      suggestion: 'A member key reads only the settings and sources its grant covers; the brain owner reads the rest.',
      why: 'the config key is owner-only or names a source outside the grant', detail: 'member=getConfig via=served caller=member_key read=nothing', retryable: false,
    });
    expect([shape(refusal, 'stdio'), shape(refusal, 'http')]).toEqual([cli, cli]);
  });
});
