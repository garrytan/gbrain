/**
 * Two takes reads decided on the bare `remote` flag, which a local `gbrain <op> --as <member>` preview runs with false:
 *  - quoteTakes (ops/takes.ts): a remote reader gets a claim stored below the owner's trust tier fenced as a quoted
 *    transcript with a `quoted` label (takes_list, takes_search); a --as preview got the raw stored claim;
 *  - takes_scorecard group_by / min_n (the private forecast journal's grouped statistics): the member's key is refused
 *    with scorecard_group_by_local_only; a --as preview was given the journal groups.
 * Controls on every row: the member's remote key already gets the fenced rows / the refusal, and the trusted local
 * caller keeps the stored claim and the grouped journal.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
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
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { asCliCall, asText } from './helpers/as-cli.ts';
import { fenceTranscriptText } from '../src/core/search/transcript-quote.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const PAGE = 'people/zqtakes-example';
const CLAIM = 'Zqtakes will ship the zqagentclaim by spring';
const home = mkdtempSync(join(tmpdir(), 'gbrain-as-takes-'));

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

type TakeRow = { claim: string; page_slug: string; quoted?: string; source: string | null };
/** The takes a reply lists: its JSON array (the text a call returns, whole or followed by its structured and meta lines). */
function takeRows(text: string): TakeRow[] {
  const lines = text.split('\n');
  for (let n = lines.length; n > 0; n--) {
    try { const rows = JSON.parse(lines.slice(0, n).join('\n')); if (Array.isArray(rows)) return rows as TakeRow[]; } catch { /* a shorter prefix */ }
  }
  throw new Error(`no takes array in the reply: ${text.slice(0, 200)}`);
}
/** One row, with its claim exactly the fenced claim (the marker line, a ```text fence around the whole claim) or exactly the plain claim: a stray `quoted` marker on an unfenced claim, or a partly fenced claim, is neither. */
const fencedView = (text: string) => {
  const rows = takeRows(text);
  expect(rows).toHaveLength(1);
  const row = rows[0]!;
  expect(row.page_slug).toBe(PAGE);
  return { quoted: row.quoted ?? null, claim: row.claim === fenceTranscriptText(CLAIM, PAGE) ? 'fenced' : row.claim === CLAIM ? 'plain' : row.claim };
};

for (const kind of testBackends()) {
  describe(`--as takes reads (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let bob: Caller;

    const remote = async (op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await dispatchToolCall(engine, op, { ...params }, { remote: true, transport: 'http', auth: bob, sourceId: 'default', takesHoldersAllowList: ['world'] }));
    });
    const as = async (op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await asCliCall(engine, MEMBER, op, params));
    });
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
      const minted = await mintLegacyToken(engine, { name: 'takes-as-token', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
      bob = { token: '', clientId: 'takes-as-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
        sourceId: 'default', allowedSources: ['default'], hasSourceGrant: true, scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
      const page = await engine.putPage(PAGE, { type: 'person', title: 'Zqtakes Example', compiled_truth: 'A person.', timeline: '' });
      await engine.addTakesBatch([{ page_id: page.id, row_num: 1, claim: CLAIM, kind: 'take', holder: 'world', weight: 0.6 }]);
    }), 180_000);
    afterAll(async () => { resetGateway(); await disposePersistenceConsumer(engine); await close?.(); });
    afterAll(() => rmSync(home, { recursive: true, force: true }));

    test('quoteTakes: takes_list fences a claim below the owner tier for a --as preview, as for the member\'s key', async () => {
      const params = { page_slug: PAGE };
      const seen = { remote: fencedView(await remote('takes_list', params)), as: fencedView(await as('takes_list', params)), local: fencedView(await local('takes_list', params)) };
      expect(seen).toEqual({
        remote: { quoted: 'transcript', claim: 'fenced' },
        as: { quoted: 'transcript', claim: 'fenced' },
        local: { quoted: null, claim: 'plain' },
      });
      expect(takeRows(await as('takes_list', params))[0]!.claim).toContain('```text\n' + CLAIM + '\n```');
    }, 120_000);

    test('quoteTakes: takes_search fences the claim for a --as preview, as for the member\'s key', async () => {
      const params = { query: 'zqagentclaim' };
      const seen = { remote: fencedView(await remote('takes_search', params)), as: fencedView(await as('takes_search', params)), local: fencedView(await local('takes_search', params)) };
      expect(seen).toEqual({
        remote: { quoted: 'transcript', claim: 'fenced' },
        as: { quoted: 'transcript', claim: 'fenced' },
        local: { quoted: null, claim: 'plain' },
      });
    }, 120_000);

    test('takes_scorecard group_by: the private journal groups are refused to a --as preview, as to the member\'s key', async () => {
      const refused = (t: string) => t.includes('scorecard_group_by_local_only') && !t.includes('"journal"');
      const params = { group_by: 'holder' };
      const seen = { remote: refused(await remote('takes_scorecard', params)), as: refused(await as('takes_scorecard', params)), local: refused(await local('takes_scorecard', params)) };
      expect(seen).toEqual({ remote: true, as: true, local: false });
      expect(await local('takes_scorecard', params)).toContain('"journal"');
    }, 120_000);

    test('takes_scorecard min_n: the same refusal for a --as preview and the member\'s key; the plain scorecard is unchanged', async () => {
      const refused = (t: string) => t.includes('scorecard_group_by_local_only');
      expect({ remote: refused(await remote('takes_scorecard', { min_n: 2 })), as: refused(await as('takes_scorecard', { min_n: 2 })), local: refused(await local('takes_scorecard', { min_n: 2 })) })
        .toEqual({ remote: true, as: true, local: false });
      const plain = (t: string) => t.includes('"mcp_resolved"') && !t.includes('scorecard_group_by_local_only');
      expect({ remote: plain(await remote('takes_scorecard', {})), as: plain(await as('takes_scorecard', {})), local: plain(await local('takes_scorecard', {})) })
        .toEqual({ remote: true, as: true, local: true });
    }, 120_000);
  });
}
