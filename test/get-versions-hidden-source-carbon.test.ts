/**
 * carbon 13(a): get_versions answers a remote caller's version bodies through the hidden-citation filter even when the
 * version's page has no live row to name its source (the read scope is '__all__' and the page row vanished between the
 * version read and the live read). The old code then skipped the filter and returned the bullet whole; it must fail
 * closed: the body of such a version is withheld (`body_unreadable`), never shown unfiltered. With a live row, the
 * bullet is dropped and the public text stays; the trusted local caller still reads every body.
 * Real seams: dispatchToolCall as a remote caller, then as the local caller; PGLite, and Postgres with DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const SRC = 'source-a';
const HIDDEN = 'meetings/rowan-versions-private';
const SLUG = 'notes/rowan-versions';
const SECRET = 'zqrowanversionsecret';
const PUBLIC = 'zqrowanversionpublic';
const page = (n: number) => `---\ntype: note\ntitle: Versions\n---\nProse ${PUBLIC} ${n}.\n\n- **2025-06-18** | ${HIDDEN} — ${SECRET} remark\n`;

for (const kind of testBackends()) {
  describe(`get_versions hides citation bullets of unreadable pages when the source is unknown (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    let auth: AuthInfo;

    /** A remote member whose federated read grant names the source (ctx.sourceId '__all__' reads through it), or the trusted local caller. */
    async function versions(opts: { remote: boolean; sourceId: string }): Promise<string> {
      const result = await dispatchToolCall(engine, 'get_versions', { slug: SLUG, include_body: true },
        opts.remote ? { remote: true, transport: 'http', auth, sourceId: opts.sourceId, takesHoldersAllowList: ['world'] } : { remote: false, sourceId: opts.sourceId });
      const text = result.content.map(c => c.text).join('\n');
      if (result.isError) throw new Error(text);
      return text;
    }

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [SRC]);
      await importFromContent(engine, HIDDEN, '---\ntype: meeting\ntitle: Private\nvisibility: private\n---\nPrivate.\n', { sourceId: SRC, noEmbed: true });
      await importFromContent(engine, SLUG, page(1), { sourceId: SRC, noEmbed: true });
      await engine.createVersion(SLUG, { sourceId: SRC });
      await importFromContent(engine, SLUG, page(2), { sourceId: SRC, noEmbed: true });
      await addMember(engine, 'alice-example');
      const minted = await mintLegacyToken(engine, { name: 'rowan-versions-token', scopes: ['read'], sourceGrant: [SRC], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: 'alice-example' });
      auth = { token: '', clientId: 'rowan-versions-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: 'alice-example', groups: [] }, sourceId: SRC,
        allowedSources: [SRC], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as AuthInfo;
    }, 120_000);

    afterAll(async () => { await close?.(); }, 60_000);

    test('with a live row, a remote caller sees the public text and not the hidden bullet; the local caller sees both', async () => {
      const remote = await versions({ remote: true, sourceId: SRC });
      expect({ publicText: remote.includes(PUBLIC), secret: remote.includes(SECRET), hiddenSlug: remote.includes(HIDDEN) }).toEqual({ publicText: true, secret: false, hiddenSlug: false });
      const local = await versions({ remote: false, sourceId: SRC });
      expect({ publicText: local.includes(PUBLIC), secret: local.includes(SECRET) }).toEqual({ publicText: true, secret: true });
    });

    test('with no live row to name the source, a remote caller gets no body that could hold the hidden bullet', async () => {
      const spy = spyOn(engine, 'readPagesForVersionHistory').mockImplementation(async () => []);
      try {
        const remote = await versions({ remote: true, sourceId: '__all__' });
        const rows = JSON.parse(remote) as Array<Record<string, unknown>>;
        expect(rows.length).toBeGreaterThan(0);
        expect({ secret: remote.includes(SECRET), hiddenSlug: remote.includes(HIDDEN), bodies: rows.filter(v => 'compiled_truth' in v || 'timeline' in v).length,
          unreadable: rows.every(v => v.body_unreadable === true) }).toEqual({ secret: false, hiddenSlug: false, bodies: 0, unreadable: true });
        // The trusted local caller reads every body, as before.
        const local = await versions({ remote: false, sourceId: '__all__' });
        expect(local.includes(SECRET)).toBe(true);
      } finally { spy.mockRestore(); }
    });
  });
}
