/**
 * get_page with known_as_of on a slug that carries `#line=` resolves an exact literal slug first. When the recorded-time
 * read refuses with coverage_from, a trusted local caller checks whether that literal slug exists: if it does, the
 * coverage refusal stands; if not, the call is refused as an anchor/history conflict. The literal lookup reads every page,
 * private ones included. A local `--as <member>` preview runs with `remote` false, so it took that branch too, and the
 * kind of refusal told the preview whether a page the member cannot read exists under that literal slug. Under --as the
 * refusal now no longer depends on a page the member cannot read: a hidden literal slug and a slug that does not exist
 * are refused the same way. The trusted local caller keeps both answers. The recorded-time ledger needs a git-backed
 * source (helpers/belief-ledger.ts), so this covers the PGLite and Postgres arms the shared TS runs on.
 */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { openAsPreview } from '../src/cli/as-preview.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { testBackends } from './helpers/test-backends.ts';
import { beliefBrain, beliefEngineCase, beliefPage } from './helpers/belief-ledger.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const HIDDEN = 'companies/as-cov-secret#line=9';
const ABSENT = 'companies/as-cov-absent#line=9';
const EARLY = '2020-01-01T00:00:00Z';

for (const engineCase of testBackends().map(beliefEngineCase)) {
  test(`a --as preview of a known_as_of read of a hidden literal #line= slug is refused as for an absent slug (${engineCase.name})`, () => beliefBrain(async b => {
    await b.engine.executeRaw('INSERT INTO access_members (id) VALUES ($1), ($2)', [OWNER, MEMBER]);
    await setOwner(b.engine, OWNER);
    __resetPrivateVisibilityCacheForTests();
    await importFromContent(b.engine as BrainEngine, HIDDEN, beliefPage({ title: 'Coverage secret', type: 'company', prose: 'Private literal.', frontmatter: { visibility: 'private', readable_by: `[${OWNER}]` } }), { sourceId: b.sourceId, noEmbed: true });
    await b.enable();
    const code = (out: { isError?: boolean; content: Array<{ text: string }> }) => {
      if (out.isError !== true) return 'ok';
      const t = out.content.map(c => c.text).join('\n');
      return /coverage_from/.test(t) ? 'coverage_from' : /invalid_params|cannot be combined/.test(t) ? 'invalid_params' : t.slice(0, 80);
    };
    const local = async (slug: string) => code(await dispatchToolCall(b.engine as BrainEngine, 'get_page', { slug, known_as_of: EARLY, source_id: b.sourceId }, { remote: false, sourceId: b.sourceId } as never) as never);
    const as = async (slug: string) => {
      const preview = await openAsPreview(b.engine as BrainEngine, MEMBER, 'get_page', true);
      return code(await preview.run(() => dispatchToolCall(b.engine as BrainEngine, 'get_page', { slug, known_as_of: EARLY, source_id: b.sourceId }, preview.context({ remote: false, sourceId: b.sourceId }) as never)) as never);
    };
    expect({ hidden: await as(HIDDEN), absent: await as(ABSENT) }).toEqual({ hidden: await as(ABSENT), absent: await as(ABSENT) });
    expect({ hidden: await local(HIDDEN), absent: await local(ABSENT) }).toEqual({ hidden: 'coverage_from', absent: 'invalid_params' });
  }, { databaseUrl: engineCase.databaseUrl }));
}
