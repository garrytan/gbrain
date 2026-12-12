/**
 * Shared helpers that decided on the bare `remote` flag, which a local `gbrain <op> --as <member>` preview runs with
 * false, so every op built on them answered the preview as the trusted local CLI. One representative op per helper:
 *  - remoteTargetHidden (persistence/page-visibility.ts): remove_link of a link into a page the member cannot read
 *    removed it and said so, where the member's key is told nothing was removed;
 *  - withPrivacyHoldReplies (operation-load.ts): the reply to a held remember named the proposal that holds a private
 *    fact the member cannot read;
 *  - the context_pack renderers' untrusted flag (ops/facts.ts): a budgeted pack rendered an agent-written card as
 *    trusted text, without the trust label the member's key gets;
 *  - the advisor's host-detail gate (ops/skills-catalog.ts): the advisor ran for the preview where the member's key is
 *    refused while the owner has not published it.
 * Controls on every row: the member's remote key already gets that answer, and the trusted local caller keeps its own.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { OperationError, type AuthInfo } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { withCoordinatedWrite, withTrustPromotion } from '../src/core/persistence/context.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { asCliCall, asText } from './helpers/as-cli.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const HUB = 'people/zqhub-example';
const AGENT_PAGE = 'people/zqagent-example';
const HELD_PAGE = 'people/zqlia-example';
const HELD_CLAIM = 'Zqlia keeps bees zqheldclaim';
const home = mkdtempSync(join(tmpdir(), 'gbrain-as-helper-clusters-'));

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
const factRow = (n: number, claim: string, visibility = 'world') => ({ rowNum: n, claim, kind: 'fact', confidence: 1, visibility, notability: 'medium', active: true });
const personNote = (title: string, rows: ReturnType<typeof factRow>[]) =>
  `---\ntype: person\ntitle: ${title}\n---\n# ${title}\n\nProfile of ${title}.\n\n## Facts\n\n${renderFactsTable(rows as never)}\n`;

for (const kind of testBackends()) {
  describe(`--as helper clusters (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let bob: Caller;

    const remote = async (op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await dispatchToolCall(engine, op, { ...params }, { remote: true, transport: 'http', auth: bob, sourceId: 'default', takesHoldersAllowList: ['world'] }));
    });
    // Every --as call names the refusal codes its check accepts (none when it expects a successful reply), so a call
    // that ends on some other refusal fails here instead of reading as "the field is absent".
    const as = async (op: string, params: Record<string, unknown>, refusals: readonly string[]) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await asCliCall(engine, MEMBER, op, params, refusals));
    });
    // The --as side of each check below, shared with the self-check at the end so it exercises the very same call.
    const asRemoveLink = (to: string) => as('remove_link', { request_id: randomUUID(), from: HUB, to }, []);
    const rememberParams = () => ({ request_id: randomUUID(), fact: HELD_CLAIM, provenance: 'chat', entity: HELD_PAGE });
    const asRemember = () => as('remember', rememberParams(), []);
    const asAdvisor = () => as('advisor', {}, ['permission_denied']);
    const local = async (op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await dispatchToolCall(engine, op, { ...params }, { remote: false, sourceId: 'default' }));
    });

    beforeAll(async () => withEnv({ GBRAIN_HOME: home }, async () => {
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      await engine.setConfig('embedding_disabled', 'true');
      await registerLocalWriter(engine, 'cli');
      for (const m of [OWNER, MEMBER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      const minted = await mintLegacyToken(engine, { name: 'helper-clusters-token', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
      bob = { token: '', clientId: 'helper-clusters-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
        sourceId: 'default', allowedSources: ['default'], hasSourceGrant: true, scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
      // remoteTargetHidden: a hub page links to three pages only the owner reads, one per caller.
      await engine.putPage(HUB, { type: 'person', title: 'Zqhub Example', compiled_truth: 'A hub.', timeline: '' });
      for (const i of [1, 2, 3]) {
        await engine.putPage(`notes/zqowner-only-${i}`, { type: 'note', title: `Owner only ${i}`, compiled_truth: 'Owner only.', timeline: '', frontmatter: { readable_by: [`member:${OWNER}`] } } as never);
        await engine.addLink(HUB, `notes/zqowner-only-${i}`, '', 'mentions', 'manual');
      }
      // withPrivacyHoldReplies: a person page with a confirmed private fact the member's world write will restate.
      await local('put_page', { slug: HELD_PAGE, content: personNote('Zqlia Example', [factRow(1, 'Zqlia lives in Turin'), factRow(2, HELD_CLAIM, 'private')]) });
      for (const r of await engine.executeRaw<{ id: number }>(`SELECT id FROM facts WHERE source_markdown_slug = $1`, [HELD_PAGE])) {
        await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => withTrustPromotion(tx, 'user_confirmed', () =>
          tx.executeRaw(`UPDATE facts SET trust_tier = 'user_confirmed' WHERE id = $1`, [r.id])), TEST_WRITE_ATTRIBUTION));
      }
      // the renderers: a person page an agent wrote (the member's key).
      await remote('put_page', { slug: AGENT_PAGE, content: '---\ntype: person\ntitle: Zqagent Example\n---\n\nZqagent Example, a person an agent described.' });
    }), 180_000);
    afterAll(async () => { resetGateway(); await disposePersistenceConsumer(engine); await close?.(); });
    afterAll(() => rmSync(home, { recursive: true, force: true }));

    test('remoteTargetHidden: remove_link into a page the member cannot read removes nothing for a --as preview, as for the member\'s key', async () => {
      const removed = (t: string) => /"removed":\s*1/.test(t);
      const seen = {
        remote: removed(await remote('remove_link', { request_id: randomUUID(), from: HUB, to: 'notes/zqowner-only-1' })),
        as: removed(await asRemoveLink('notes/zqowner-only-2')),
        local: removed(await local('remove_link', { request_id: randomUUID(), from: HUB, to: 'notes/zqowner-only-3' })),
      };
      expect(seen).toEqual({ remote: false, as: false, local: true });
      const left = (await engine.getLinks(HUB)).map(l => l.to_slug).sort();
      expect(left).toEqual(['notes/zqowner-only-1', 'notes/zqowner-only-2']);
    }, 120_000);

    test('withPrivacyHoldReplies: the reply to a held remember names no proposal on a private fact the member cannot read, for --as as for the member\'s key', async () => {
      const named = (t: string) => t.includes('proposal_ref');
      const seen = { remote: named(await remote('remember', rememberParams())), as: named(await asRemember()) };
      expect(seen).toEqual({ remote: false, as: false });
      const held = await engine.executeRaw<{ n: number | string }>(
        `SELECT count(*) AS n FROM trust_proposals WHERE action = 'supersede_fact' AND before_state->'visibility' IS NOT NULL`);
      expect(Number(held[0]!.n)).toBeGreaterThan(0); // the writes were held, so the replies had a ref to drop
    }, 120_000);

    test('context_pack renderers: a budgeted pack gives a --as preview the agent-written card\'s trust label, as the member\'s key gets it', async () => {
      const params = { entities: [AGENT_PAGE], budget_tokens: 2000 };
      // The card line's title rides the card's trust label (#8384) only for an untrusted reader.
      const labelled = (t: string) => /- \*\*\[written by an agent[^\n]*Zqagent Example/.test(t);
      expect({ remote: labelled(await remote('context_pack', params)), as: labelled(await as('context_pack', params, [])), local: labelled(await local('context_pack', params)) })
        .toEqual({ remote: true, as: true, local: false });
    }, 120_000);

    test('advisor host-detail gate: an unpublished advisor is refused to a --as preview, as to the member\'s key', async () => {
      const refused = (t: string) => t.includes('advisor is not published') && !t.includes('"findings"');
      expect({ remote: refused(await remote('advisor', {})), as: refused(await asAdvisor()), local: refused(await local('advisor', {})) })
        .toEqual({ remote: true, as: true, local: false });
    }, 120_000);

    test('self-check: a --as call that ends on an unrelated refusal satisfies none of the checks above', async () => {
      // remove_link and remember expect a successful reply (nothing removed, no proposal named); the advisor expects its
      // own permission_denied. A handler that refuses with some other code before doing its work must fail the call,
      // even when its message reads like the expected one.
      const checks: Array<[string, () => Promise<string>]> = [
        ['remove_link', () => asRemoveLink('notes/zqowner-only-2')], ['remember', asRemember], ['advisor', asAdvisor]];
      for (const [name, call] of checks) {
        const op = operationsByName[name]!;
        const real = op.handler;
        op.handler = (async () => { throw new OperationError('invalid_params', 'unrelated refusal: The advisor is not published over MCP'); }) as never;
        try {
          await expect(call()).rejects.toThrow('unrelated refusal');
        } finally {
          op.handler = real;
        }
      }
      expect((await engine.getLinks(HUB)).map(l => l.to_slug).sort()).toEqual(['notes/zqowner-only-1', 'notes/zqowner-only-2']);
    }, 120_000);
  });
}
