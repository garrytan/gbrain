/**
 * The recorded-time reads (get_page and get_versions with known_as_of) quote a third-party page's recorded text, keep out
 * the editions a member may not read, all decided on the caller's `remote` flag (a quarantined page gives no body to anyone here).
 * A local `--as <member>` preview runs with that flag false, so it read the raw transcript, an edition the member's own
 * key never gets. Under --as these reads now answer as they do for the remote member.
 * Controls: the remote member already gets the quoted, filtered or omitted form; the trusted local caller still reads
 * everything. The recorded-time ledger needs a git-backed source (helpers/belief-ledger.ts), so this covers the PGLite
 * and Postgres arms the shared TS runs on.
 */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { bindCredential } from '../src/core/access/members.ts';
import { openAsPreview } from '../src/cli/as-preview.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { testBackends } from './helpers/test-backends.ts';
import { beliefBrain, beliefEngineCase, beliefPage, type BeliefBrain } from './helpers/belief-ledger.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const CHAT = 'companies/ko-quote-chat';
const QUAR = 'companies/ko-quote-quarantined';
const MARKER = 'quoted conversation excerpt';
const FIRST = 'zqkoquotefirst';
const PRIVATE = 'zqkoquoteprivate';
const THIRD = 'zqkoquotethird';
const QUAR_BODY = 'zqkoquotequarbody';
const pause = () => new Promise(resolve => setTimeout(resolve, 20));
const at = async (b: BeliefBrain) => {
  await pause();
  const [row] = await b.engine.executeRaw<{ t: string }>(`SELECT date_trunc('milliseconds', clock_timestamp()) + interval '1 millisecond' AS t`);
  await pause();
  return new Date(row!.t).toISOString();
};

for (const engineCase of testBackends().map(beliefEngineCase)) {
  test(`a --as preview of a recorded-time read gets quoted text, no private edition, as a member does (${engineCase.name})`, () => beliefBrain(async b => {
    await b.engine.executeRaw('INSERT INTO access_members (id) VALUES ($1), ($2)', [OWNER, MEMBER]);
    const minted = await mintLegacyToken(b.engine, { name: 'ko-quote-member', scopes: ['read'], takesHolders: ['world'], sourceGrant: [b.sourceId] });
    await bindCredential(b.engine, { kind: 'token', id: minted.id }, { member: MEMBER });
    await setOwner(b.engine, OWNER);
    __resetPrivateVisibilityCacheForTests();
    await b.put(CHAT, beliefPage({ title: 'Quote chat', type: 'transcript', prose: `${FIRST} said hello.` }));
    await b.put(QUAR, beliefPage({ title: 'Quote quarantined', type: 'company', prose: 'Clean edition.' }));
    await b.enable();
    await b.put(CHAT, beliefPage({ title: 'Quote chat', type: 'transcript', prose: `${PRIVATE} said a private thing.`, frontmatter: { visibility: 'private' } }));
    await b.put(CHAT, beliefPage({ title: 'Quote chat', type: 'transcript', prose: `${THIRD} said goodbye.` }));
    await b.put(QUAR, beliefPage({ title: 'Quote quarantined', type: 'company', prose: `${QUAR_BODY} text.` }));
    await b.engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || $2::jsonb WHERE source_id = $1 AND slug = $3`,
      [b.sourceId, JSON.stringify({ quarantine: { reason: 'junk_pattern', detail: 'cloudflare_ray_id', assessed_at: '2026-01-01T00:00:00Z' } }), QUAR]);
    const t1 = await at(b);
    const auth = { token: minted.token, principal: { kind: 'legacy_token' as const, id: minted.id }, member: { id: MEMBER, groups: [] }, scopes: ['read'], sourceId: b.sourceId } as never;
    const text = (out: { content: Array<{ text: string }> }) => out.content.map(c => c.text).join('\n');
    const remote = async (op: string, params: Record<string, unknown>) =>
      text(await dispatchToolCall(b.engine as BrainEngine, op, params, { remote: true, transport: 'http', auth, sourceId: b.sourceId, takesHoldersAllowList: ['world'] } as never));
    const local = async (op: string, params: Record<string, unknown>) =>
      text(await dispatchToolCall(b.engine as BrainEngine, op, params, { remote: false, sourceId: b.sourceId } as never));
    const as = async (op: string, params: Record<string, unknown>) => {
      const preview = await openAsPreview(b.engine as BrainEngine, MEMBER, op, true);
      return text(await preview.run(() => dispatchToolCall(b.engine as BrainEngine, op, { ...params }, preview.context({ remote: false, sourceId: b.sourceId }) as never)));
    };
    const chat = { slug: CHAT, known_as_of: t1, include_body: true, source_id: b.sourceId };
    const view = (t: string) => ({ quoted: t.includes(MARKER), first: t.includes(FIRST), private: t.includes(PRIVATE), third: t.includes(THIRD) });
    const listed = async (who: typeof remote) => view(await who('get_versions', chat));
    const readPage = async (who: typeof remote) => view(await who('get_page', chat));
    const quarantined = async (who: typeof remote) => (await who('get_page', { slug: QUAR, known_as_of: t1, include_body: true, source_id: b.sourceId })).includes(QUAR_BODY);
    const read = async (who: typeof remote) => ({ listing: await listed(who), page: await readPage(who), quarantinedBody: await quarantined(who) });
    const member = { listing: { quoted: true, first: true, private: false, third: true }, page: { quoted: true, first: false, private: false, third: true }, quarantinedBody: false };
    expect({ remote: await read(remote), as: await read(as), local: await read(local) }).toEqual({ remote: member, as: member, local: {
      listing: { quoted: false, first: true, private: true, third: true }, page: { quoted: false, first: false, private: false, third: true }, quarantinedBody: false } });
  }, { databaseUrl: engineCase.databaseUrl }));
}
