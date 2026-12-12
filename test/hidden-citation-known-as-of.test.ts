/** Recorded-time citation reads use the same source-page visibility as current reads. */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { bindCredential } from '../src/core/access/members.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { beliefBrain, beliefEngineCase, beliefPage, type BeliefBrain } from './helpers/belief-ledger.ts';
import { testBackends } from './helpers/test-backends.ts';

const OWNER = 'owner-example';
const READER = 'reader-example';
const UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/recorded-citation-private';
const PARENT = 'people/recorded-citation-parent';
const SECRET = 'canary-recorded-hidden-citation';
const DETAIL = 'canary-recorded-hidden-citation-detail';
const CONTROL = 'canary-recorded-citation-control';
const pause = () => new Promise(resolve => setTimeout(resolve, 20));

async function timestamp(b: BeliefBrain): Promise<string> {
  await pause();
  const [row] = await b.engine.executeRaw<{ t: string }>(`SELECT date_trunc('milliseconds', clock_timestamp()) + interval '1 millisecond' AS t`);
  await pause();
  return new Date(row!.t).toISOString();
}

for (const engineCase of testBackends().map(beliefEngineCase)) {
  for (const [caseOp, caseParams] of [
    ['get_page', { include_body: true }],
    ['get_versions', { include_body: true, diff: true }],
  ] as const) test(`known_as_of ${caseOp} filters a citation whose source the caller cannot read (${engineCase.name})`, () => beliefBrain(async b => {
    for (const id of [OWNER, READER, UNLISTED]) await b.engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [id]);
    await setOwner(b.engine, OWNER);
    __resetPrivateVisibilityCacheForTests();

    const authFor = async (name: string, member: string) => {
      const minted = await mintLegacyToken(b.engine, { name, scopes: ['read'], sourceGrant: [b.sourceId], takesHolders: ['world'] });
      await bindCredential(b.engine, { kind: 'token', id: minted.id }, { member });
      return {
        token: minted.token,
        principal: { kind: 'legacy_token' as const, id: minted.id },
        member: { id: member, groups: [] },
        scopes: ['read'], sourceId: b.sourceId, allowedSources: [b.sourceId],
      };
    };
    const owner = await authFor('recorded-citation-owner', OWNER);
    const allowed = await authFor('recorded-citation-reader', READER);
    const unlisted = await authFor('recorded-citation-unlisted', UNLISTED);

    await b.put(HIDDEN, beliefPage({ title: 'Recorded private source', prose: 'Private.', frontmatter: { readable_by: `[${OWNER}, ${READER}]` } }));
    const bullet = `- **2025-06-18** | ${HIDDEN} — ${SECRET}\n  ${DETAIL}`;
    await b.put(PARENT, `---\ntitle: Recorded parent\ntype: person\n---\n${CONTROL}\n\n${bullet}\n`);
    await b.enable();
    const at = await timestamp(b);

    const call = async (auth: unknown, op: string, params: Record<string, unknown>) => {
      const out = await dispatchToolCall(b.engine as BrainEngine, op, params, {
        remote: true, transport: 'http', auth, sourceId: b.sourceId, takesHoldersAllowList: ['world'],
      } as never);
      return { isError: out.isError === true, text: out.content.map(part => part.text).join('\n') };
    };
    const op = caseOp;
    const params = { slug: PARENT, known_as_of: at, source_id: b.sourceId, ...caseParams };
    const ownerOutput = await call(owner, op, params);
    const allowedOutput = await call(allowed, op, params);
    const denied = await call(unlisted, op, params);
    expect({ op, ownerLeaked: ownerOutput.text.includes(SECRET), allowedLeaked: allowedOutput.text.includes(SECRET) })
      .toEqual({ op, ownerLeaked: true, allowedLeaked: true });
    expect({ op, deniedError: denied.isError, secret: denied.text.includes(SECRET), detail: denied.text.includes(DETAIL), control: denied.text.includes(CONTROL) })
      .toEqual({ op, deniedError: false, secret: false, detail: false, control: true });
  }, { databaseUrl: engineCase.databaseUrl }));
}
