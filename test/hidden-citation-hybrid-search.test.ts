/**
 * search (default hybrid and keyword), query and recall hide a private page's citation from a remote reader for a body
 * written with CRLF line endings and for a citation whose path is now an alias of a private page.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: these reads answer through the shared citation filter, so a citation of a page the caller cannot read
 *    never shows, however the body ends its lines and whether or not the cited path was renamed. The host page itself
 *    stays findable by its public words.
 *  - Regression: a fence line ending in CR did not count as a fence (citation-fence.ts, page-body/cite-fence.ts), so a
 *    citation after a CRLF code block showed; and a citation path that aliases a private root-level page resolved to the
 *    bare root slug before the check (timeline-source-blocks.ts), so the bare-word rule showed it. Both reached every
 *    read below.
 *  - Why existing coverage misses it: hidden-citation-crlf-fence.test.ts and hidden-citation-alias-written.test.ts cover
 *    get_page, get_chunks and search_exact only.
 *  - Seam: none. Real engines and real dispatch, as a remote HTTP caller bound to a member who reads no private page.
 *    The Rust engine refuses every remote caller before any work (mcp/engine-access-refusal.ts), so it has no arm here.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { seedPage } from './helpers/keyword-paging-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';

const OWNER = 'owner-example', UNLISTED = 'unlisted-example';
const SECRET_PAGE = 'notes/hybrid-secret';
// A private page first written at a path, then renamed to a root-level slug: the path stays as its alias.
const OLD_PATH = 'notes/hybrid-old-path', ROOT = 'hybridsecretroot';
/** One public word every host carries, so one search finds them all. */
const PUBLIC = 'hybridpublicword';

const fenced = (eol: string, token: string) =>
  [`${PUBLIC} intro`, '', '```', 'code line', '', '```', `${token} secret info [Source: ${SECRET_PAGE}, 2026-01-01]`, ''].join(eol);
const HOSTS = {
  crlf: { slug: 'notes/hybrid-host-crlf', token: 'tokhybridcrlf', body: fenced('\r\n', 'tokhybridcrlf') },
  lf: { slug: 'notes/hybrid-host-lf', token: 'tokhybridlf', body: fenced('\n', 'tokhybridlf') },
  alias: { slug: 'notes/hybrid-host-alias', token: 'tokhybridalias', body: `${PUBLIC} intro\n\ntokhybridalias secret text [Source: ${OLD_PATH}, 2026-01-01]\n` },
  aliasBullet: { slug: 'notes/hybrid-host-alias-bullet', token: 'tokhybridbullet', body: `${PUBLIC} intro\n\n- **2026-02-01** | ${OLD_PATH} — tokhybridbullet secret\n` },
} as const;
type Host = keyof typeof HOSTS;
const NAMES = Object.keys(HOSTS) as Host[];

type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };

/** Every read under test, by the label a failure names. */
const READS: Array<[string, (q: string) => [string, Record<string, unknown>]]> = [
  ['search (default)', q => ['search', { query: q }]],
  ['search (keyword)', q => ['search', { query: q, match: 'keyword' }]],
  ['query', q => ['query', { query: q }]],
  ['recall', q => ['recall', { query: q }]],
];

for (const kind of testBackends()) {
  describe(`search, query and recall hide CRLF and alias citations from a remote reader (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let unlisted: Auth;
    const call = async (name: string, params: Record<string, unknown>) => {
      const out = await dispatchToolCall(engine, name, params, { remote: true, transport: 'http', auth: unlisted, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
      return { error: out.isError === true, text: out.content.map(part => part.text).join('\n') };
    };
    /** Which host tokens a read's answer shows. */
    const leaked = (text: string) => NAMES.filter(name => text.toLowerCase().includes(HOSTS[name].token));

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
      for (const member of [OWNER, UNLISTED]) await addMember(engine, member);
      await setOwner(engine, OWNER);
      __resetPrivateVisibilityCacheForTests();
      const t = await mintLegacyToken(engine, { name: 'hybrid-search-unlisted', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: t.id }, { member: UNLISTED });
      unlisted = { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: UNLISTED, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
      await seedPage(engine, SECRET_PAGE, 'Private.', { frontmatter: { visibility: 'private' } });
      await seedPage(engine, OLD_PATH, 'Private.', { frontmatter: { visibility: 'private' } });
      expect(await engine.updateSlug(OLD_PATH, ROOT)).toBe(1);
      for (const name of NAMES) await seedPage(engine, HOSTS[name].slug, HOSTS[name].body);
    }, 180_000);

    afterAll(async () => { await close?.(); });

    test('precondition: every host is chunked with its token, and the CRLF body keeps its CR', async () => {
      for (const name of NAMES) {
        const rows = await engine.executeRaw<{ text: string }>(
          `SELECT string_agg(c.chunk_text, ' ') AS text FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE p.source_id = 'default' AND p.slug = $1`, [HOSTS[name].slug]);
        expect({ name, chunked: (rows[0]?.text ?? '').toLowerCase().includes(HOSTS[name].token) }).toEqual({ name, chunked: true });
      }
      const page = await engine.getPage(HOSTS.crlf.slug);
      expect(page?.compiled_truth.includes('\r\n')).toBe(true);
    }, 60_000);

    for (const [label, build] of READS) {
      test(`${label} by the public word finds every host and shows no hidden citation`, async () => {
        const out = await call(...build(PUBLIC));
        expect(out.error).toBe(false);
        expect(NAMES.filter(name => !out.text.includes(HOSTS[name].slug))).toEqual([]);
        expect(leaked(out.text)).toEqual([]);
      }, 60_000);

      test(`${label} by each hidden token shows no hidden citation`, async () => {
        const shown: string[] = [];
        for (const name of NAMES) {
          const out = await call(...build(HOSTS[name].token));
          expect(out.error).toBe(false);
          if (leaked(out.text).length) shown.push(name);
        }
        expect(shown).toEqual([]);
      }, 120_000);
    }
  });
}
