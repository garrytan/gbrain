/**
 * A facts row a page shows as world while its stored fact is private is held from a caller whose fact reads are
 * world-only (eligibility/fence-overlay.ts heldRowSql). assemble_evidence drops a held row's line from a remote member's
 * evidence text, but its local branch stamped trust without that filter, and a local `--as <member>` preview runs with
 * `remote` false, so the preview read the held row the member's own key never gets. Under --as the held row now stays out
 * of the evidence as it does for the remote member. Controls: the remote member gets no held row; the trusted local
 * caller still reads it; the world row reaches every reader. get_page around_chunk_id reads the chunk around a held row
 * the same way (its world-only filter already covers --as; the case pins it). The held row is set by a coordinated write,
 * so this covers the PGLite and Postgres arms the shared TS runs on.
 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { openAsPreview } from '../src/cli/as-preview.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { testBackends } from './helpers/test-backends.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const opened = new Map<string, { engine: BrainEngine; close: () => Promise<void> }>();
beforeAll(async () => {
  for (const backend of testBackends()) {
    for (const key of ['evidence', 'around']) {
      if (backend === 'postgres') { opened.set(`${backend}:${key}`, await isolatedPersistencePostgres(process.env.DATABASE_URL!)); continue; }
      const e = new PGLiteEngine();
      await e.connect({ engine: 'pglite' } as never);
      await e.initSchema();
      opened.set(`${backend}:${key}`, { engine: e, close: () => e.disconnect() });
    }
  }
}, 120_000);
afterAll(async () => { for (const o of opened.values()) await o.close(); });

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const SLUG = 'people/lia-held-example';
const WORLD = 'Lia lives in zqheldworldrow';
const HELD = 'Lia keeps bees zqheldevidencerow';
const row = (n: number, claim: string, visibility = 'world') => ({ rowNum: n, claim, kind: 'fact', confidence: 1, visibility, notability: 'medium', active: true });
const page = (rows: ReturnType<typeof row>[]) => `---\ntype: person\ntitle: Lia Held Example\n---\n# Lia Held Example\n\nProfile.\n\n## Facts\n\n${renderFactsTable(rows as never)}\n`;

afterEach(() => resetGateway());

type Seeded = { bob: AuthInfo; chunkIds: number[]; local: (op: string, p: Record<string, unknown>) => Promise<string> };
const text = (out: { content: Array<{ text: string }> }) => out.content.map(c => c.text).join('\n');

/** The member, a page whose row 2 is held from world-only readers, and the page's chunk ids. */
async function seedHeld(engine: BrainEngine): Promise<Seeded> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, OWNER);
  await setOwner(engine, OWNER);
  await addMember(engine, MEMBER);
  const minted = await mintLegacyToken(engine, { name: 'lia-held-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  const bob = { token: '', clientId: 'lia-held-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as AuthInfo;
  const local = async (op: string, p: Record<string, unknown>) => text(await dispatchToolCall(engine, op, p, { remote: false, sourceId: 'default' } as never) as never);
  await local('put_page', { slug: SLUG, content: page([row(1, WORLD), row(2, HELD)]), request_id: randomUUID() });
  // The stored fact narrows to private while the body keeps the world cell: the row is held from world-only readers.
  await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(`UPDATE facts SET visibility = 'private' WHERE source_id = 'default' AND source_markdown_slug = $1 AND row_num = 2 AND expired_at IS NULL`, [SLUG]), TEST_WRITE_ATTRIBUTION));
  __resetPrivateVisibilityCacheForTests();
  const chunks = await engine.executeRaw<{ id: number }>(`SELECT c.id FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE p.source_id = 'default' AND p.slug = $1 ORDER BY c.id`, [SLUG]);
  return { bob, chunkIds: chunks.map(c => Number(c.id)), local };
}

/** One read as the remote member, a local `--as` preview of the member and the trusted local caller: which rows it shows. */
async function threeWays(engine: BrainEngine, seeded: Seeded, op: string, params: Record<string, unknown>) {
  const preview = await openAsPreview(engine, MEMBER, op, true);
  const as = text(await preview.run(() => dispatchToolCall(engine, op, { ...params }, preview.context({ remote: false, sourceId: 'default' }) as never)) as never);
  const remote = text(await dispatchToolCall(engine, op, { ...params }, { remote: true, transport: 'http', auth: seeded.bob, sourceId: 'default', takesHoldersAllowList: ['world'] } as never) as never);
  const seen = (t: string) => ({ world: t.includes(WORLD), held: t.includes(HELD) });
  return { remote: seen(remote), as: seen(as), local: seen(await seeded.local(op, params)) };
}

const WANT = { remote: { world: true, held: false }, as: { world: true, held: false }, local: { world: true, held: true } };

for (const backend of testBackends()) {
  test(`assemble_evidence: a --as preview gets no held facts row, as a remote member does (${backend})`, async () => {
    const { engine } = opened.get(`${backend}:evidence`)!;
    const seeded = await seedHeld(engine);
    const params = { hits: seeded.chunkIds.map(id => ({ source_id: 'default', slug: SLUG, chunk_id: id })) };
    expect(await threeWays(engine, seeded, 'assemble_evidence', params)).toEqual(WANT);
  });

  test(`get_page around_chunk_id: a --as preview reads the chunk without the held facts row, as a remote member does (${backend})`, async () => {
    const { engine } = opened.get(`${backend}:around`)!;
    const seeded = await seedHeld(engine);
    const rows = await engine.executeRaw<{ id: number; chunk_text: string }>(`SELECT id, chunk_text FROM content_chunks WHERE id = ANY($1::int[])`, [seeded.chunkIds]);
    const held = rows.find(r => r.chunk_text.includes(HELD));
    expect(held).toBeDefined();
    expect(await threeWays(engine, seeded, 'get_page', { slug: SLUG, body: 'window', around_chunk_id: Number(held!.id) })).toEqual(WANT);
  });
}
