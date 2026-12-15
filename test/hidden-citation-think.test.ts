/**
 * think does not show a remote reader, or send its model, citation text the reader cannot read.
 *
 * 1. Protects: one page is read twice by a remote member who cannot read the page it cites; the only change between
 *    the reads is how long that hidden citation line is (one word, then 400). think answers both alike: the same
 *    extractive answer when no model is configured, and with a model the same evidence in its prompt and the same
 *    evidence delivery counts (think.return_unit page, at the default budget and at 300 tokens). Neither the answer
 *    nor the prompt holds the hidden words, and the readable text after the hidden line survives. A copy of the page
 *    that never had the hidden line answers the same way.
 * 2. Fails when: think gathers, prompts or answers from the stored page text without the hidden-citation filter every
 *    other read path uses, so the keyless answer quotes the hidden line (35 copies of the hidden word at 400) and the
 *    prompt carries all 400, or evidence delivery spends the budget on the hidden words before the filter cuts them
 *    (at 300 tokens the readable line after the hidden one is then dropped).
 * 3. PGLite always, PostgreSQL when DATABASE_URL is set. With GBRAIN_TEST_RUST_ARM=1 the Rust engine is pinned too: a
 *    remote think there gathers no page (its search streams refuse a remote caller with engine_capability_missing), so
 *    the hidden words cannot reach the answer; a store that starts gathering for a remote caller fails this pin and
 *    needs the comparison above.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { configureGateway, resetGateway, __setChatTransportForTests, type ChatResult } from '../src/core/ai/gateway.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { loadRustArmAddon, newRustBrain, removeBrainDir, rustArmRequested } from './engine-parity/rust-arm.ts';

const OWNER = 'owner-example', UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/delivery-private';
const SECRET = 'zorblatt';
const SLUG = 'people/delivery-profile', WORD = 'quillfeather';
// The page as stored for each read: only the number of times the hidden citation repeats SECRET changes; null is the
// copy that never had the hidden line.
const SIZES = [1, 400] as const;
const body = (n: number | null) => n === null
  ? `# Profile\n\n${WORD} plan public text\n\nclosing public line`
  : `# Profile\n\n${WORD} plan public text\n\n- **2026-12-01** | ${HIDDEN} — ${Array(n).fill(SECRET).join(' ')}\n\nclosing public line`;

for (const kind of testBackends()) {
  describe(`think does not depend on hidden citation text (${kind})`, () => {
    let engine: BrainEngine; let close: () => Promise<void>; let unlisted: unknown;

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
      for (const m of [OWNER, UNLISTED]) await addMember(engine, m);
      await setOwner(engine, OWNER); __resetPrivateVisibilityCacheForTests();
      const t = await mintLegacyToken(engine, { name: 'think-unlisted', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: t.id }, { member: UNLISTED });
      unlisted = { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: UNLISTED, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
      await engine.putPage(HIDDEN, { type: 'note', title: 'Hidden', compiled_truth: 'hidden source', timeline: '', frontmatter: { readable_by: [OWNER] } }, { sourceId: 'default' });
    }, 180_000);
    afterAll(async () => { __setChatTransportForTests(null); resetGateway(); await close(); });

    const store = async (n: number | null) => {
      await engine.putPage(SLUG, { type: 'person', title: 'Profile', compiled_truth: body(n), timeline: '', frontmatter: {} }, { sourceId: 'default' });
      await installFixtureChunks(engine, SLUG, [{ chunk_index: 0, chunk_text: body(n), chunk_source: 'compiled_truth', token_count: 20 }]);
    };
    const think = async () => {
      const out = await dispatchToolCall(engine, 'think', { question: `${WORD} plan` },
        { remote: true, transport: 'http', auth: unlisted, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
      const text = out.content.map(c => c.text).join('\n');
      expect(out.isError, text).not.toBe(true);
      return JSON.parse(out.content[0]!.text) as Record<string, unknown>;
    };

    for (const budget of [undefined, 300]) {
      const label = budget === undefined ? 'the default budget' : `a budget of ${budget}`;

      test(`keyless think at ${label}: the extractive answer matches across reads`, async () => {
        resetGateway();
        await engine.setConfig('think.return_unit', 'page');
        await engine.setConfig('search.return_budget_default', String(budget ?? 6000));
        const views = [];
        for (const n of [...SIZES, null]) {
          await store(n);
          const out = await think();
          expect(out.synthesis_status).toBe('no_llm');
          views.push({ extractive: out.extractive });
        }
        expect(views[1]).toEqual(views[0]);
        expect(views[2]).toEqual(views[0]);
        expect(JSON.stringify(views[0]!.extractive)).toContain('closing public line');
        expect(JSON.stringify(views)).not.toContain(SECRET);
      }, 180_000);

      test(`think with a model at ${label}: the prompt's evidence and delivery counts match across reads`, async () => {
        const prompts: string[] = [];
        const counts: Array<{ tokens_delivered: number | null; budget_used: number | null }> = [];
        configureGateway({ chat_model: 'anthropic:claude-sonnet-4-6', env: { ANTHROPIC_API_KEY: 'sk-ant-test' } });
        __setChatTransportForTests(async (opts): Promise<ChatResult> => {
          prompts.push(JSON.stringify(opts.messages));
          return { text: JSON.stringify({ answer: 'ok', citations: [], gaps: [] }), blocks: [], stopReason: 'end',
            usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
            model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic' } as ChatResult;
        });
        try {
          await engine.setConfig('think.return_unit', 'page');
          await engine.setConfig('search.return_budget_default', String(budget ?? 6000));
          for (const n of [...SIZES, null]) {
            await store(n);
            const d = (await think()).evidence_delivery as { tokens_delivered?: number; budget_used?: number } | undefined;
            counts.push({ tokens_delivered: d?.tokens_delivered ?? null, budget_used: d?.budget_used ?? null });
          }
        } finally { __setChatTransportForTests(null); resetGateway(); }
        expect(prompts.length).toBe(3);
        expect(prompts[1]).toBe(prompts[0]);
        expect(prompts[2]).toBe(prompts[0]);
        expect(counts[0]!.tokens_delivered).not.toBeNull();
        expect(counts[1]).toEqual(counts[0]!);
        expect(counts[2]).toEqual(counts[0]!);
        expect(prompts[0]).toContain('closing public line');
        expect(prompts.join('\n')).not.toContain(SECRET);
      }, 180_000);
    }
  });
}

test.skipIf(!rustArmRequested())('Rust engine: a remote think gathers no page, so no hidden citation text reaches it', async () => {
  await loadRustArmAddon();
  const { engine, dir } = newRustBrain();
  try {
    await engine.connect({ engine: 'pglite', database_path: dir } as never);
    await engine.putPage(HIDDEN, { type: 'note', title: 'Hidden', compiled_truth: 'hidden source', timeline: '', frontmatter: { readable_by: [OWNER] } }, { sourceId: 'default' });
    await engine.putPage(SLUG, { type: 'person', title: 'Profile', compiled_truth: body(400), timeline: '', frontmatter: {} }, { sourceId: 'default' });
    const out = await dispatchToolCall(engine as never, 'think', { question: `${WORD} plan` },
      { remote: true, transport: 'http', sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
    const text = out.content.map(c => c.text).join('\n');
    const answer = JSON.parse(out.content[0]!.text) as { pagesGathered: number; warnings: string[] };
    expect(answer.pagesGathered).toBe(0);
    expect(answer.warnings).toContain('GATHER_HYBRID_FAILED');
    expect(text).not.toContain(SECRET);
  } finally { await engine.disconnect(); removeBrainDir(dir); }
}, 120_000);
