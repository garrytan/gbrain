/**
 * A member who was disabled after its credential was verified learns nothing more from a write refusal than an
 * ungranted member does (N-MUST-1, N-SHOULD-3).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a remote put_page or add_tag from a credential bound to a member who is disabled after the credential was
 *    verified (a stale AuthInfo) gets, byte for byte, the reply an ungranted live member gets wherever that member is
 *    refused too, on the default source and on a granted source, for a legacy token and an OAuth client. Where the
 *    ungranted member would be accepted (a public or a new page) the disabled member is refused with the one liveness
 *    reply the verifier already gives (permission_denied), or with the readers reply an unbound writer gets for the
 *    member-only readers a default-source page would carry (readable_by_invalid). The disabled member never writes:
 *    no persistence_requests row and no page change. A write accepted while the member was live and published after
 *    the member was disabled (the consumer:preparing fault point) refuses with the same bytes as that member
 *    submitting after it was disabled.
 *  - Regression: the member liveness check ran after the page-visibility and readers checks, and put_page's readers check
 *    read the request's identity from the stale AuthInfo instead of the live member store, so a disabled member's
 *    reply named its own (former) identity and differed from the bytes an ungranted member gets.
 *  - Why existing coverage misses it: access-writes and access-ungranted-member-writes compare a disabled member with an
 *    unbound writer for one page and one source; none runs the cases side by side with an ungranted live member.
 *  - Seams: tokens minted by the token service and bound with SQL, verified by the serve --http verifier (OAuth clients
 *    carry the AuthInfo the verifier builds), dispatched through MCP dispatch; the persistence fault hook for publication.
 *
 * Definitions. D: the credential bound to member `x-example`, verified while x-example was enabled, then x-example is
 * disabled. U (an ungranted member): a credential of the same kind, grant, scopes and source bound to the enabled member
 * `y-example`, who is named on no page. W: the same credential bound to no member.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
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
  ['---', 'type: note', 'title: ' + title, ...(readers ? ['readable_by: ' + readers] : []), '---', '# ' + title, '', title + ' body.'].join('\n');
/** The fixtures every source holds: a page nobody is named on, one only z-example reads, and one only the disabled member reads. */
const FIXTURES: Record<string, string> = {
  'notes/public-page': page('Public page'),
  'notes/hidden-page': page('Hidden page', `[${Z}]`),
  'notes/x-only-page': page('X only page', `[${X}]`),
};
const MISSING = 'notes/missing-page';

type Reply = { isError: boolean; text: string };
type Case = { name: string; op: 'put_page' | 'add_tag'; slug: string; content?: string };
const CASES: Case[] = [
  { name: 'put_page missing', op: 'put_page', slug: MISSING, content: page('Fresh') },
  { name: 'put_page hidden', op: 'put_page', slug: 'notes/hidden-page', content: page('Hidden page') },
  { name: 'put_page x-only', op: 'put_page', slug: 'notes/x-only-page', content: page('X only page') },
  { name: 'put_page public', op: 'put_page', slug: 'notes/public-page', content: page('Public page') },
  { name: 'put_page missing, readable_by z', op: 'put_page', slug: MISSING, content: page('Fresh', `[${Z}]`) },
  { name: 'put_page public, readable_by z', op: 'put_page', slug: 'notes/public-page', content: page('Public page', `[${Z}]`) },
  { name: 'put_page hidden, readable_by z', op: 'put_page', slug: 'notes/hidden-page', content: page('Hidden page', `[${Z}]`) },
  { name: 'put_page missing, readable_by x', op: 'put_page', slug: MISSING, content: page('Fresh', `[${X}]`) },
  { name: 'put_page public, readable_by x', op: 'put_page', slug: 'notes/public-page', content: page('Public page', `[${X}]`) },
  { name: 'put_page hidden, readable_by x', op: 'put_page', slug: 'notes/hidden-page', content: page('Hidden page', `[${X}]`) },
  { name: 'put_page x-only, readable_by x', op: 'put_page', slug: 'notes/x-only-page', content: page('X only page', `[${X}]`) },
  { name: 'add_tag missing', op: 'add_tag', slug: MISSING },
  { name: 'add_tag hidden', op: 'add_tag', slug: 'notes/hidden-page' },
  { name: 'add_tag x-only', op: 'add_tag', slug: 'notes/x-only-page' },
  { name: 'add_tag public', op: 'add_tag', slug: 'notes/public-page' },
];

const records: Array<Record<string, unknown>> = [];

describe('a disabled member learns no more than an ungranted member from a write refusal (pglite, repo-less)', () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  const auths = new Map<string, AuthInfo>();
  const provider = () => new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const key = (kind: Kind, source: Source, who: Who) => `${kind}:${source}:${who}`;

  async function seed(source: Source): Promise<void> {
    await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [source]);
    for (const [slug, content] of Object.entries(FIXTURES)) await importFromContent(engine, slug, content, { sourceId: source, noEmbed: true });
  }
  async function revision(slug: string, source: Source): Promise<string | undefined> {
    const out = await dispatchToolCall(engine, 'get_page', { slug, include_content: true, source_id: source }, { remote: false, sourceId: source });
    return (JSON.parse(out.content.map(c => c.text).join('\n')) as { revision?: string }).revision;
  }
  async function snapshot(source: Source, slug: string) {
    const rows = await engine.executeRaw<Record<string, unknown>>(
      'SELECT p.compiled_truth AS body, p.frontmatter, p.deleted_at IS NOT NULL AS deleted, (SELECT count(*)::int FROM tags t WHERE t.page_id = p.id) AS tags'
      + ' FROM pages p WHERE p.source_id = $1 AND p.slug = $2', [source, slug]);
    const requests = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM persistence_requests WHERE source_id = $1 AND slug = $2', [source, slug]);
    return { page: rows[0] ?? null, requests: requests[0]!.n };
  }
  async function call(source: Source, auth: AuthInfo, c: Case, opts: { noRevision?: boolean } = {}): Promise<Reply> {
    const params: Record<string, unknown> = { slug: c.slug, ...(c.op === 'add_tag' ? { tag: 'alpha' } : { content: c.content }), request_id: randomUUID() };
    if (c.op === 'put_page' && c.slug !== MISSING && !opts.noRevision) params.expected_revision = await revision(c.slug, source);
    const out = await dispatchToolCall(engine, c.op, params, { remote: true, transport: 'http', auth, sourceId: auth.sourceId ?? 'default', takesHoldersAllowList: ['world'] });
    return { isError: out.isError === true, text: out.content.map(t => t.text).join('\n') };
  }
  const brief = (r: Reply): string => { try { const j = JSON.parse(r.text) as { code?: string; message?: string }; return r.isError ? `${j.code}: ${j.message}` : 'accepted'; } catch { return r.isError ? r.text : 'accepted'; } };

  beforeAll(async () => {
    engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect();
    __resetPrivateVisibilityCacheForTests();
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', ['team-src']);
    for (const id of [X, Y, Z]) await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [id]);
    for (const kind of ['token', 'client'] as const) for (const source of SOURCES) for (const who of WHO) {
      const member = who === 'D' ? X : who === 'U' ? Y : null;
      const name = `${kind}-${source}-${who}`;
      if (kind === 'token') {
        const minted = await mintLegacyToken(engine, { name, scopes: ['read', 'write'], takesHolders: ['world'], ...(source === 'default' ? {} : { sourceGrant: [source] }) });
        if (member) await engine.executeRaw('UPDATE access_tokens SET member_id = $2 WHERE id = $1::uuid', [minted.id, member]);
        auths.set(key(kind, source, who), await provider().verifyAccessToken(minted.token) as unknown as AuthInfo);
      } else {
        await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, grant_types, scope, token_endpoint_auth_method,
          client_id_issued_at, source_id, federated_read, member_id) VALUES ($1, 'x', $1, '{}', '{client_credentials}', 'read write', 'client_secret_post', 0, $2, $3::text[], $4)`,
        [name, source, `{${source}}`, member]);
        auths.set(key(kind, source, who), { token: '', clientId: name, clientName: name, principal: { kind: 'oauth_client', id: name }, scopes: ['read', 'write'],
          ...(member ? { member: { id: member, groups: [] } } : {}), sourceId: source, allowedSources: [source] } as unknown as AuthInfo);
      }
    }
    // The credential of D was verified while x-example was enabled; x-example is disabled from here on.
    await engine.executeRaw('UPDATE access_members SET disabled_at = now() WHERE id = $1', [X]);
  }, 240_000);
  afterAll(async () => {
    installFaultHook(undefined);
    if (process.env.N_MUST_1_DUMP) writeFileSync(process.env.N_MUST_1_DUMP, JSON.stringify(records, null, 1));
    await close?.();
  }, 60_000);

  /** An ungranted member's readers refusal names its own member; a writer bound to no member (what a disabled member is, live) is told it is bound to none. The one reference difference between U and W. */
  const asUnbound = (text: string): string => text.replaceAll(`(member:${Y})`, '(this connection is bound to none)');
  /** What a disabled member is told where an ungranted member would be accepted: the liveness refusal, or (default source, new page) the readers refusal of the member-only readers its page would carry. */
  const acceptedCase = (c: Case, source: Source): string => c.slug === MISSING && c.op === 'put_page' && c.content === page('Fresh') && source === 'default' ? 'readable_by_invalid' : 'permission_denied';
  const codeOf = (r: Reply): string => (JSON.parse(r.text) as { code?: string }).code ?? 'accepted';

  for (const kind of ['token', 'client'] as const) for (const source of SOURCES) for (const c of CASES) {
    test(`${kind} on ${source}: ${c.name}`, async () => {
      const replies = {} as Record<Who, Reply>;
      const writes = {} as Record<Who, boolean>;
      for (const who of WHO) {
        await seed(source);
        const before = await snapshot(source, c.slug);
        replies[who] = await call(source, auths.get(key(kind, source, who))!, c);
        const after = await snapshot(source, c.slug);
        writes[who] = JSON.stringify(after) !== JSON.stringify(before);
      }
      records.push({ section: 'submission', kind, source, case: c.name, D: brief(replies.D), U: brief(replies.U), W: brief(replies.W),
        Dtext: replies.D.text, Utext: replies.U.text, Wtext: replies.W.text, Dwrote: writes.D, Uwrote: writes.U, Wwrote: writes.W });
      // The disabled member never writes: no page change and no persistence_requests row.
      expect(writes.D).toBe(false);
      if (replies.U.isError && !/page_identity_changed/.test(replies.U.text)) {
        // Refused for an ungranted member too: the disabled member gets those bytes (U's own member name read as none, as W is told).
        expect(replies.D.text).toBe(asUnbound(replies.U.text));
        expect(replies.W.text).toBe(asUnbound(replies.U.text));
      } else {
        // The ungranted member is accepted (a public or new page, or a tag on a page that is gone at publication): the disabled member is refused and tells nothing about the page.
        expect(replies.D.isError).toBe(true);
        expect(codeOf(replies.D)).toBe(acceptedCase(c, source));
      }
    }, 240_000);
  }

  // N-SHOULD-3: a write accepted while the member was enabled and published after it was disabled answers with the bytes an
  // ungranted member gets when the page it was accepted on turns unreadable to it before publication (the member's own
  // page, read by it alone, is exactly that once it is disabled). Receipt ids and times are masked.
  const scrub = (t: string): string => t.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>');
  const OWN = 'notes/x-only-page';
  /** The readers of the page become z-example alone, its revision unchanged (the revision trigger is paused for this one update). */
  async function hideFromY(source: Source): Promise<void> {
    await engine.transaction(async tx => {
      await tx.executeRaw('ALTER TABLE pages DISABLE TRIGGER pages_knowledge_revision');
      await tx.executeRaw(`UPDATE pages SET frontmatter = jsonb_set(frontmatter, '{readable_by}', $3::jsonb) WHERE source_id = $1 AND slug = $2`, [source, OWN, JSON.stringify([Z])]);
      await tx.executeRaw('ALTER TABLE pages ENABLE TRIGGER pages_knowledge_revision');
    });
  }
  const PUBLICATION: Case[] = [
    { name: 'put_page own page', op: 'put_page', slug: OWN, content: page('X only page') },
    { name: 'put_page own page, keeps its readers', op: 'put_page', slug: OWN },
    { name: 'add_tag own page', op: 'add_tag', slug: OWN },
    { name: 'put_page public', op: 'put_page', slug: 'notes/public-page', content: page('Public page') },
    { name: 'add_tag public', op: 'add_tag', slug: 'notes/public-page' },
    { name: 'put_page missing', op: 'put_page', slug: MISSING, content: page('Fresh') },
    { name: 'add_tag missing', op: 'add_tag', slug: MISSING },
  ];
  const withReaders = (c: Case, who: 'D' | 'U'): Case => c.name === 'put_page own page, keeps its readers' ? { ...c, content: page('X only page', `[${who === 'D' ? X : Y}]`) } : c;
  for (const kind of ['token', 'client'] as const) for (const source of SOURCES) for (const c of PUBLICATION) {
    test(`publication, ${kind} on ${source}: ${c.name}`, async () => {
      const own = c.slug === OWN;
      const run = async (who: 'D' | 'U', hook: () => Promise<void>): Promise<Reply> => {
        await seed(source);
        // U reads and writes the page it is named on; D's page names x-example, whose liveness is what the hook ends.
        if (who === 'U') await importFromContent(engine, OWN, page('X only page', `[${Y}]`), { sourceId: source, noEmbed: true });
        await engine.executeRaw('UPDATE access_members SET disabled_at = NULL WHERE id = $1', [X]);
        let fired = false;
        installFaultHook(async (point, detail) => {
          if (point === 'consumer:preparing' && detail.operation === c.op && detail.sourceId === source && !fired) { fired = true; await hook(); }
        });
        try { return await call(source, auths.get(key(kind, source, who))!, withReaders(c, who)); } finally {
          installFaultHook(undefined);
          expect(fired).toBe(true);
          await engine.executeRaw('UPDATE access_members SET disabled_at = now() WHERE id = $1', [X]);
        }
      };
      const dPublish = await run('D', () => engine.executeRaw('UPDATE access_members SET disabled_at = now() WHERE id = $1', [X]).then(() => undefined));
      const published = await snapshot(source, c.slug);
      const dState = { page: published.page };
      await seed(source);
      expect(dState.page).toEqual((await snapshot(source, c.slug)).page);
      // The ungranted member's page turns unreadable to it (readers rewritten to z-example) while its accepted write prepares.
      const uPublish = own ? await run('U', () => hideFromY(source)) : null;
      await engine.executeRaw('UPDATE access_members SET disabled_at = now() WHERE id = $1', [X]);
      await seed(source);
      const dSubmit = await call(source, auths.get(key(kind, source, 'D'))!, withReaders(c, 'D'));
      records.push({ section: 'publication', kind, source, case: c.name, Dpublish: brief(dPublish), Dsubmit: brief(dSubmit), Upublish: uPublish ? brief(uPublish) : 'n/a: U is accepted',
        Dpublishtext: scrub(dPublish.text), Dsubmittext: scrub(dSubmit.text), Upublishtext: uPublish ? scrub(uPublish.text) : null });
      expect(dPublish.isError).toBe(true);
      if (uPublish) expect(scrub(dPublish.text)).toBe(scrub(asUnbound(uPublish.text)));
      // Where the ungranted member is accepted, publication refuses the disabled member as submission does (a missing page's tag is the
      // page_identity_changed receipt preparation gives every writer, whatever its member).
      const { code, message } = JSON.parse(dPublish.text) as { code: string; message: string };
      const submitted = JSON.parse(dSubmit.text) as { code: string; message: string };
      if (!own) expect({ code, message }).toEqual(c.name === 'add_tag missing' ? { code: 'page_not_found', message: 'The accepted page no longer exists.' } : { code: submitted.code, message: submitted.message });
    }, 240_000);
  }
});
