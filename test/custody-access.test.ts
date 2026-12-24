/**
 * What programs can learn over MCP about stored credentials, on every way in: stdio, `gbrain call`, the OAuth server and
 * the server for access tokens. In-memory PGLite, and Postgres too when DATABASE_URL is set.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { __trustFoldersAboveForTest } from '../src/core/custody/native.ts';
import { addMember, bindCredential, disableMember } from '../src/core/access/members.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { operations } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall, type DispatchOpts } from '../src/mcp/dispatch.ts';
import { stdioVisibleTools } from '../src/mcp/server.ts';
import { cleanMachines, machine, piped } from './helpers/custody-home.ts';
import { callTool, rpc, startLegacyHttp, startServeHttp, type LiveLegacyHttp, type LiveServeHttp } from './helpers/live-mcp-servers.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { envForFile } from './helpers/with-env.ts';

const url = process.env.DATABASE_URL, backends = testBackends();
const m = machine();
envForFile(m.env);

const OPS = ['credentials_list', 'credentials_status'];
const SECRET = 'synthetic-value-0123456789abcdef-canary', DESCRIPTION = 'canary description';
const FILES = { ready: join(m.home, 'keys', 'ready.txt'), other: join(m.home, 'keys', 'other-canary-name.txt'), gone: join(m.home, 'keys', 'gone.txt') };
const policyFile = join(m.gbrain, 'custody-policy.yaml'), audit = join(m.gbrain, 'audit');

type Named = { id: string; type?: string; path?: string };
const grant = (principal: string, items: Named[], more = ''): string =>
  `  - principal: ${principal}\n    credentials:\n${items.map(item => `      - id: ${item.id}\n        type: ${item.type ?? 'secret_file'}\n        source: { path: ${item.path ?? FILES[item.id as keyof typeof FILES] ?? '/nowhere'} }\n`).join('')}    actions: [metadata]\n${more}`;
const policy = (...grants: string[]): void => writeFileSync(policyFile, `version: 1\n${grants.length ? `grants:\n${grants.join('')}` : ''}`, { mode: 0o600 });
const auditLines = (): Array<Record<string, unknown>> => (existsSync(audit) ? readdirSync(audit) : []).filter(name => name.startsWith('custody-')).flatMap(name => readFileSync(join(audit, name), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)).filter(line => 'outcome' in line);

type Wire = { content: Array<{ text?: string }>; isError?: boolean; _meta?: unknown };
const bodyOf = (out: Wire): any => JSON.parse(out.content[0]!.text!);
/** What the caller gets, without the parts that differ in every call. */
const masked = (out: Wire): string => JSON.stringify(out).replace(/"(?:request_id|trace_id|at)":"[^"]*"/g, '""');

beforeAll(async () => {
  __trustFoldersAboveForTest(m.root);
  await m.init();
  mkdirSync(join(m.home, 'keys'), { mode: 0o700 });
  for (const [id, path] of Object.entries(FILES)) {
    const value = `${SECRET}-${id}`;
    if (id !== 'gone') writeFileSync(path, value, { mode: 0o600 });
    const done = await m.run(['put', id, '--type', 'secret_file', '--stdin', '--source', path], piped(value));
    expect([id, done.exit, done.json.code]).toEqual([id, 0, undefined]);
  }
});
afterAll(() => { __trustFoldersAboveForTest(null); cleanMachines(); });
afterEach(() => rmSync(policyFile, { force: true }));

for (const kind of backends) describe(kind, () => {
  let engine: BrainEngine, close: () => Promise<void>, oauth: LiveServeHttp, legacy: LiveLegacyHttp;
  const local = (name: string, params: Record<string, unknown> = {}, more: Partial<DispatchOpts> = {}): Promise<Wire> =>
    dispatchToolCall(engine, name, params, { remote: true, transport: 'stdio', sourceId: 'default', ...more }) as Promise<Wire>;
  const call = (name: string, params: Record<string, unknown> = {}): Promise<Wire> => local(name, params, { remote: false, transport: undefined });
  const provider = () => new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const token = async (name: string, allowedOperations?: string[], scopes = ['read']): Promise<{ id: string; token: string; principal: string }> => {
    const made = await mintLegacyToken(engine, { name, scopes, takesHolders: ['world'], ...(allowedOperations ? { allowedOperations } : {}) });
    return { ...made, principal: `mcp:legacy_token:${made.id}` };
  };
  const client = async (name: string, allowedOperations?: string[], scopes = 'read'): Promise<{ id: string; token: string; principal: string }> => {
    const made = await provider().registerClientManual(name, ['client_credentials'], scopes, []);
    if (allowedOperations) await engine.executeRaw('UPDATE oauth_clients SET allowed_operations = $1 WHERE client_id = $2', [allowedOperations, made.clientId]);
    return { id: made.clientId, token: (await provider().exchangeClientCredentials(made.clientId, made.clientSecret!)).access_token, principal: `mcp:oauth_client:${made.clientId}` };
  };
  const listed = async (base: string, bearer: string): Promise<string[]> => ((await rpc(base, bearer, 'tools/list')).body.result.tools as Array<{ name: string }>).map(tool => tool.name);
  const listedLocally = async (member?: string): Promise<string[]> => (await stdioVisibleTools(engine, operations, member)).map(op => op.name);
  const servers = () => [oauth.base, legacy.base];

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(url!));
    else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
    oauth = await startServeHttp(engine);
    legacy = await startLegacyHttp(engine);
  }, 240_000);
  afterAll(async () => { legacy?.close(); await oauth?.close(); await close?.(); }, 60_000);

  test('the local pipe and gbrain call need a grant, and lose it with the grant', async () => {
    for (const way of [local, call]) {
      expect(bodyOf(await way('credentials_list'))).toEqual({ credentials: [] });
      policy(grant('mcp-stdio', [{ id: 'ready' }, { id: 'gone' }]));
      expect(bodyOf(await way('credentials_list'))).toEqual({ credentials: [{ id: 'gone', type: 'secret_file', state: 'unavailable' }, { id: 'ready', type: 'secret_file', state: 'ready' }] });
      expect(bodyOf(await way('credentials_status', { id: 'ready' }))).toEqual({ id: 'ready', type: 'secret_file', state: 'ready' });
      policy();
      expect(bodyOf(await way('credentials_status', { id: 'ready' }))).toMatchObject({ code: 'credential_unavailable' });
      rmSync(policyFile);
    }
  });

  test('nothing is listed without a way to use it', async () => {
    const admin = await token(`${kind}-admin`, undefined, ['read', 'write', 'admin']), none = await token(`${kind}-none`, ['search']), adminClient = await client(`${kind}-admin`, undefined, 'read admin');
    policy(grant(admin.principal, [{ id: 'ready' }]), grant(none.principal, [{ id: 'ready' }]), grant(adminClient.principal, [{ id: 'ready' }]));
    expect((await listedLocally()).filter(name => OPS.includes(name))).toEqual([]);
    for (const [base, bearer] of [[oauth.base, admin.token], [oauth.base, none.token], [oauth.base, adminClient.token], [legacy.base, admin.token], [legacy.base, none.token]] as const) {
      expect((await listed(base, bearer)).filter(name => /^credentials_|custody/.test(name))).toEqual([]);
      // A token with a list gets this server's answer for any operation outside it; one without a list isn't approved by name either.
      const { code, message } = bodyOf(await callTool(base, none.token, 'get_page', { slug: 'x' }));
      for (const name of OPS) expect(bodyOf(await callTool(base, bearer, name, name === 'credentials_status' ? { id: 'ready' } : {}))).toMatchObject(bearer === none.token
        ? { code, message: message.replace('get_page', name) } : { code: 'permission_denied', message: `${name} is outside this client's approved operation snapshot.` });
    }
    policy(grant('mcp-stdio', [{ id: 'ready' }]));
    expect((await listedLocally()).filter(name => OPS.includes(name))).toEqual(OPS);
    policy(grant('mcp-stdio', [{ id: 'ready' }], '    expires_at: 2020-01-01T00:00:00Z\n'));
    expect((await listedLocally()).filter(name => OPS.includes(name))).toEqual([]);
  }, 60_000);

  test('a token needs both the named operation and the grant', async () => {
    const byToken = await token(`${kind}-both`, OPS), byClient = await client(`${kind}-both`, OPS);
    const ways = [[oauth.base, byToken], [legacy.base, byToken], [oauth.base, byClient]] as const;
    for (const [base, who] of ways) {
      expect((await listed(base, who.token)).filter(name => OPS.includes(name)).sort()).toEqual(OPS);
      expect(bodyOf(await callTool(base, who.token, 'credentials_list'))).toEqual({ credentials: [] });
    }
    policy(grant(byToken.principal, [{ id: 'ready' }]), grant(byClient.principal, [{ id: 'ready' }]));
    for (const [base, who] of ways) {
      expect(bodyOf(await callTool(base, who.token, 'credentials_list'))).toEqual({ credentials: [{ id: 'ready', type: 'secret_file', state: 'ready' }] });
      expect(bodyOf(await callTool(base, who.token, 'credentials_status', { id: 'ready' }))).toEqual({ id: 'ready', type: 'secret_file', state: 'ready' });
      expect(bodyOf(await callTool(base, who.token, 'credentials_status', { id: 'other' }))).toMatchObject({ code: 'credential_unavailable' });
    }
    policy(grant('mcp-stdio', [{ id: 'ready' }]));
    for (const [base, who] of ways) expect(bodyOf(await callTool(base, who.token, 'credentials_list'))).toEqual({ credentials: [] });
  }, 60_000);

  test('every refusal reads the same, and no answer says what else is stored', async () => {
    const who = await token(`${kind}-same`, OPS);
    policy(grant(who.principal, [{ id: 'ready' }, { id: 'other', type: 'rclone_config', path: `${FILES.other}, remote: synthetic` }]), grant('mcp-stdio', [{ id: 'ready' }, { id: 'other', path: FILES.gone }]));
    const refused = ['other', 'gone', 'never-stored', 'NOT an id'];
    for (const ask of [(id: string) => local('credentials_status', { id }), (id: string) => call('credentials_status', { id }), ...servers().map(base => (id: string) => callTool(base, who.token, 'credentials_status', { id }) as Promise<Wire>)]) {
      await ask('first-call'); // The first answer of a session also carries the once-per-session notices.
      const answers = [];
      for (const id of refused) answers.push(masked(await ask(id)));
      expect(new Set(answers).size).toBe(1);
      expect(answers[0]).toContain('credential_unavailable');
    }
    const said: string[] = [];
    for (const base of servers()) for (const [name, params] of [['tools/list', undefined], ...[['credentials_list', {}], ['credentials_status', { id: 'ready' }], ['credentials_status', { id: 'other' }], ['credentials_status', { id: 'ready', path: true }], ['credentials_status', {}], ['whoami', {}], ['get_stats', {}], ['request_tools', {}]].map(([tool, args]) => ['tools/call', { name: tool, arguments: args }])] as Array<[string, unknown]>) said.push(JSON.stringify((await rpc(base, who.token, name, params)).body));
    for (const text of said) for (const hidden of ['other-canary-name', '"gone"', SECRET, DESCRIPTION, m.root, 'custody-policy', 'machine_key']) expect([hidden, text.includes(hidden)]).toEqual([hidden, false]);
  }, 60_000);

  test('an extra parameter is always refused, whatever the server does with other reads', async () => {
    const who = await token(`${kind}-extra`, OPS);
    policy(grant(who.principal, [{ id: 'ready' }]), grant('mcp-stdio', [{ id: 'ready' }]));
    for (const mode of ['warn', 'reject']) {
      await engine.setConfig('mcp.strict_params', mode);
      for (const extra of [{ include_secret: true }, { raw: true }, { path: null }, { action: 'release' }, { dry_run: true }]) for (const name of OPS) {
        const params = { ...(name === 'credentials_status' ? { id: 'ready' } : {}), ...extra };
        for (const out of [await local(name, params), await call(name, params), ...await Promise.all(servers().map(base => callTool(base, who.token, name, params)))]) {
          expect(out.isError).toBe(true);
          expect(bodyOf(out as Wire)).toMatchObject({ code: 'invalid_params' });
          expect(JSON.stringify(out)).not.toContain('"state":"ready"');
        }
      }
    }
    await engine.setConfig('mcp.strict_params', 'warn');
  }, 60_000);

  test('no other operation about credentials exists', async () => {
    const who = await token(`${kind}-names`, OPS);
    policy(grant(who.principal, [{ id: 'ready' }]), grant('mcp-stdio', [{ id: 'ready' }]));
    for (const verb of ['get', 'read', 'reveal', 'export', 'reference', 'release', 'put', 'remove', 'reload', 'backup', 'restore', 'confirm', 'rotate', 'policy', 'doctor']) for (const name of [`credentials_${verb}`, `custody_${verb}`]) {
      for (const out of [await local(name, { id: 'ready' }), await callTool(oauth.base, who.token, name, { id: 'ready' }), await callTool(legacy.base, who.token, name, { id: 'ready' })]) expect([name, bodyOf(out as Wire).code]).toEqual([name, 'unknown_tool']);
    }
    for (const id of ['ready', m.state().credentials[0].current.version_id]) {
      const out = await call('reveal_secret', { id });
      expect([out.isError, JSON.stringify(out).includes(SECRET)]).toEqual([true, false]);
    }
  }, 60_000);

  test('a member who does not own the brain gets nothing, on any way in', async () => {
    await addMember(engine, 'alice-example'); await addMember(engine, 'bob-example');
    await engine.setConfig('access.owner_member', 'alice-example');
    const owner = await token(`${kind}-owner`, OPS), member = await token(`${kind}-member`, OPS), unbound = await token(`${kind}-unbound`, OPS), clientOfMember = await client(`${kind}-member`, OPS);
    const agent = await token(`${kind}-agent`, OPS), unscoped = await token(`${kind}-unscoped`, OPS), gateway = await token(`${kind}-gateway`, OPS);
    await bindCredential(engine, { kind: 'token', id: owner.id }, { member: 'alice-example' });
    await bindCredential(engine, { kind: 'token', id: member.id }, { member: 'bob-example' });
    await bindCredential(engine, { kind: 'client', id: clientOfMember.id }, { member: 'bob-example' });
    await bindCredential(engine, { kind: 'token', id: agent.id }, { mayActFor: ['member:alice-example', 'member:bob-example'] });
    await bindCredential(engine, { kind: 'token', id: unscoped.id }, { readsUnscoped: true });
    await bindCredential(engine, { kind: 'token', id: gateway.id }, { attestActor: 'qm' });
    policy(...[owner, member, unbound, agent, unscoped, gateway, clientOfMember].map(who => grant(who.principal, [{ id: 'ready' }])), grant('mcp-stdio', [{ id: 'ready' }]));
    const sees = async (base: string, who: { token: string }) => [(await listed(base, who.token)).includes('credentials_list'), bodyOf(await callTool(base, who.token, 'credentials_list')).credentials.length];
    for (const base of servers()) {
      expect(await sees(base, owner)).toEqual([true, 1]);
      for (const who of [unbound, agent, unscoped, gateway]) expect(await sees(base, who)).toEqual([false, 0]);
      expect(await sees(base, member)).toEqual([false, 0]);
    }
    expect(await sees(oauth.base, clientOfMember)).toEqual([false, 0]);

    const localSees = async (stdioMember?: string) => [(await listedLocally(stdioMember)).includes('credentials_list'), bodyOf(await local('credentials_list', {}, stdioMember === undefined ? {} : { stdioMember })).credentials.length];
    expect(await localSees()).toEqual([false, 0]);
    expect(await localSees('alice-example')).toEqual([true, 1]);
    expect(await localSees('bob-example')).toEqual([false, 0]);
    expect(await localSees('')).toEqual([false, 0]);
    for (const [bound, expected] of [['bob-example', [false, 0]], ['not a member id!', [false, 0]], ['alice-example', [true, 1]]] as const) {
      await engine.setConfig('mcp.stdio_member', bound);
      expect([bound, await localSees()]).toEqual([bound, [...expected]]);
      expect([bound, bodyOf(await call('credentials_list')).credentials.length]).toEqual([bound, expected[1]]);
    }
    await engine.unsetConfig('mcp.stdio_member');

    // A brain that serves one person is that person's, also over a connection that names nobody.
    await engine.setConfig('access.serves', 'one');
    for (const base of servers()) expect(await sees(base, unbound)).toEqual([true, 1]);
    expect([await localSees(), bodyOf(await call('credentials_list')).credentials.length]).toEqual([[true, 1], 1]);
    await engine.unsetConfig('access.serves');
    expect(await localSees()).toEqual([false, 0]);

    // When gbrain can't look the binding up, the caller counts as restricted.
    const real = engine.getConfig.bind(engine);
    engine.getConfig = async key => { if (key === 'mcp.stdio_member' || key === 'access.owner_member') throw new Error('stub'); return real(key); };
    try {
      expect(await localSees()).toEqual([false, 0]);
      expect(bodyOf(await local('credentials_list', {}, { transport: 'http', auth: { token: '', clientId: 'x', scopes: ['read'], allowedOperations: OPS, principal: { kind: 'legacy_token', id: owner.id }, member: { id: 'alice-example', groups: [] } } }))).toEqual({ credentials: [] });
    } finally { engine.getConfig = real; await engine.unsetConfig('access.owner_member'); await disableMember(engine, 'bob-example'); }
  }, 120_000);

  test('a request that nobody can be held to is denied', async () => {
    policy(grant('mcp-stdio', [{ id: 'ready' }]), grant('mcp:legacy_token:x', [{ id: 'ready' }]));
    const auth = { token: '', clientId: 'x', scopes: ['read'], allowedOperations: OPS, member: null };
    for (const more of [{ transport: 'http' }, { transport: 'http', auth }, { transport: undefined }, { transport: 'stdio', auth }, { transport: 'http', auth: { ...auth, principal: { kind: 'legacy_token', id: 'x' }, member: undefined } }] as Array<Partial<DispatchOpts>>) {
      const before = auditLines().length;
      expect(bodyOf(await local('credentials_list', {}, more))).toEqual({ credentials: [] });
      expect(auditLines().slice(before)).toMatchObject([{ action: 'metadata', id: null, outcome: 'denied' }]);
    }
    expect(bodyOf(await local('credentials_list', {}, { transport: 'http', auth: { ...auth, principal: { kind: 'legacy_token', id: 'x' } } }))).toMatchObject({ credentials: [{ id: 'ready' }] });
  });

  test('each request that is looked at leaves one line, and nothing a caller typed', async () => {
    const who = await token(`${kind}-audit`, OPS);
    policy(grant(who.principal, [{ id: 'ready' }]));
    const before = auditLines().length;
    await callTool(oauth.base, who.token, 'credentials_list');
    await callTool(legacy.base, who.token, 'credentials_status', { id: 'ready' });
    await callTool(oauth.base, who.token, 'credentials_status', { id: 'other' });
    for (const id of ['AGE-SECRET-KEY-1SYNTHETIC', 'line\nbreak', 'x'.repeat(200_000), 'never-stored']) await callTool(oauth.base, who.token, 'credentials_status', { id });
    await callTool(oauth.base, who.token, 'credentials_status', { id: 'ready', path: 'typed-canary' });
    const lines = auditLines().slice(before);
    expect(lines.map(line => [line.principal, line.action, line.id, line.outcome])).toEqual([
      [who.principal, 'metadata', null, 'allowed'], [who.principal, 'metadata', 'ready', 'allowed'], [who.principal, 'metadata', 'other', 'denied'],
      ...Array(4).fill([who.principal, 'metadata', 'unknown', 'denied']),
    ]);
    expect(lines.every(line => Object.keys(line).join() === 'ts,principal,action,id,outcome')).toBe(true);
    const logged = await engine.executeRaw<{ operation: string; params: unknown; error_message: string | null }>("SELECT operation, params, error_message FROM mcp_request_log WHERE operation LIKE '%credentials_%'");
    expect(logged.length).toBeGreaterThan(5);
    expect(logged.filter(row => row.params !== null)).toEqual([]);
    expect(JSON.stringify(logged)).not.toMatch(/typed-canary|AGE-SECRET|never-stored/);
  }, 60_000);

  test('without a place for that line the request is denied', async () => {
    policy(grant('mcp-stdio', [{ id: 'ready' }]));
    await local('credentials_list');
    const aside = `${audit}-aside`;
    renameSync(audit, aside); writeFileSync(audit, '');
    try {
      expect(bodyOf(await local('credentials_list'))).toEqual({ credentials: [] });
      expect(masked(await local('credentials_status', { id: 'ready' }))).toBe(masked(await local('credentials_status', { id: 'never-stored' })));
    } finally { rmSync(audit); renameSync(aside, audit); }
    const file = join(audit, readdirSync(audit).find(name => name.startsWith('custody-'))!);
    chmodSync(file, 0o644);
    expect(bodyOf(await local('credentials_list'))).toEqual({ credentials: [] });
    chmodSync(file, 0o600);
    expect(bodyOf(await local('credentials_list')).credentials).toHaveLength(1);
  });

  test('a credential inside a folder of pages is not usable', async () => {
    policy(grant('mcp-stdio', [{ id: 'ready' }]));
    await engine.executeRaw("INSERT INTO sources (id, name, local_path) VALUES ('keys', 'keys', $1)", [join(m.home, 'keys')]);
    try { expect(bodyOf(await local('credentials_status', { id: 'ready' }))).toMatchObject({ state: 'unavailable' }); }
    finally { await engine.executeRaw("DELETE FROM sources WHERE id = 'keys'"); }
    const real = engine.executeRaw.bind(engine);
    engine.executeRaw = (async (sql: string, params?: unknown[]) => { if (/\bsources\b/.test(sql)) throw new Error('stub'); return real(sql, params); }) as never;
    try { expect(bodyOf(await local('credentials_list'))).toEqual({ credentials: [] }); } finally { engine.executeRaw = real as never; }
  });

  test('settings that cannot be read deny every program, and the owner still sees what is stored', async () => {
    policy(grant('mcp-stdio', [{ id: 'ready' }]));
    const settings = join(m.gbrain, 'config.json'), before = existsSync(settings) ? readFileSync(settings) : null;
    writeFileSync(settings, '{ "storage": ', { mode: 0o600 });
    try {
      expect(bodyOf(await local('credentials_list'))).toEqual({ credentials: [] });
      expect(bodyOf(await local('credentials_status', { id: 'ready' })).code).toBe('credential_unavailable');
      const list = await m.run(['list']), row = list.json.credentials.find((item: any) => item.id === 'ready');
      expect([list.exit, row.state, row.reason]).toEqual([0, 'invalid', 'settings_unreadable']);
      expect((await m.run(['doctor'])).out).toContain('The settings in ');
    } finally { if (before) writeFileSync(settings, before); else rmSync(settings); }
    expect((await m.run(['list'])).json.credentials.find((item: any) => item.id === 'ready').state).toBe('ready');
  });
});
