/**
 * A remote keyword read that names pages by their slug handles ranks those pages by the text the caller can read, never
 * by a citation line it cannot read.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a page a slug handle in the query names scores `(1 + rank) * factor`. For a remote caller whose view of
 *    the page's chunk was redacted (a citation of a page it cannot read), the rank is read over the readable text, so two
 *    pages with the same readable text score the same and keep the same order, whichever of them holds the hidden words.
 *    The trusted local owner reads every line and keeps the scores the stored text earns.
 *  - Regression: the slug-handle rows were redacted but kept the score the whole chunk earned, so the page whose hidden
 *    citation held the query's words scored twice the other and led it: the order told the caller what the hidden line said.
 *  - Why existing coverage misses it: test/hidden-citation-keyword-handle-score.test.ts checks only that a named page
 *    keeps a handle score of at least 1, with one named page; nothing compared two named pages that differ only in hidden text.
 *  - Seam: none. Real engines and real dispatch, as a remote HTTP caller bound to a member who reads no private page.
 *    The Rust engine refuses every remote caller before any work (mcp/engine-access-refusal.ts), so it has no arm here;
 *    test/engine-parity/remote-keyword-visible.test.ts runs the same rows through every engine's keyword arm.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { operationsByName } from '../src/core/operations.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';

const OWNER = 'owner-example', UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/handle-rank-private';

/**
 * Two pairs of named pages with the same readable text. In the first pair the alpha page's hidden citation holds the
 * query's words; in the second the beta page's does. The other page's citation holds filler.
 */
const PAIRS = [
  { handles: ['zeta-alpha', 'zeta-beta'], hiddenOn: 'alpha' },
  { handles: ['eta-alpha', 'eta-beta'], hiddenOn: 'beta' },
] as const;

const body = (words: string) => `# Profile\n\nplain readable text\n\n- **2026-12-01** | ${HIDDEN} — ${Array(15).fill(words).join(' ')}`;

type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };
type Row = { slug: string; score: number; chunk_text?: string };

/** The named pages' rows, in answer order, from a search or query answer. */
function namedRows(value: unknown, prefix: string): Row[] {
  const list = (Array.isArray(value) ? value : (value as { results?: unknown[] }).results ?? []) as Row[];
  return list.filter(r => r.slug.startsWith(`people/${prefix}-`));
}

/** Which side of the pair each row is ("alpha" or "beta"), in answer order, with its score. */
const sides = (rows: Row[]) => rows.map(r => ({ side: r.slug.split('-').at(-1)!, score: r.score }));

for (const kind of testBackends()) {
  describe(`a remote keyword read ranks slug-handle pages by their readable text (${kind})`, () => {
    let engine: BrainEngine; let close: () => Promise<void>; let unlisted: Auth;
    const quiet = { info() {}, warn() {}, error() {} };
    const remote = async (tool: string, query: string): Promise<unknown> => {
      const out = await dispatchToolCall(engine, tool, { query, limit: 10 },
        { remote: true, transport: 'http', auth: unlisted, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
      expect(out.isError, out.content.map(c => c.text).join('\n')).not.toBe(true);
      return JSON.parse(out.content[0]!.text);
    };
    const localOwner = async (tool: string, query: string): Promise<unknown> => {
      const ctx = { engine, sourceId: 'default', remote: false, dryRun: false, config: { engine: engine.kind, embedding_disabled: true } as never, logger: quiet as never } as unknown as OperationContext;
      return operationsByName[tool]!.handler(ctx, { query, limit: 10 });
    };

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
      for (const member of [OWNER, UNLISTED]) await addMember(engine, member);
      await setOwner(engine, OWNER); __resetPrivateVisibilityCacheForTests();
      const t = await mintLegacyToken(engine, { name: 'handle-rank-unlisted', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: t.id }, { member: UNLISTED });
      unlisted = { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: UNLISTED, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
      await engine.putPage(HIDDEN, { type: 'note', title: 'Handle rank hidden', compiled_truth: 'hidden source', timeline: '', frontmatter: { readable_by: [OWNER] } }, { sourceId: 'default' });
      for (const pair of PAIRS) {
        const prefix = pair.handles[0].split('-')[0]!;
        for (const side of ['alpha', 'beta'] as const) {
          const slug = `people/${prefix}-${side}`;
          const text = body(side === pair.hiddenOn ? `${side} ${prefix}` : 'unrelated filler');
          await engine.putPage(slug, { type: 'person', title: 'Profile', compiled_truth: text, timeline: '', frontmatter: {} }, { sourceId: 'default' });
          await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_text: text, chunk_source: 'compiled_truth', token_count: 30 }]);
        }
      }
    }, 180_000);
    afterAll(async () => { await close(); });

    for (const tool of ['search', 'query']) {
      test(`${tool}: both named pages score the same, in an order the hidden words do not set`, async () => {
        const answers = [];
        for (const pair of PAIRS) {
          const prefix = pair.handles[0].split('-')[0]!;
          const rows = namedRows(await remote(tool, pair.handles.join(' ')), prefix);
          expect(rows.map(r => r.slug).sort()).toEqual([`people/${prefix}-alpha`, `people/${prefix}-beta`]);
          for (const row of rows) expect(row.chunk_text ?? '').not.toContain('unrelated filler');
          expect(rows[0]!.score).toBe(rows[1]!.score);
          answers.push(sides(rows));
        }
        // The pairs differ only in which page holds the hidden words: the caller gets one answer for both.
        expect(answers[1]).toEqual(answers[0]);
      }, 180_000);
    }

    test('the trusted local owner keeps the scores the stored text earns: the page holding the words leads', async () => {
      for (const pair of PAIRS) {
        const prefix = pair.handles[0].split('-')[0]!;
        const rows = namedRows(await localOwner('search', pair.handles.join(' ')), prefix);
        // (1 + rank) * factor over the whole stored chunk: the hidden words raise the page that holds them.
        expect(rows.map(r => [r.slug, r.score])).toEqual([
          [`people/${prefix}-${pair.hiddenOn}`, 2.8319999155998223],
          [`people/${prefix}-${pair.hiddenOn === 'alpha' ? 'beta' : 'alpha'}`, 1.416],
        ]);
      }
    }, 180_000);
  });
}
