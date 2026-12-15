/**
 * A citation is judged by its source as the body wrote it, before any rename alias resolves:
 *   - a path that now aliases a private root-level page hides, as every path to an unreadable page does (the read
 *     resolved the alias first and then applied the bare-word rule to the target, so the citation showed);
 *   - a bare word that aliases a private path shows, exactly as an unknown bare word does (the read hid it, which told
 *     the reader that the private page exists).
 * get_page, get_chunks and search_exact read through the one citation filter. A writer who cannot read the aliased
 * private page is refused a whole-page replace over the path citation, as before.
 *
 * The Rust engine answers only the trusted local caller (mcp/engine-access-refusal.ts) and its public updateSlug
 * refuses, so the remote reads run on PGLite and Postgres; a native Rust case runs the shared filter over an alias
 * recorded through the addon store.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { withoutHiddenSourceBullets } from '../src/core/timeline-source-blocks.ts';
import { loadRustArmAddon, newRustBrain, removeBrainDir, rustArmRequested } from './engine-parity/rust-arm.ts';

const OWNER = 'owner-example', UNLISTED = 'unlisted-example';
// A private page first written at a path, then renamed to a root-level slug: the path stays as its alias.
const OLD_PATH = 'notes/alias-written-old-path', ROOT = 'aliaswrittenroot';
// A private page first written at a bare root-level slug, then renamed to a path: the bare word stays as its alias.
const OLD_BARE = 'aliaswrittenbare', TARGET = 'notes/alias-written-target';
const UNKNOWN_BARE = 'aliaswrittennosuch';
const PATH_HOST = 'notes/alias-written-path-host', BARE_HOST = 'notes/alias-written-bare-host', UNKNOWN_HOST = 'notes/alias-written-unknown-host';
const SECRET = 'canary-alias-written-cited';
const PATH_SECRET = 'canary-alias-written-path-cited';
const PHRASE = 'aliaswrittenphrase';
const body = (source: string, secret = SECRET) => `# Host\n\npublic ${PHRASE}\n\nprose ${secret} [Source: ${source}, 2024-01-01]\n\n- **2024-01-02** | ${source} — ${secret} bullet\n`;
const strip = (text: string, source: string, host = '') => (host ? text.replaceAll(host, '<host>') : text).replaceAll(source, '<source>');

type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };

for (const kind of testBackends()) {
  describe(`a citation is judged as written, before its alias resolves (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let unlisted: Auth;
    const call = async (name: string, params: Record<string, unknown>) => {
      const out = await dispatchToolCall(engine, name, params, { remote: true, transport: 'http', auth: unlisted, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
      return { error: out.isError === true, text: out.content.map(part => part.text).join('\n') };
    };

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
      for (const member of [OWNER, UNLISTED]) await addMember(engine, member);
      await setOwner(engine, OWNER);
      __resetPrivateVisibilityCacheForTests();
      const t = await mintLegacyToken(engine, { name: 'alias-written-unlisted', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: t.id }, { member: UNLISTED });
      unlisted = { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: UNLISTED, groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
      await engine.executeRaw(`INSERT INTO config (key, value) VALUES ('write_gate.agent_mode', 'off') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
      const put = (slug: string, compiled_truth: string, frontmatter: Record<string, unknown> = {}) =>
        engine.putPage(slug, { type: 'note', title: slug, compiled_truth, timeline: '', frontmatter }, { sourceId: 'default' });
      await put(OLD_PATH, 'Private.', { visibility: 'private' });
      expect(await engine.updateSlug(OLD_PATH, ROOT)).toBe(1);
      await put(OLD_BARE, 'Private.', { visibility: 'private' });
      expect(await engine.updateSlug(OLD_BARE, TARGET)).toBe(1);
      for (const [host, source, secret] of [[PATH_HOST, OLD_PATH, PATH_SECRET], [BARE_HOST, OLD_BARE, SECRET], [UNKNOWN_HOST, UNKNOWN_BARE, SECRET]] as const) {
        await put(host, body(source, secret));
        await installFixtureChunks(engine, host, [
          { chunk_index: 0, chunk_text: `public ${PHRASE}`, chunk_source: 'compiled_truth' },
          { chunk_index: 1, chunk_text: `prose ${secret} [Source: ${source}, 2024-01-01]`, chunk_source: 'compiled_truth' },
        ]);
      }
    }, 180_000);

    afterAll(async () => { await close?.(); });

    test('precondition: both renames left an alias to a private page', async () => {
      expect(await engine.resolveSlugWithAlias(OLD_PATH, 'default')).toBe(ROOT);
      expect(await engine.resolveSlugWithAlias(OLD_BARE, 'default')).toBe(TARGET);
      expect((await call('get_page', { slug: ROOT })).error).toBe(true);
      expect((await call('get_page', { slug: TARGET })).error).toBe(true);
    }, 60_000);

    test('a path alias of a private root-level page hides from get_page, get_chunks and search_exact', async () => {
      const page = await call('get_page', { slug: PATH_HOST, include_content: true });
      expect(page.error).toBe(false);
      expect(page.text).toContain(PHRASE);
      const chunks = await call('get_chunks', { slug: PATH_HOST });
      const exact = await call('search_exact', { phrase: PATH_SECRET });
      const matches = JSON.stringify((JSON.parse(exact.text) as { matches: unknown[] }).matches);
      expect({ page: page.text.includes(PATH_SECRET), chunks: chunks.text.includes(PATH_SECRET), exact: matches.includes(PATH_SECRET) || matches.includes(PATH_HOST) })
        .toEqual({ page: false, chunks: false, exact: false });
    }, 60_000);

    test('a bare alias of a private path reads exactly as an unknown bare word', async () => {
      const aliased = await call('get_page', { slug: BARE_HOST, include_content: true });
      const unknown = await call('get_page', { slug: UNKNOWN_HOST, include_content: true });
      expect(aliased.text).toContain(`${SECRET} [Source: ${OLD_BARE}`);
      expect(unknown.text).toContain(`${SECRET} [Source: ${UNKNOWN_BARE}`);
      const content = (text: string) => String((JSON.parse(text.split('\n[gbrain')[0]!) as { content: string }).content);
      expect(strip(content(aliased.text), OLD_BARE, BARE_HOST)).toBe(strip(content(unknown.text), UNKNOWN_BARE, UNKNOWN_HOST));
      const chunks = (slug: string, source: string) => call('get_chunks', { slug })
        .then(out => (JSON.parse(out.text) as Array<{ chunk_text: string }>).map(row => strip(row.chunk_text, source, slug)));
      expect(await chunks(BARE_HOST, OLD_BARE)).toEqual(await chunks(UNKNOWN_HOST, UNKNOWN_BARE));
    }, 60_000);

    test('a writer who cannot read the aliased private page is refused a whole-page replace over the path citation', async () => {
      const read = await call('get_page', { slug: PATH_HOST, include_content: true });
      const { content, revision } = JSON.parse(read.text.split('\n[gbrain')[0]!) as { content: string; revision: string };
      const saved = await call('put_page', { slug: PATH_HOST, content: content.replace('public', 'public edited'), expected_revision: revision, request_id: randomUUID(), wait_ms: 30_000 });
      expect(saved.error).toBe(true);
      const stored = await dispatchToolCall(engine, 'get_page', { slug: PATH_HOST, include_content: true }, { remote: false, sourceId: 'default' } as never);
      expect(stored.content.map(part => part.text).join('\n')).toContain(`[Source: ${OLD_PATH}`);
    }, 120_000);
  });
}

// The citation filter is shared TypeScript; on a Rust brain it reads the alias through the engine's typed
// resolveSlugWithAlias. The public Rust updateSlug refuses, so the alias is recorded through the addon store.
describe.skipIf(!rustArmRequested())('a citation is judged as written, before its alias resolves (rust)', () => {
  test('the shared filter hides a path alias of a private root page and shows a bare alias of a private path', async () => {
    await loadRustArmAddon();
    const { engine, dir } = newRustBrain();
    try {
      await engine.connect({ engine: 'pglite', database_path: dir } as never);
      const brain = engine.openStore('hiddenCitationAliasWritten').brain;
      const put = (slug: string, frontmatter: Record<string, unknown> = {}) => brain.putPage(slug, { type: 'note', title: slug, compiled_truth: 'body', timeline: '', frontmatter }, {});
      await put(ROOT, { visibility: 'private' });
      await put(TARGET, { visibility: 'private' });
      await brain.recordRenameAlias('default', OLD_PATH, ROOT);
      await brain.recordRenameAlias('default', OLD_BARE, TARGET);
      expect(await engine.resolveSlugWithAlias(OLD_PATH, 'default')).toBe(ROOT);
      expect(await engine.resolveSlugWithAlias(OLD_BARE, 'default')).toBe(TARGET);
      __resetPrivateVisibilityCacheForTests();
      const filtered = await withCallerAccess({ hidePrivate: true }, async () => ({
        path: await withoutHiddenSourceBullets(engine, 'default', body(OLD_PATH, PATH_SECRET)),
        bare: await withoutHiddenSourceBullets(engine, 'default', body(OLD_BARE)),
        unknown: await withoutHiddenSourceBullets(engine, 'default', body(UNKNOWN_BARE)),
      }));
      expect(filtered.path.includes(PATH_SECRET)).toBe(false);
      expect(filtered.path).toContain(PHRASE);
      expect(strip(filtered.bare, OLD_BARE)).toBe(strip(filtered.unknown, UNKNOWN_BARE));
      expect(filtered.bare).toContain(SECRET);
    } finally {
      await engine.disconnect().catch(() => undefined);
      removeBrainDir(dir);
    }
  }, 60_000);
});
