/**
 * Delivered evidence, and the budget and token counts that describe it, do not depend on citation text a remote reader
 * cannot read.
 *
 * 1. Protects: one page is read twice, its only change between the reads being how long a citation line of a page the
 *    caller cannot read is (one word, then 400). A remote caller's assemble_evidence, search, query and recall answer both alike: the same readable text, the same
 *    per-row token count, and the same delivery `tokens_delivered` and `budget_used`, at the default budget and at a
 *    budget of 300 tokens the long hidden line alone would overrun.
 * 2. Fails when: evidence delivery packs the stored page (hidden citation included) and only then redacts it, so the
 *    delivery counts the hidden words (`tokens_delivered` 1662 against 57), or, under the small budget, the budget is
 *    spent on the hidden line and the readable text after it is cut: the answer then tells the caller how long the
 *    hidden text is.
 * 3. PGLite always, PostgreSQL when DATABASE_URL is set. The Rust engine answers only the trusted local caller (a
 *    remote read is refused before any work), so it has no remote delivery to compare.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';

const OWNER = 'owner-example', UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/delivery-private';
const SECRET = 'zorblatt';
const SLUG = 'people/delivery-profile', WORD = 'quillfeather';
// The page as stored for each read: only the number of times the hidden citation repeats SECRET changes.
const SIZES = [1, 400] as const;
const body = (n: number) =>
  `# Profile\n\n${WORD} plan public text\n\n- **2026-12-01** | ${HIDDEN} — ${Array(n).fill(SECRET).join(' ')}\n\nclosing public line`;

type Row = { slug: string; chunk_text?: string; delivered?: { tokens?: number } };
type Delivery = { tokens_delivered?: number; budget_used?: number } | null | undefined;

for (const kind of testBackends()) {
  describe(`delivered evidence does not depend on hidden citation text (${kind})`, () => {
    let engine: BrainEngine; let close: () => Promise<void>; let unlisted: unknown;
    const call = async (tool: string, params: Record<string, unknown>) => {
      const out = await dispatchToolCall(engine, tool, params,
        { remote: true, transport: 'http', auth: unlisted, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
      expect(out.isError, out.content.map(c => c.text).join('\n')).not.toBe(true);
      return { body: JSON.parse(out.content[0]!.text), meta: out._meta as Record<string, unknown> | undefined };
    };
    /** The page's rows and the delivery counts of one answer. */
    const view = (rows: Row[], delivery: Delivery) => {
      const mine = rows.filter(r => r.slug === SLUG);
      return {
        rows: mine.map(r => ({ text: r.chunk_text ?? '', tokens: r.delivered?.tokens ?? null })),
        tokens_delivered: delivery?.tokens_delivered ?? null,
        budget_used: delivery?.budget_used ?? null,
      };
    };

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
      for (const m of [OWNER, UNLISTED]) await addMember(engine, m);
      await setOwner(engine, OWNER); __resetPrivateVisibilityCacheForTests();
      const t = await mintLegacyToken(engine, { name: 'delivery-unlisted', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: t.id }, { member: UNLISTED });
      unlisted = { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: UNLISTED, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
      await engine.putPage(HIDDEN, { type: 'note', title: 'Hidden', compiled_truth: 'hidden source', timeline: '', frontmatter: { readable_by: [OWNER] } }, { sourceId: 'default' });
    }, 180_000);
    afterAll(async () => { await close(); });

    /** Store the page with a hidden citation of `n` words, and return its chunk id. */
    const store = async (n: number) => {
      await engine.putPage(SLUG, { type: 'person', title: 'Profile', compiled_truth: body(n), timeline: '', frontmatter: {} }, { sourceId: 'default' });
      await installFixtureChunks(engine, SLUG, [{ chunk_index: 0, chunk_text: body(n), chunk_source: 'compiled_truth', token_count: 20 }]);
      return Number((await engine.executeRaw<{ id: unknown }>(
        'SELECT cc.id FROM content_chunks cc JOIN pages p ON p.id = cc.page_id WHERE p.slug = $1', [SLUG]))[0]!.id);
    };

    for (const budget of [undefined, 300]) {
      const label = budget === undefined ? 'the default budget' : `a budget of ${budget}`;

      test(`assemble_evidence at ${label}: both reads answer alike, and the readable text after the hidden line survives`, async () => {
        const views = [];
        for (const n of SIZES) {
          const { body: out } = await call('assemble_evidence', { hits: [{ source_id: 'default', slug: SLUG, chunk_id: await store(n) }],
            return_unit: 'page', ...(budget ? { token_budget: budget } : {}) });
          views.push(view(out.results as Row[], out.delivery as Delivery));
        }
        expect(views[1]).toEqual(views[0]);
        expect(views[0]!.rows.length).toBe(1);
        expect(views[0]!.rows[0]!.text).toContain('closing public line');
        expect(JSON.stringify(views)).not.toContain(SECRET);
      }, 180_000);

      for (const tool of ['search', 'query']) for (const unit of ['page', 'window']) {
        test(`${tool} return_unit ${unit} at ${label}: both reads answer alike, delivery counts included`, async () => {
          const views = [];
          for (const n of SIZES) {
            await store(n);
            const { body: out, meta } = await call(tool, { query: WORD, return_unit: unit, limit: 10, fields: 'full', include_meta: true, ...(budget ? { token_budget: budget } : {}) });
            const rows = (Array.isArray(out) ? out : out.results ?? []) as Row[];
            views.push(view(rows, (meta?.retrieval as { delivery?: Delivery } | undefined)?.delivery));
          }
          expect(views[1]).toEqual(views[0]);
          expect(views[0]!.rows.length).toBe(1);
          expect(views[0]!.rows[0]!.text).toContain('closing public line');
          expect(views[0]!.tokens_delivered).not.toBeNull();
          expect(JSON.stringify(views)).not.toContain(SECRET);
        }, 180_000);
      }
    }

    for (const unit of ['page', 'window'] as const) {
      // Without return_unit, a recall budget packs search rows (no evidence delivery), so the unit is named here.
      test(`recall return_unit ${unit} at a budget of 300: both reads answer alike, delivery counts included`, async () => {
        const views = [];
        for (const n of SIZES) {
          await store(n);
          const { body: out } = await call('recall', { query: WORD, return_unit: unit, budget_tokens: 300, include_meta: true });
          expect(out.delivery).toBeTruthy();
          views.push(view((out.results ?? []) as Row[], out.delivery as Delivery));
        }
        expect(views[1]).toEqual(views[0]);
        expect(JSON.stringify(views)).not.toContain(SECRET);
      }, 180_000);
    }
  });
}
