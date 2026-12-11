/**
 * A local `--as <member>` preview of the recorded-time reads (get_page and get_versions with known_as_of, bodies and
 * diffs) runs with `remote` false, so those reads returned the recorded body as the trusted operator reads it. A citation
 * bullet of a page the member cannot read now stays out of the preview's bodies and diffs, as it does for the remote
 * member (test/known-as-of-hidden-citation.test.ts); the public line stays, and the trusted local caller still reads both.
 * The recorded-time ledger needs a git-backed source (helpers/belief-ledger.ts), so this covers the PGLite and Postgres
 * arms the shared TS runs on.
 */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { openAsPreview } from '../src/cli/as-preview.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { testBackends } from './helpers/test-backends.ts';
import { beliefBrain, beliefEngineCase, beliefPage, type BeliefBrain } from './helpers/belief-ledger.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const HIDDEN = 'companies/as-recorded-private';
const PARENT = 'companies/as-recorded-parent';
const SECRET = 'zqasrecordedhiddenbullet';
const DETAIL = 'zqasrecordedhiddendetail';
const CONTROL = 'zqasrecordedpubliccontrol';
const pause = () => new Promise(resolve => setTimeout(resolve, 20));
const at = async (b: BeliefBrain) => {
  await pause();
  const [row] = await b.engine.executeRaw<{ t: string }>(`SELECT date_trunc('milliseconds', clock_timestamp()) + interval '1 millisecond' AS t`);
  await pause();
  return new Date(row!.t).toISOString();
};

for (const engineCase of testBackends().map(beliefEngineCase)) {
  test(`a --as preview of a recorded-time read keeps hidden citations out of bodies and diffs (${engineCase.name})`, () => beliefBrain(async b => {
    await b.engine.executeRaw('INSERT INTO access_members (id) VALUES ($1), ($2)', [OWNER, MEMBER]);
    await setOwner(b.engine, OWNER);
    __resetPrivateVisibilityCacheForTests();
    await b.put(HIDDEN, beliefPage({ title: 'Recorded private', type: 'company', prose: 'Private source only.', frontmatter: { visibility: 'private', readable_by: `[${OWNER}]` } }));
    await b.put(PARENT, `---\ntitle: Recorded parent\ntype: company\n---\n${CONTROL}\n- **2025-06-18** | ${HIDDEN} — ${SECRET}\n  ${DETAIL}\n`);
    await b.enable();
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
    const view = (r: { isError: boolean; text: string }) => ({ isError: r.isError, control: r.text.includes(CONTROL), hidden: [SECRET, DETAIL].filter(s => r.text.includes(s)) });
    const page = { slug: PARENT, known_as_of: t1, include_body: true, source_id: b.sourceId };
    const listing = { slug: PARENT, known_as_of: t1, include_body: true, diff: true, source_id: b.sourceId };
    expect({ page: view(await as('get_page', page)), listing: view(await as('get_versions', listing)) }).toEqual({
      page: { isError: false, control: true, hidden: [] }, listing: { isError: false, control: true, hidden: [] } });
    expect({ page: view(await local('get_page', page)), listing: view(await local('get_versions', listing)) }).toEqual({
      page: { isError: false, control: true, hidden: [SECRET, DETAIL] }, listing: { isError: false, control: true, hidden: [SECRET, DETAIL] } });
  }, { databaseUrl: engineCase.databaseUrl }));
}
