/**
 * Carbon MUST 5 / neon NOTE 6: a member's recorded-time reads (get_page and get_versions with known_as_of, bodies and
 * diffs) filter the citation bullets of a source that member cannot read, exactly as its current-time get_page does.
 * The recorded-time ledger needs a git-backed source (helpers/belief-ledger.ts); the Rust engine has no executeRaw yet,
 * so this covers the PGLite and Postgres arms the shared TS runs on.
 */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { bindCredential } from '../src/core/access/members.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { testBackends } from './helpers/test-backends.ts';
import { beliefBrain, beliefEngineCase, beliefPage, type BeliefBrain } from './helpers/belief-ledger.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const HIDDEN = 'companies/mc-recorded-private';
const PARENT = 'companies/mc-recorded-parent';
const SECRET = 'zqrecordedhiddenbullet';
const DETAIL = 'zqrecordedhiddendetail';
const CONTROL = 'zqrecordedpubliccontrol';
const pause = () => new Promise(resolve => setTimeout(resolve, 20));
const at = async (b: BeliefBrain) => {
  await pause();
  const [row] = await b.engine.executeRaw<{ t: string }>(`SELECT date_trunc('milliseconds', clock_timestamp()) + interval '1 millisecond' AS t`);
  await pause();
  return new Date(row!.t).toISOString();
};

for (const engineCase of testBackends().map(beliefEngineCase)) {
  test(`recorded-time reads keep hidden citations out of member bodies and diffs (${engineCase.name})`, () => beliefBrain(async b => {
    await b.engine.executeRaw('INSERT INTO access_members (id) VALUES ($1), ($2)', [OWNER, MEMBER]);
    const minted = await mintLegacyToken(b.engine, { name: 'mc-recorded-member', scopes: ['read'], takesHolders: ['world'], sourceGrant: [b.sourceId] });
    await bindCredential(b.engine, { kind: 'token', id: minted.id }, { member: MEMBER });
    await setOwner(b.engine, OWNER);
    __resetPrivateVisibilityCacheForTests();
    await b.put(HIDDEN, beliefPage({ title: 'Recorded private', type: 'company', prose: 'Private source only.', frontmatter: { visibility: 'private', readable_by: `[${OWNER}]` } }));
    const bullet = `- **2025-06-18** | ${HIDDEN} — ${SECRET}\n  ${DETAIL}`;
    await b.put(PARENT, `---\ntitle: Recorded parent\ntype: company\n---\n${CONTROL}\n${bullet}\n`);
    await b.enable();
    const t1 = await at(b);
    const auth = { token: minted.token, principal: { kind: 'legacy_token' as const, id: minted.id }, member: { id: MEMBER, groups: [] }, scopes: ['read'], sourceId: b.sourceId } as never;
    const call = async (op: string, params: Record<string, unknown>) => {
      const out = await dispatchToolCall(b.engine as BrainEngine, op, params, { remote: true, transport: 'http', auth, sourceId: b.sourceId, takesHoldersAllowList: ['world'] } as never);
      return { isError: out.isError === true, text: out.content.map(c => c.text).join('\n') };
    };
    const page = await call('get_page', { slug: PARENT, known_as_of: t1, include_body: true, source_id: b.sourceId });
    expect(page.isError).toBe(false);
    expect(page.text).toContain(CONTROL);
    expect(page.text).not.toContain(SECRET);
    expect(page.text).not.toContain(DETAIL);
    const listing = await call('get_versions', { slug: PARENT, known_as_of: t1, include_body: true, diff: true, source_id: b.sourceId });
    expect(listing.isError).toBe(false);
    expect(listing.text).toContain(CONTROL);
    expect(listing.text).not.toContain(SECRET);
    expect(listing.text).not.toContain(DETAIL);
  }, { databaseUrl: engineCase.databaseUrl }));
}
