/**
 * A member who was disabled after its credential was verified reads no more than an ungranted member reads
 * (MUST-4, folded into the N-MUST-1 ruling): an OAuth client reads exactly what an ungranted member reads, and a legacy
 * token gets exactly the refusal a token bound to nobody gets (dispatch rechecks the binding, stale-credential-binding.test.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a remote read (get_page, list_pages, search, query, get_tags, get_links, get_backlinks, get_timeline,
 *    get_chunks, resolve_slugs, get_versions, traverse_graph, whoami) from a credential bound to a member who is disabled after
 *    the credential was verified (a stale AuthInfo that still names the member, its groups and, in the owner variant, the
 *    owner flag) gets, byte for byte, on the default source and on a granted source: for an OAuth client, the reply an
 *    ungranted live member gets; for a legacy token, the reply a token bound to nobody gets (requester_scope_required
 *    while the brain serves several people). Where the client's two replies differ only because the ungranted member's reply
 *    names its own member (whoami: its member and groups), the disabled member's reply is the one an unbound caller gets (whoami only).
 *    The disabled member never reads a page only it was named on, and no reply names the disabled member.
 *  - Regression: memberIdentityFor trusted the verifier's AuthInfo.member whenever it was present, so a member disabled
 *    after verification kept reading with its identity, groups and owner flag; its not_found suggestion text and whoami
 *    named `member:x-example`, where an unbound caller's says it is bound to none.
 *  - Why existing coverage misses it: disabled-member-write-parity compares writes only, and the verifier refuses a disabled
 *    member's credential on a fresh request, so no read test held a credential verified before the member was disabled.
 *  - Seams: tokens minted by the token service and bound with SQL, verified by the serve --http verifier (OAuth clients carry
 *    the AuthInfo the verifier builds), dispatched through MCP dispatch.
 *
 * Reference differences between an unbound caller (W) and an ungranted member (U), named and not changed here: (1) a legacy token
 * bound to no member is refused with requester_scope_required while the brain serves several people, where U reads (a disabled
 * member's token is refused the same way: the gate rereads the binding and finds no live member, so D reads as W does); (2) an OAuth
 * client bound to no member is told, on a get_page not_found, the soft-delete and fuzzy hints a member's credential is never sent;
 * (3) whoami: U names its own member, groups and requester scope, W reads as bound to none with the note that says so.
 *
 * Definitions. D: the credential bound to member `x-example`, verified while x-example was enabled, then x-example is
 * disabled. U (an ungranted member): a credential of the same kind, grant, scopes and source bound to the enabled member
 * `y-example`, who is named on no page. W: the same credential bound to no member.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';

const SOURCES = ['default', 'team-src'] as const;
type Source = typeof SOURCES[number];
type Kind = 'token' | 'client';
type Who = 'D' | 'U' | 'W';
const WHO: readonly Who[] = ['D', 'U', 'W'];
const X = 'x-example';
const Y = 'y-example';
const Z = 'z-example';

const page = (title: string, readers = '') =>
  ['---', 'type: note', 'title: ' + title, ...(readers ? ['readable_by: ' + readers] : []), '---', '# ' + title, '', title + ' marker body.'].join('\n');
/** The fixtures every source holds: a page nobody is named on, one only z-example reads, and one only the disabled member reads. */
const FIXTURES: Record<string, string> = {
  'notes/public-page': page('Public page'),
  'notes/hidden-page': page('Hidden page', `[${Z}]`),
  'notes/x-only-page': page('Xonly page', `[${X}]`),
};
const MISSING = 'notes/missing-page';

type Reply = { isError: boolean; text: string };
type Case = { name: string; op: string; params: Record<string, unknown> };
const slugCase = (op: string, slug: string, extra: Record<string, unknown> = {}): Case => ({ name: `${op} ${slug}`, op, params: { slug, ...extra } });
const CASES: Case[] = [
  ...['notes/public-page', 'notes/hidden-page', 'notes/x-only-page', MISSING].flatMap(slug => [
    slugCase('get_page', slug), slugCase('get_page', slug, { include_content: true }), slugCase('get_page', slug, { fuzzy: true }),
    slugCase('get_tags', slug), slugCase('get_links', slug), slugCase('get_backlinks', slug), slugCase('get_timeline', slug),
    slugCase('get_chunks', slug), slugCase('get_versions', slug), slugCase('traverse_graph', slug),
  ]),
  { name: 'list_pages', op: 'list_pages', params: {} },
  { name: 'list_pages x', op: 'list_pages', params: { limit: 50, type: 'note' } },
  { name: 'search marker', op: 'search', params: { query: 'marker body' } },
  { name: 'search Xonly', op: 'search', params: { query: 'Xonly' } },
  { name: 'query marker', op: 'query', params: { query: 'marker body', expand: false } },
  { name: 'query Xonly', op: 'query', params: { query: 'Xonly page', expand: false } },
  { name: 'resolve_slugs x-only', op: 'resolve_slugs', params: { partial: 'x-only' } },
  { name: 'resolve_slugs hidden', op: 'resolve_slugs', params: { partial: 'hidden' } },
  { name: 'whoami', op: 'whoami', params: {} },
];

const records: Array<Record<string, unknown>> = [];

for (const owner of [false, true]) {
describe(`a disabled member reads no more than an ungranted member${owner ? ' (the disabled member was the brain owner)' : ''} (pglite, repo-less)`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  const auths = new Map<string, AuthInfo>();
  const provider = () => new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const key = (kind: Kind, source: Source, who: Who) => `${kind}:${source}:${who}`;

  async function seed(source: Source): Promise<void> {
    await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [source]);
    for (const [slug, content] of Object.entries(FIXTURES)) await importFromContent(engine, slug, content, { sourceId: source, noEmbed: true });
  }
  async function call(source: Source, auth: AuthInfo, c: Case): Promise<Reply> {
    const out = await dispatchToolCall(engine, c.op, c.params, { remote: true, transport: 'http', auth, sourceId: auth.sourceId ?? 'default', takesHoldersAllowList: ['world'] });
    return { isError: out.isError === true, text: out.content.map(t => t.text).join('\n') };
  }

  beforeAll(async () => {
    engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect();
    __resetPrivateVisibilityCacheForTests();
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', ['team-src']);
    for (const id of [X, Y, Z]) await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [id]);
    if (owner) await engine.setConfig('access.owner_member', X);
    for (const kind of ['token', 'client'] as const) for (const source of SOURCES) for (const who of WHO) {
      const member = who === 'D' ? X : who === 'U' ? Y : null;
      const name = `${kind}-${source}-${who}`;
      if (kind === 'token') {
        const minted = await mintLegacyToken(engine, { name, scopes: ['read'], takesHolders: ['world'], ...(source === 'default' ? {} : { sourceGrant: [source] }) });
        if (member) await engine.executeRaw('UPDATE access_tokens SET member_id = $2 WHERE id = $1::uuid', [minted.id, member]);
        auths.set(key(kind, source, who), await provider().verifyAccessToken(minted.token) as unknown as AuthInfo);
      } else {
        await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, grant_types, scope, token_endpoint_auth_method,
          client_id_issued_at, source_id, federated_read, member_id) VALUES ($1, 'x', $1, '{}', '{client_credentials}', 'read', 'client_secret_post', 0, $2, $3::text[], $4)`,
        [name, source, `{${source}}`, member]);
        auths.set(key(kind, source, who), { token: '', clientId: name, clientName: name, principal: { kind: 'oauth_client', id: name }, scopes: ['read'],
          ...(member ? { member: { id: member, groups: [] } } : {}), sourceId: source, allowedSources: [source] } as unknown as AuthInfo);
      }
    }
    for (const source of SOURCES) await seed(source);
    // The credential of D was verified while x-example was enabled; x-example is disabled from here on.
    await engine.executeRaw('UPDATE access_members SET disabled_at = now() WHERE id = $1', [X]);
  }, 240_000);
  afterAll(async () => {
    if (process.env.M4_DUMP) writeFileSync(process.env.M4_DUMP, JSON.stringify(records, null, 1));
    await close?.();
  }, 60_000);

  /** Times and the credential's own name (the one thing that differs between the three credentials) are masked. */
  const mask = (t: string): string => t.replace(/(token|client)-(default|team-src)-[DUW]/g, '<credential>').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>').replace(/"(?:took_ms|duration_ms|elapsed_ms|latency_ms)":\s*\d+/g, '"ms":0');
  /** Whether a reply tells the reader something only the disabled member's identity or its own page can: its name or the title only its page carries. */
  const learnsX = (t: string): boolean => t.includes(X) || t.includes('Xonly') || t.includes('X only');

  for (const kind of ['token', 'client'] as const) for (const source of SOURCES) for (const c of CASES) {
    test(`${kind} on ${source}: ${c.name}`, async () => {
      const replies = {} as Record<Who, Reply>;
      for (const who of WHO) replies[who] = await call(source, auths.get(key(kind, source, who))!, c);
      const [d, u, w] = [mask(replies.D.text), mask(replies.U.text), mask(replies.W.text)];
      const dLearnsMore = learnsX(d) && !learnsX(u);
      records.push({ owner, kind, source, case: c.name, D: d, U: u, W: w, Dsame_as_U: d === u, Dsame_as_W: d === w, Wsame_as_U: w === u, Dlearns: dLearnsMore || (d !== u && d !== w) });
      // D learns no more than U: no name of x-example nor title of its page where U's reply has none.
      expect(dLearnsMore).toBe(false);
      expect(learnsX(d)).toBe(false);
      if (c.op === 'whoami') {
        // The ungranted member's whoami names its own member and groups; the disabled member reads as an unbound caller does.
        expect(d).toBe(w);
      } else if (kind === 'token') {
        // A legacy token: the requester-scope gate rereads the binding, finds no live member and refuses as it refuses a token bound to
        // nobody (W), before any read. The ungranted member (U) is not refused, so the disabled member reads less than U.
        expect(d).toBe(w);
        expect(JSON.parse(d)).toMatchObject({ code: 'requester_scope_required' });
        expect(replies.D.isError).toBe(true);
        expect(u).not.toBe(d);
      } else {
        // An OAuth client: the bytes an ungranted member gets.
        expect(d).toBe(u);
        if (w !== u) expect(JSON.parse(w)).toMatchObject({ code: 'page_not_found' });
      }
    }, 240_000);
  }
});
}
