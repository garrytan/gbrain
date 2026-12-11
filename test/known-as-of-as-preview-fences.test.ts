/**
 * Root A (EMBER-mu-r17): the recorded-time reads (get_page and get_versions with known_as_of, bodies and diffs) strip a
 * page's privacy fences (the takes fence, and every facts row that is not `world`) only for a remote caller. A local
 * `--as <member>` preview runs with `remote` false, so its bodies and diffs carried the takes fence and the private facts
 * rows the member's own key never gets. Under --as they are now stripped as for the remote member; the public line and the
 * world row stay, and the trusted local caller still reads all of it. The recorded-time ledger needs a git-backed source
 * (helpers/belief-ledger.ts), so this covers the PGLite and Postgres arms the shared TS runs on.
 */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { openAsPreview } from '../src/cli/as-preview.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { testBackends } from './helpers/test-backends.ts';
import { beliefBrain, beliefEngineCase, type BeliefBrain } from './helpers/belief-ledger.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const PARENT = 'companies/as-fence-parent';
const PUBLIC = 'zqasfencepubliccontrol';
const WORLD = 'zqasfenceworldrow';
const PRIV = 'zqasfenceprivrow';
const TAKE = 'zqasfencetake';
const row = (n: number, claim: string, visibility: string) => ({ rowNum: n, claim, kind: 'fact', confidence: 1, visibility, notability: 'medium', active: true });
const takes = `<!--- gbrain:takes:begin -->\n| # | claim | kind | who | weight |\n|---|---|---|---|---|\n| 1 | ${TAKE} view | take | self | 0.5 |\n<!--- gbrain:takes:end -->\n`;
const page = (extra: string) => `---\ntitle: Fence parent\ntype: company\n---\n${PUBLIC}\n\n## Facts\n\n${renderFactsTable([row(1, WORLD, 'world'), row(2, PRIV, 'private')] as never)}\n\n## Takes\n\n${takes}${extra}`;
const pause = () => new Promise(resolve => setTimeout(resolve, 20));
const at = async (b: BeliefBrain) => {
  await pause();
  const [r] = await b.engine.executeRaw<{ t: string }>(`SELECT date_trunc('milliseconds', clock_timestamp()) + interval '1 millisecond' AS t`);
  await pause();
  return new Date(r!.t).toISOString();
};

for (const engineCase of testBackends().map(beliefEngineCase)) {
  test(`a --as preview of a recorded-time read keeps privacy fences out of bodies and diffs (${engineCase.name})`, () => beliefBrain(async b => {
    await b.engine.executeRaw('INSERT INTO access_members (id) VALUES ($1), ($2)', [OWNER, MEMBER]);
    await setOwner(b.engine, OWNER);
    __resetPrivateVisibilityCacheForTests();
    await b.put(PARENT, page(''));
    await b.enable();
    await b.put(PARENT, page('\nA second edition line.\n'));
    const t1 = await at(b);
    const local = async (op: string, params: Record<string, unknown>) => {
      const out = await dispatchToolCall(b.engine as BrainEngine, op, params, { remote: false, sourceId: b.sourceId } as never);
      return { isError: out.isError === true, text: out.content.map(c => c.text).join('\n') };
    };
    const as = async (op: string, params: Record<string, unknown>) => {
      const preview = await openAsPreview(b.engine as BrainEngine, MEMBER, op, true);
      const out = await preview.run(() => dispatchToolCall(b.engine as BrainEngine, op, { ...params }, preview.context({ remote: false, sourceId: b.sourceId }) as never));
      return { isError: out.isError === true, text: out.content.map(c => c.text).join('\n') };
    };
    const view = (r: { isError: boolean; text: string }) => ({ isError: r.isError, open: r.text.includes(PUBLIC), world: r.text.includes(WORLD), hidden: [PRIV, TAKE].filter(s => r.text.includes(s)) });
    const read = { slug: PARENT, known_as_of: t1, include_body: true, source_id: b.sourceId };
    const listing = { slug: PARENT, known_as_of: t1, include_body: true, diff: true, source_id: b.sourceId };
    expect({ page: view(await as('get_page', read)), listing: view(await as('get_versions', listing)) }).toEqual({
      page: { isError: false, open: true, world: true, hidden: [] }, listing: { isError: false, open: true, world: true, hidden: [] } });
    expect({ page: view(await local('get_page', read)), listing: view(await local('get_versions', listing)) }).toEqual({
      page: { isError: false, open: true, world: true, hidden: [PRIV, TAKE] }, listing: { isError: false, open: true, world: true, hidden: [PRIV, TAKE] } });
  }, { databaseUrl: engineCase.databaseUrl }));
}
