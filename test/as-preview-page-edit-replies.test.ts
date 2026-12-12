/**
 * What an edit or an append says back about text the caller cannot read, for a local `gbrain <op> --as <member>`
 * preview. The preview runs the op handler with `remote` false and the member's read policy on, so a reply or a
 * refusal decided on the bare flag answered the preview as the trusted local CLI:
 *  - edit_page matched (and named) a dated bullet that cites a page the member cannot read, where the member's key
 *    is told the text is not there;
 *  - an edit of a segmented page that holds such a bullet went on to be matched, where the member's key is refused;
 *  - the tail_changed refusal of append_page handed the preview the current tail digest of a region that holds such a
 *    bullet, a hash oracle the member's key is never given.
 * Controls on every row: the member's remote key (the shape the preview must equal) and the trusted local caller
 * (which keeps the detail).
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
import { conversationBody } from './helpers/conversation-page.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const PRIVATE = 'meetings/zqedit-private';
const OPEN = 'meetings/zqedit-open';
const home = mkdtempSync(join(tmpdir(), 'gbrain-as-page-edit-'));
const bullet = (date: string, slug: string, text: string) => `- **${date}** | ${slug} — ${text}\n`;
const note = (title: string, body: string) => `---\ntitle: ${title}\ntype: note\n---\n\n${body}`;
const inlineBody = `Intro line.\n\n${bullet('2027-07-02', PRIVATE, 'zqhidden was discussed')}${bullet('2027-07-01', OPEN, 'zqshown was presented')}`;
const sha = (s: string) => new Bun.CryptoHasher('sha256').update(s).digest('hex');

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

for (const kind of testBackends()) {
  describe(`--as page edit and append replies (${kind})`, () => {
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
      await engine.setConfig('pages.segmented_storage', 'on');
      for (const who of ['remote', 'as', 'local']) {
        await seed(`notes/zqedit-${who}`, note('Edit ledger', inlineBody));
        await seed(`notes/zqappend-${who}`, note('Append ledger', inlineBody));
        await seed(`notes/zqseg-${who}`, note('Segmented ledger', `${bullet('2027-07-02', PRIVATE, 'zqsegsecret was discussed')}${conversationBody(1_200_000, { seed: 21 })}\n`));
      }
      const [row] = await engine.executeRaw<{ body_storage: string }>("SELECT body_storage FROM pages WHERE source_id='default' AND slug=$1", ['notes/zqseg-as']);
      expect(row?.body_storage).toBe('segmented');
    }), 180_000);
    afterAll(async () => { resetGateway(); await disposePersistenceConsumer(engine); await close?.(); });
    afterAll(() => rmSync(home, { recursive: true, force: true }));

    test('edit_page: text of a bullet that cites a page the member cannot read is not found for --as, as for the member\'s key', async () => {
      const edit = async (who: string, old: string) => ({ slug: `notes/zqedit-${who}`, request_id: randomUUID(), expected_revision: await revision(`notes/zqedit-${who}`), edits: [{ old_text: old, new_text: 'zqreplaced' }] });
      const hidden = 'zqhidden was discussed';
      const seen = {
        remote: await remote('edit_page', await edit('remote', hidden)),
        as: await as('edit_page', await edit('as', hidden)),
        local: await local('edit_page', await edit('local', hidden)),
      };
      const matched = (t: string) => t.includes('zqreplaced') || /"status":\s*"committed"/.test(t);
      expect({ remote: matched(seen.remote), as: matched(seen.as), local: matched(seen.local) }).toEqual({ remote: false, as: false, local: true });
      expect(seen.as).toContain('edit_no_match');
      expect(seen.remote).toContain('edit_no_match');
      const stored = async (who: string) => (await engine.getPage(`notes/zqedit-${who}`))?.compiled_truth ?? '';
      expect({ remote: (await stored('remote')).includes('zqhidden'), as: (await stored('as')).includes('zqhidden'), local: (await stored('local')).includes('zqhidden') })
        .toEqual({ remote: true, as: true, local: false });
    }, 120_000);

    test('edit_page of a segmented page that holds such a bullet is refused for --as, as for the member\'s key', async () => {
      const edit = async (who: string) => ({ slug: `notes/zqseg-${who}`, request_id: randomUUID(), expected_revision: await revision(`notes/zqseg-${who}`),
        edits: [{ old_text: 'zqsegsecret', new_text: 'zqsegreplaced' }] });
      const seen = { remote: await remote('edit_page', await edit('remote')), as: await as('edit_page', await edit('as')), local: await local('edit_page', await edit('local')) };
      const wrote = (t: string) => t.includes('zqsegreplaced');
      expect({ remote: wrote(seen.remote), as: wrote(seen.as), local: wrote(seen.local) }).toEqual({ remote: false, as: false, local: true });
      expect(seen.remote).toContain('cites a page this reader cannot read');
      expect(seen.as).toContain('cites a page this reader cannot read');
    }, 300_000);

    test('append_page tail_changed: a region that holds such a bullet gets no current tail digest for --as, as for the member\'s key', async () => {
      const append = async (who: string) => ({ slug: `notes/zqappend-${who}`, request_id: randomUUID(), text: '\nmore', expected_tail_sha256: sha('not the tail') });
      const seen = { remote: await remote('append_page', await append('remote')), as: await as('append_page', await append('as')), local: await local('append_page', await append('local')) };
      const digest = (t: string) => /current_tail_sha256\\?"?:\s*\\?"[0-9a-f]{64}/.test(t) || /now [0-9a-f]{64}/.test(t);
      // Every caller is refused for the stale tail (an internal error or a digest-free success never reads as the refusal) and
      // the page is left as it was: the appended text is not stored.
      for (const who of ['remote', 'as', 'local'] as const) {
        expect(seen[who]).toContain('tail_changed');
        const body = (await engine.getPage(`notes/zqappend-${who}`))?.compiled_truth ?? '';
        expect(body).toContain('zqshown was presented');
        expect(body).not.toContain('more');
      }
      expect({ remote: digest(seen.remote), as: digest(seen.as), local: digest(seen.local) }).toEqual({ remote: false, as: false, local: true });
    }, 120_000);

    test('edit_page of a segmented page: the reply carries no stored byte offsets for --as, as for the member\'s key', async () => {
      for (const who of ['remote', 'as', 'local']) await seed(`notes/zqsegopen-${who}`, note('Open segmented ledger', `zqsegplain marker line.\n\n${conversationBody(1_200_000, { seed: 22 })}\n`));
      const edit = async (who: string) => ({ slug: `notes/zqsegopen-${who}`, request_id: randomUUID(), expected_revision: await revision(`notes/zqsegopen-${who}`),
        edits: [{ old_text: 'zqsegplain marker', new_text: `zqsegdone ${who}` }] });
      const seen = { remote: await remote('edit_page', await edit('remote')), as: await as('edit_page', await edit('as')), local: await local('edit_page', await edit('local')) };
      for (const who of ['remote', 'as', 'local'] as const) expect(seen[who]).toContain(`zqsegdone ${who}`);
      const offsets = (t: string) => t.includes('diff_scope');
      expect({ remote: offsets(seen.remote), as: offsets(seen.as), local: offsets(seen.local) }).toEqual({ remote: false, as: false, local: true });
    }, 300_000);
  });
}
