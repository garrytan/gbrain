/**
 * gskills G8: known_names (src/core/ops/known-names.ts) lists every name the brain knows a person by, for a caller that
 * checks text for private names on its own machine. Synthetic pages only.
 *
 * 1. Protects: the list is complete for what the caller may read (titles, frontmatter aliases, declared aliases with
 *    or without alias_text, X handles, former names of retired pages, schema-pack person types), never wider (private
 *    pages, ungranted sources, other members), and never an empty or partial list that reads as clean.
 * 2. Fails when: a name source is dropped, the digest depends on row order, a cursor survives a changed list, a member
 *    or self-registered client pulls the list without the known_names scope, or an engine without raw SQL answers.
 * 3. Real seams: PGLite engine, the op handler, the caller-access record dispatch sets.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { __resetPrivateVisibilityCacheForTests, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { canonicalPeople, KNOWN_NAMES_SCHEMA, personNames } from '../src/core/ops/known-names.ts';
import { OperationError } from '../src/core/ops/contract.ts';

let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
afterAll(async () => { await engine.disconnect(); });

const page = (slug: string, title: string, frontmatter: Record<string, unknown> = {}, sourceId = 'source-a', type = 'person') =>
  engine.putPage(slug, { type, title, compiled_truth: `${title}.`, timeline: '', frontmatter } as never, { sourceId } as never);

beforeEach(async () => {
  await resetPgliteState(engine);
  __resetPrivateVisibilityCacheForTests();
  await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('source-a','source-a'),('source-b','source-b') ON CONFLICT DO NOTHING");
  await page('people/alice-example', 'Alice Example', { aliases: ['Ali Example', 'alice example'], x_handle: '@alice_ex' });
  await page('people/bob-example', 'Bob Example', { twitter: 'https://x.com/bob_ex' });
  await page('people/carol-example', 'Carol Example', {}, 'source-b');
  await page('people/dana-example', 'Dana Example', { visibility: 'private' });
  await page('people/old-erin-example', 'Erin Old-Example', { merged_into: 'people/erin-example' });
  await page('companies/acme-example', 'Acme Example', {}, 'source-a', 'company');
  await engine.executeRaw(`INSERT INTO page_aliases (source_id, alias_norm, slug, alias_text) VALUES
    ('source-a', 'bobby example', 'people/bob-example', 'Bobby Example'),
    ('source-a', 'rob example', 'people/bob-example', NULL)`);
});

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const ctx = (overrides: Partial<OperationContext> = {}) => ({ engine, config: {}, logger: quiet, dryRun: false, remote: false, sourceId: 'source-a', ...overrides }) as unknown as OperationContext;
const remoteCtx = (auth: Record<string, unknown> = {}) => ctx({ remote: true, transport: 'stdio', auth: { token: '', clientId: 'token-example', scopes: ['read'], allowedSources: ['source-a', 'source-b'], ...auth } as never });
interface Reply { schema: string; brain_scope: string; digest: string; complete: boolean; next_cursor: string | null; total_people: number; unchanged?: true;
  people?: Array<{ slug: string; source_id: string; former?: true; names: Array<{ text: string; kind: string; single_token: boolean }> }> }
const run = async (c: OperationContext, params: Record<string, unknown> = {}) => await operationsByName['known_names']!.handler(c, params) as Reply;
const singlePerson = { restricted: false, identity: [], owner: false } as const;
const codeOf = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return e instanceof OperationError ? e.code : String(e); } };

describe('known_names on the trusted local CLI', () => {
  test('every name source, in canonical order, and retired pages as former names', async () => {
    const r = await run(ctx());
    expect(r.schema).toBe(KNOWN_NAMES_SCHEMA);
    expect(r.complete).toBe(true);
    expect(r.next_cursor).toBeNull();
    const view = r.people!.map(p => [p.source_id, p.slug, p.former ?? false, p.names.map(n => `${n.kind}:${n.text}`)]);
    expect(view).toEqual([
      ['source-a', 'people/alice-example', false, ['title:Alice Example', 'alias:Ali Example', 'handle:@alice_ex']],
      ['source-a', 'people/bob-example', false, ['title:Bob Example', 'alias:Bobby Example', 'alias:rob example', 'handle:@bob_ex']],
      ['source-a', 'people/dana-example', false, ['title:Dana Example']],
      ['source-a', 'people/old-erin-example', true, ['title:Erin Old-Example']],
      ['source-b', 'people/carol-example', false, ['title:Carol Example']],
    ]);
    expect(r.total_people).toBe(5);
  });

  test('--types person,company keeps the person types and adds companies; company alone lists only companies', async () => {
    const both = await run(ctx(), { types: ['person', 'company'] });
    expect(both.people!.map(p => p.slug)).toContain('companies/acme-example');
    expect(both.people!.map(p => p.slug)).toContain('people/alice-example');
    const companies = await run(ctx(), { types: 'company' });
    expect(companies.people!.map(p => p.slug)).toEqual(['companies/acme-example']);
    expect(companies.brain_scope).not.toBe(both.brain_scope);
  });

  test('through a resident owner, "every source" stays inside the registration\'s sources', async () => {
    const r = await run(ctx({ auth: { token: '', clientId: 'local-cli', scopes: ['read'], allowedSources: ['source-b'] } as never }));
    expect(r.people!.map(p => p.source_id)).toEqual(['source-b']);
  });

  test('a source id narrows the read; the default ignores the context source', async () => {
    expect((await run(ctx({ sourceId: 'source-b' }))).total_people).toBe(5);
    expect((await run(ctx(), { source_id: 'source-b' })).people!.map(p => p.slug)).toEqual(['people/carol-example']);
  });

  test('if_digest with the same brain_scope answers unchanged; a changed list does not', async () => {
    const first = await run(ctx());
    const same = await run(ctx(), { if_digest: first.digest, brain_scope: first.brain_scope });
    expect(same).toEqual({ ...first, people: undefined, unchanged: true, complete: true, next_cursor: null } as never);
    expect(same.people).toBeUndefined();
    await page('people/frank-example', 'Frank Example');
    const changed = await run(ctx(), { if_digest: first.digest, brain_scope: first.brain_scope });
    expect(changed.unchanged).toBeUndefined();
    expect(changed.digest).not.toBe(first.digest);
  });

  test('a cursor from a list that changed refuses known_names_changed; a forged cursor is invalid', async () => {
    const r = await run(ctx());
    const cursor = Buffer.from(JSON.stringify({ v: 1, s: r.brain_scope, d: r.digest, o: 1 })).toString('base64url');
    expect((await run(ctx(), { cursor })).people!.length).toBe(4);
    await page('people/frank-example', 'Frank Example');
    expect(await codeOf(run(ctx(), { cursor }))).toBe('known_names_changed');
    expect(await codeOf(run(ctx(), { cursor: 'not-a-cursor' }))).toBe('invalid_params');
  });
});

describe('canonical names', () => {
  const row = (fm: unknown, aliases: unknown) => ({ title: 'Alice Example', fm_aliases: fm, aliases, handles: [null, null, null, null] });
  test('case-equivalent spellings keep the same winner whatever order the rows came in', () => {
    const a = personNames(row(['ALI EXAMPLE'], ['Ali Example']));
    const b = personNames(row(['Ali Example'], ['ALI EXAMPLE']));
    expect(a).toEqual(b);
    expect(a.map(n => n.text)).toEqual(['Alice Example', 'ALI EXAMPLE']);
  });
  test('NFKC and whitespace are folded, and single_token marks one-word names', () => {
    const names = personNames({ title: 'Ａｌｉｃｅ   Example', fm_aliases: ['Ali'], aliases: '[]', handles: ['alice_ex', null, null, null] });
    expect(names).toEqual([
      { text: 'Alice Example', kind: 'title', single_token: false },
      { text: 'Ali', kind: 'alias', single_token: true },
      { text: '@alice_ex', kind: 'handle', single_token: true },
    ]);
  });
  test('people sort by source then slug by code point', () => {
    const rows = [['source-b', 'a'], ['source-a', 'z'], ['source-a', 'B']].map(([source_id, slug]) => ({ source_id, slug, title: slug, fm_aliases: null, aliases: [], handles: [], retired: false }));
    expect(canonicalPeople(rows as never).map(p => `${p.source_id}:${p.slug}`)).toEqual(['source-a:B', 'source-a:z', 'source-b:a']);
  });
});

describe('known_names for remote callers', () => {
  test('a single-person brain answers an operator-minted token, without private pages', async () => {
    const r = await withCallerAccess(singlePerson, () => run(remoteCtx()));
    expect(r.people!.map(p => p.slug)).not.toContain('people/dana-example');
    expect(r.people!.map(p => p.slug)).toContain('people/alice-example');
  });

  test('a member-bound credential without the scope is refused with the regrant fix; the scope or admin admits it', async () => {
    const member = { restricted: true, identity: ['alice-example'], owner: false } as const;
    let err: unknown;
    try { await withCallerAccess(member, () => run(remoteCtx())); } catch (e) { err = e; }
    expect(err instanceof OperationError && err.code).toBe('known_names_not_granted');
    expect(JSON.stringify((err as OperationError).fix)).toContain('read,known_names');
    expect(await codeOf(withCallerAccess(member, () => run(remoteCtx({ scopes: ['read', 'known_names'] }))))).toBe('ok');
    expect(await codeOf(withCallerAccess(member, () => run(remoteCtx({ scopes: ['admin'] }))))).toBe('ok');
    expect(await codeOf(withCallerAccess({ ...member, owner: true }, () => run(remoteCtx())))).toBe('ok');
  });

  test('a self-registered (DCR) client needs the scope even on a single-person brain', async () => {
    await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name, redirect_uris, grant_types, scope, registered_via)
      VALUES ('dcr-client-example', 'third-party', '{}', '{authorization_code}', 'read', 'dcr'), ('cli-client-example', 'owner agent', '{}', '{client_credentials}', 'read', NULL)`);
    const client = (id: string) => remoteCtx({ clientId: id, principal: { kind: 'oauth_client', id } });
    expect(await codeOf(withCallerAccess(singlePerson, () => run(client('dcr-client-example'))))).toBe('known_names_not_granted');
    expect(await codeOf(withCallerAccess(singlePerson, () => run(client('cli-client-example'))))).toBe('ok');
    expect(await codeOf(withCallerAccess(singlePerson, () => run(client('unknown-client-example'))))).toBe('known_names_not_granted');
  });

  test('a source grant bounds the read', async () => {
    const r = await withCallerAccess(singlePerson, () => run(remoteCtx({ allowedSources: ['source-b'] })));
    expect(r.people!.map(p => p.source_id)).toEqual(['source-b']);
    expect(await codeOf(withCallerAccess(singlePerson, () => run(remoteCtx({ allowedSources: ['source-b'] }), { source_id: 'source-a' })))).toBe('permission_denied');
  });

  test('owner and member read under different brain scopes', async () => {
    const owner = await withCallerAccess({ ...singlePerson, owner: true }, () => run(remoteCtx()));
    const unbound = await withCallerAccess(singlePerson, () => run(remoteCtx()));
    expect(owner.brain_scope).not.toBe(unbound.brain_scope);
  });
});

describe('engines without raw SQL', () => {
  test('refuse engine_capability_missing before anything else reads', async () => {
    const refusal = new OperationError('engine_capability_missing', 'raw SQL is not available on this engine', '');
    const calls: string[] = [];
    const rust = { kind: 'rust', readPersistenceBrainId: async () => { calls.push('readPersistenceBrainId'); throw refusal; },
      executeRaw: async (sql: string) => { calls.push(sql); throw refusal; }, getConfig: async () => null } as never;
    expect(await codeOf(run(ctx({ engine: rust })))).toBe('engine_capability_missing');
    const member = { restricted: true, identity: ['alice-example'], owner: false } as const;
    expect(await codeOf(withCallerAccess(member, () => run(ctx({ engine: rust, remote: true, transport: 'stdio', auth: { token: '', clientId: 'x', scopes: ['read'] } as never }))))).toBe('engine_capability_missing');
    expect(calls.length).toBe(2);
  });
});

describe('known_names fails closed instead of answering a partial list', () => {
  const bound = (extra: Record<string, unknown> = {}) => ctx({ remote: true, transport: 'stdio', sourceId: 'source-a',
    explicitReadBinding: { sourceId: 'source-a', via: '.gbrain-source', sourceIds: ['source-a'], optedOut: [] }, ...extra } as never);

  test('a stdio connection pinned to one source refuses source_bound while another live source is out of its reach', async () => {
    await engine.executeRaw("DELETE FROM pages WHERE source_id = 'source-a'");
    let err: unknown;
    try { await withCallerAccess(singlePerson, () => run(bound())); } catch (e) { err = e; }
    expect(err instanceof OperationError ? err.code : String(err)).toBe('known_names_unavailable');
    expect((err as OperationError).reason).toBe('source_bound');
  });

  test('an unbound stdio connection whose default read misses a source holding pages refuses source_bound', async () => {
    let err: unknown;
    try { await withCallerAccess(singlePerson, () => run(ctx({ remote: true, transport: 'stdio', sourceId: 'source-a' }))); } catch (e) { err = e; }
    expect(err instanceof OperationError ? err.code : String(err)).toBe('known_names_unavailable');
    expect((err as OperationError).reason).toBe('source_bound');
  });

  test('a source holding only pages this caller cannot read does not trip source_bound, so the refusal reveals nothing hidden', async () => {
    await engine.executeRaw("DELETE FROM pages WHERE source_id = 'source-b'");
    await page('people/erin-example', 'Erin Example', { visibility: 'private' }, 'source-b');
    const r = await withCallerAccess(singlePerson, () => run(ctx({ remote: true, transport: 'stdio', sourceId: 'source-a' })));
    expect(r.complete).toBe(true);
    expect(r.people!.map(p => p.slug)).not.toContain('people/erin-example');
  });

  test('a pinned stdio connection whose binding admits every source holding pages answers the whole list', async () => {
    const r = await withCallerAccess(singlePerson, () => run(ctx({ remote: true, transport: 'stdio', sourceId: 'source-a',
      explicitReadBinding: { sourceId: 'source-a', via: '.gbrain-source', sourceIds: ['source-b'], optedOut: [] } } as never)));
    expect(r.complete).toBe(true);
    expect([...new Set(r.people!.map(p => p.source_id))]).toEqual(['source-a', 'source-b']);
  });

  test('an explicit source_id on a pinned connection reads that one source', async () => {
    const r = await withCallerAccess(singlePerson, () => run(bound(), { source_id: 'source-a' }));
    expect([...new Set(r.people!.map(p => p.source_id))]).toEqual(['source-a']);
  });

  test('a schema pack that does not load refuses pack_unavailable, with no digest', async () => {
    const broken = new Proxy(engine, { get(t, k) {
      if (k === 'getConfig') return async () => { throw new Error('config unavailable'); };
      const v = (t as never)[k] as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    } });
    let err: unknown;
    try { await run(ctx({ engine: broken as never })); } catch (e) { err = e; }
    expect(err instanceof OperationError ? err.code : String(err)).toBe('known_names_unavailable');
    expect((err as OperationError).reason).toBe('pack_unavailable');
  });

  test('pages are sized to the configured result cap and fit back together into the whole list', async () => {
    await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline)
      SELECT 'people/bulk-' || lpad(g::text, 5, '0') || '-example', 'source-a', 'person',
             'Bulk Person ' || g || ' ' || repeat('Example', 8), '', ''
        FROM generate_series(1, 2500) g`);
    const config = { mcp: { max_result_bytes_stdio: 262144 } };
    const whole = await run(ctx());
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const r = await withCallerAccess(singlePerson, () => run({ ...remoteCtx(), config } as never, cursor ? { cursor } : {}));
      expect(r.digest).toBe((await withCallerAccess(singlePerson, () => run(remoteCtx() as never))).digest);
      seen.push(...r.people!.map(p => `${p.source_id}/${p.slug}`));
      cursor = r.next_cursor ?? undefined;
      pages++;
    } while (cursor);
    expect(pages).toBeGreaterThan(1);
    expect(seen).toEqual(whole.people!.filter(p => p.slug !== 'people/dana-example').map(p => `${p.source_id}/${p.slug}`));
  });

  test('one person with more names than fit under the configured cap refuses person_too_large', async () => {
    await engine.executeRaw(`INSERT INTO page_aliases (source_id, alias_norm, slug, alias_text)
      SELECT 'source-a', 'alias ' || g || ' ' || repeat('example', 9), 'people/alice-example', 'Alias ' || g || ' ' || repeat('Example', 9)
        FROM generate_series(1, 4000) g`);
    const config = { mcp: { max_result_bytes_stdio: 262144 } };
    let err: unknown;
    try { await withCallerAccess(singlePerson, () => run({ ...remoteCtx(), config } as never)); } catch (e) { err = e; }
    expect(err instanceof OperationError ? err.code : String(err)).toBe('known_names_unavailable');
    expect((err as OperationError).reason).toBe('person_too_large');
  });

  test('get_brain_identity advertises known_names_v1 and whoami reports the feature', async () => {
    const identity = await operationsByName['get_brain_identity']!.handler(ctx(), {}) as { capabilities: string[] };
    expect(identity.capabilities).toContain('known_names_v1');
    const who = await operationsByName['whoami']!.handler(ctx(), {}) as { features: Record<string, unknown> };
    expect(who.features.known_names_v1).toBe(true);
  });
});
