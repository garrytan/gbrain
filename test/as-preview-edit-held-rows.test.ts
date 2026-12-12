/**
 * The diff an edit says back, for a local `gbrain edit_page --as <member>` preview of a page whose facts fence shows a
 * row as world while its stored fact is private (a held row, eligibility/fence-overlay.ts). A preview keeps the local
 * CLI's write authority, and a local writer reads held rows, so the edit's diff context (three lines around the edit)
 * showed the held claim where the member's own key is shown the page without it. Only an owner preview reads held rows.
 * Both page kinds are covered, the inline page (persistence/page-prepare.ts editLockedPage) and the segmented page
 * (persistence/page-edit.ts prepareSegmentedEditMutation). Controls on every row: the member's remote key (the shape the
 * preview must equal), the trusted local caller (which keeps the held row) and an owner preview (which keeps it too).
 * The held row is set by a coordinated write, so this covers the PGLite and Postgres arms the shared TS runs on.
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
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { asText } from './helpers/as-cli.ts';
import { asCliCallDetail } from './helpers/as-cli-detail.ts';
import { conversationBody } from './helpers/conversation-page.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const WORLD = 'zqheldworldrow';
const HELD = 'zqheldrowclaim';
const home = mkdtempSync(join(tmpdir(), 'gbrain-as-edit-held-'));
const row = (n: number, claim: string) => ({ rowNum: n, claim, kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', active: true });
const facts = () => renderFactsTable([row(1, `Lia lives in ${WORLD}`), row(2, `Lia keeps bees ${HELD}`)] as never);
/** The facts fence is the last block before the editable line, so the diff's three lines of context reach the held row. */
const pageText = (tail: string) => `---\ntype: note\ntitle: Held rows edit\n---\n# Held rows edit\n\n## Facts\n\n${facts()}\n\nzqeditline marker.\n${tail}`;
const WHO = ['remote', 'as', 'asowner', 'local'] as const;

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

for (const kind of testBackends()) {
  describe(`--as edit_page diff holds back held facts rows (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let bob: Caller;

    const remote = async (op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await dispatchToolCall(engine, op, { ...params }, { remote: true, transport: 'http', auth: bob, sourceId: 'default', takesHoldersAllowList: ['world'] }));
    });
    const as = async (member: string, op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await asCliCallDetail(engine, member, op, params));
    });
    const local = async (op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await dispatchToolCall(engine, op, { ...params }, { remote: false, sourceId: 'default' }));
    });
    const revision = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
    const hold = (slug: string) => engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(
      `UPDATE facts SET visibility = 'private' WHERE source_id = 'default' AND source_markdown_slug = $1 AND row_num = 2 AND expired_at IS NULL`, [slug]), TEST_WRITE_ATTRIBUTION));
    /** One page per caller so each edit starts from the same stored page: its row 2 is held from world-only readers. */
    async function seed(prefix: string, tail: string) {
      for (const who of WHO) {
        const slug = `notes/${prefix}-${who}`;
        await local('put_page', { slug, content: pageText(tail), request_id: randomUUID() });
        await hold(slug);
        const [held] = await engine.executeRaw<{ n: string }>(`SELECT count(*) AS n FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND row_num = 2 AND visibility = 'private' AND expired_at IS NULL`, [slug]);
        expect(Number(held!.n)).toBe(1);
      }
    }
    async function edit(prefix: string) {
      const params = async (who: string) => ({ slug: `notes/${prefix}-${who}`, request_id: randomUUID(), expected_revision: await revision(`notes/${prefix}-${who}`),
        edits: [{ old_text: 'zqeditline marker', new_text: 'zqeditline done' }] });
      const seen = { remote: await remote('edit_page', await params('remote')), as: await as(MEMBER, 'edit_page', await params('as')),
        asowner: await as(OWNER, 'edit_page', await params('asowner')), local: await local('edit_page', await params('local')) };
      for (const who of WHO) expect({ who, wrote: seen[who].includes('zqeditline done') }).toEqual({ who, wrote: true });
      return seen;
    }
    /** The diff's three lines of context reach the held row (row 2) and not the world row above it. */
    const shows = (t: string) => ({ held: t.includes(HELD) });

    beforeAll(async () => withEnv({ GBRAIN_HOME: home }, async () => {
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      await engine.setConfig('embedding_disabled', 'true');
      await registerLocalWriter(engine, 'cli');
      for (const m of [OWNER, MEMBER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      const minted = await mintLegacyToken(engine, { name: 'held-edit-token', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
      bob = { token: '', clientId: 'held-edit-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
        sourceId: 'default', allowedSources: ['default'], hasSourceGrant: true, scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
    }), 180_000);
    afterAll(async () => { resetGateway(); await disposePersistenceConsumer(engine); await close?.(); });
    afterAll(() => rmSync(home, { recursive: true, force: true }));

    test('an inline page: the edit diff for --as shows no held row, as for the member\'s key; an owner preview and the local caller keep it', async () => {
      await seed('zqheld-inline', '');
      const seen = await edit('zqheld-inline');
      expect(shows(seen.remote)).toEqual({ held: false });
      expect(shows(seen.as)).toEqual({ held: false });
      expect(shows(seen.asowner)).toEqual({ held: true });
      expect(shows(seen.local)).toEqual({ held: true });
    }, 120_000);

    test('a segmented page: the edit diff for --as shows no held row, as for the member\'s key; an owner preview and the local caller keep it', async () => {
      await engine.setConfig('pages.segmented_storage', 'on');
      await seed('zqheld-seg', `\n${conversationBody(1_200_000, { seed: 31 })}\n`);
      const [stored] = await engine.executeRaw<{ body_storage: string }>("SELECT body_storage FROM pages WHERE source_id='default' AND slug=$1", ['notes/zqheld-seg-as']);
      expect(stored?.body_storage).toBe('segmented');
      const seen = await edit('zqheld-seg');
      expect(shows(seen.remote)).toEqual({ held: false });
      expect(shows(seen.as)).toEqual({ held: false });
      expect(shows(seen.asowner)).toEqual({ held: true });
      expect(shows(seen.local)).toEqual({ held: true });
    }, 300_000);
  });
}
