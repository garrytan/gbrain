/**
 * The diff an edit says back, for a local `gbrain edit_page --as <member>` preview. The edit is prepared from the stored
 * request, which keeps the local CLI's write trust, so its diff was cut from the whole page: the dated bullet that cites a
 * page the member cannot read showed up as diff context around an edit of the visible bullet beside it, where the member's
 * own key is shown the page without it. Controls on every row: the member's remote key (the shape the preview must
 * equal) and the trusted local caller (which keeps the context).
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
const PRIVATE = 'meetings/zqdiff-private';
const OPEN = 'meetings/zqdiff-open';
const home = mkdtempSync(join(tmpdir(), 'gbrain-as-page-diff-'));
const bullet = (date: string, slug: string, text: string) => `- **${date}** | ${slug} — ${text}\n`;
const note = (title: string, body: string) => `---\ntitle: ${title}\ntype: note\n---\n\n${body}`;
const inlineBody = `Intro line.\n\n${bullet('2027-07-02', PRIVATE, 'zqhidden was discussed')}${bullet('2027-07-01', OPEN, 'zqshown was presented')}`;

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

for (const kind of testBackends()) {
  describe(`--as page edit diff (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let bob: Caller;

    const remote = async (op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await dispatchToolCall(engine, op, { ...params }, { remote: true, transport: 'http', auth: bob, sourceId: 'default', takesHoldersAllowList: ['world'] }));
    });
    const as = async (op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await asCliCallDetail(engine, MEMBER, op, params));
    });
    const local = async (op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await dispatchToolCall(engine, op, { ...params }, { remote: false, sourceId: 'default' }));
    });
    const revision = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
    const seed = (slug: string, content: string) => importFromContent(engine, slug, content, { noEmbed: true } as never);

    beforeAll(async () => withEnv({ GBRAIN_HOME: home }, async () => {
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      await engine.setConfig('embedding_disabled', 'true');
      await registerLocalWriter(engine, 'cli');
      for (const m of [OWNER, MEMBER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      const minted = await mintLegacyToken(engine, { name: 'page-edit-token', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
      bob = { token: '', clientId: 'page-edit-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
        sourceId: 'default', allowedSources: ['default'], hasSourceGrant: true, scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
      await seed(PRIVATE, `---\ntype: meeting\ntitle: Private Sync\nreadable_by: [${OWNER}]\n---\nA private meeting.`);
      await seed(OPEN, '---\ntype: meeting\ntitle: Open Standup\n---\nAn open meeting.');
      for (const who of ['remote', 'as', 'local']) await seed(`notes/zqdiff-${who}`, note('Edit ledger', inlineBody));
    }), 180_000);
    afterAll(async () => { resetGateway(); await disposePersistenceConsumer(engine); await close?.(); });
    afterAll(() => rmSync(home, { recursive: true, force: true }));

    test('edit_page: the diff of an edit beside a bullet that cites a page the member cannot read does not show that bullet for --as, as for the member\'s key', async () => {
      const edit = async (who: string) => ({ slug: `notes/zqdiff-${who}`, request_id: randomUUID(), expected_revision: await revision(`notes/zqdiff-${who}`),
        edits: [{ old_text: 'zqshown was presented', new_text: 'zqshown was updated' }] });
      const seen = { remote: await remote('edit_page', await edit('remote')), as: await as('edit_page', await edit('as')), local: await local('edit_page', await edit('local')) };
      const wrote = (t: string) => t.includes('zqshown was updated');
      expect({ remote: wrote(seen.remote), as: wrote(seen.as), local: wrote(seen.local) }).toEqual({ remote: true, as: true, local: true });
      const names = (t: string) => t.includes('zqhidden');
      expect({ remote: names(seen.remote), as: names(seen.as), local: names(seen.local) }).toEqual({ remote: false, as: false, local: true });
      const stored = async (who: string) => (await engine.getPage(`notes/zqdiff-${who}`))?.compiled_truth ?? '';
      expect({ remote: (await stored('remote')).includes('zqhidden'), as: (await stored('as')).includes('zqhidden'), local: (await stored('local')).includes('zqhidden') })
        .toEqual({ remote: true, as: true, local: true });
    }, 120_000);
  });
}
