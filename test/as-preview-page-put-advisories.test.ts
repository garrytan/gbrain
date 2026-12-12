/**
 * The advisories a put_page reply carries (dangling links, similar pages, writer lint) for a local
 * `gbrain put --as <member>` preview. The write keeps the CLI's trust, but what the reply says is what the member's key
 * is told; the advisories were decided on the bare remote flag, so the preview's reply:
 *  - listed a broken link that sits inside a dated bullet citing a page the member cannot read (the member's key
 *    scans the body as the member reads it);
 *  - named a page the member cannot read as a look-alike of the new page;
 *  - ran the link-target lookup the member's key skips, so its writer_lint carried findings of another shape.
 * Controls on every row: the member's remote key (the shape the preview must equal) and the trusted local caller
 * (which keeps the full detail).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { asText } from './helpers/as-cli.ts';
import { asCliCallDetail } from './helpers/as-cli-detail.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const PRIVATE = 'meetings/zqadv-private';
const home = mkdtempSync(join(tmpdir(), 'gbrain-as-page-adv-'));
const bullet = (date: string, slug: string, text: string) => `- **${date}** | ${slug} — ${text}\n`;

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

/** The reply object whichever caller produced it: an MCP envelope's JSON text, or the handler's own object. */
function reply(raw: unknown): Record<string, unknown> {
  const out = raw as { content?: Array<{ text?: string }> };
  if (Array.isArray(out?.content)) return JSON.parse(out.content[0]?.text ?? '{}');
  return raw as Record<string, unknown>;
}
const advisory = (out: Record<string, unknown>, key: string) => (out[key] ?? (out.write_request as Record<string, unknown> | undefined)?.[key]) as Record<string, unknown> | undefined;

for (const kind of testBackends()) {
  describe(`--as put_page advisories (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let bob: Caller;

    const remote = async (op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return reply(await dispatchToolCall(engine, op, { ...params }, { remote: true, transport: 'http', auth: bob, sourceId: 'default', takesHoldersAllowList: ['world'] }));
    });
    const as = async (op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return reply(await asCliCallDetail(engine, MEMBER, op, params));
    });
    const local = async (op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return reply(await dispatchToolCall(engine, op, { ...params }, { remote: false, sourceId: 'default' }));
    });
    const put = (who: 'remote' | 'as' | 'local', content: string, slugPrefix = 'notes/zqadv') => {
      const params = { slug: `${slugPrefix}-${who}`, request_id: randomUUID(), content };
      return who === 'remote' ? remote('put_page', params) : who === 'as' ? as('put_page', params) : local('put_page', params);
    };

    beforeAll(async () => withEnv({ GBRAIN_HOME: home }, async () => {
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      await engine.setConfig('embedding_disabled', 'true');
      await engine.setConfig('writer.lint_on_put_page', 'true');
      await engine.setConfig('put_page.similar_pages', 'true');
      await registerLocalWriter(engine, 'cli');
      for (const m of [OWNER, MEMBER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      const minted = await mintLegacyToken(engine, { name: 'page-adv-token', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
      bob = { token: '', clientId: 'page-adv-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
        sourceId: 'default', allowedSources: ['default'], hasSourceGrant: true, scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
      await importFromContent(engine, PRIVATE, `---\ntype: meeting\ntitle: Zqadv Private Retreat Planning\nreaders: [${OWNER}]\nreadable_by: [${OWNER}]\n---\nA private meeting.`, { noEmbed: true } as never);
    }), 180_000);
    afterAll(async () => { resetGateway(); await disposePersistenceConsumer(engine); await close?.(); });
    afterAll(() => rmSync(home, { recursive: true, force: true }));

    test('dangling_links: a broken link inside a bullet that cites a page the member cannot read is not listed for --as, as for the member\'s key', async () => {
      const content = `---\ntype: note\ntitle: Link ledger\n---\n\nSee [[notes/zqvisible-missing]].\n\n${bullet('2027-07-02', PRIVATE, 'met about [[notes/zqhiddenlink-missing]]')}`;
      const seen: Record<string, unknown> = {};
      for (const who of ['remote', 'as', 'local'] as const) seen[who] = JSON.stringify(advisory(await put(who, content), 'dangling_links') ?? null);
      const named = (t: unknown) => ({ visible: String(t).includes('zqvisible-missing'), hidden: String(t).includes('zqhiddenlink-missing') });
      expect({ remote: named(seen.remote), as: named(seen.as), local: named(seen.local) }).toEqual({
        remote: { visible: true, hidden: false }, as: { visible: true, hidden: false }, local: { visible: true, hidden: true } });
    }, 120_000);

    test('similar_pages: a page the member cannot read is not named as a look-alike for --as, as for the member\'s key', async () => {
      const content = '---\ntype: meeting\ntitle: Zqadv Private Retreat Planning\n---\n\nA new meeting note.';
      const seen: Record<string, unknown> = {};
      for (const who of ['remote', 'as', 'local'] as const) seen[who] = JSON.stringify(advisory(await put(who, content, 'meetings/zqadv-similar'), 'similar_pages') ?? null);
      const names = (t: unknown) => String(t).includes('zqadv-private');
      expect({ remote: names(seen.remote), as: names(seen.as), local: names(seen.local) }).toEqual({ remote: false, as: false, local: true });
    }, 120_000);

    test('writer_lint: the lint of a put has the shape the member\'s key gets (no link-target lookup) for --as', async () => {
      const content = '---\ntype: note\ntitle: Lint ledger\n---\n\nSee [[notes/zqlint-missing-target]] for the plan.';
      const lint: Record<string, unknown> = {};
      for (const who of ['remote', 'as', 'local'] as const) lint[who] = JSON.stringify(advisory(await put(who, content, 'notes/zqlint'), 'writer_lint') ?? null).replaceAll(`zqlint-${who}`, 'zqlint-X');
      expect(lint.as).toEqual(lint.remote);
      expect(lint.local).not.toEqual(lint.remote);
    }, 120_000);
  });
}
