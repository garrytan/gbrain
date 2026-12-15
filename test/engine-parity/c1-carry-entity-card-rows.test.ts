/**
 * C1 carry (EMBER-c1-152 row 2): BrainEngine parity for the entity card's candidate read (readEntityCardRows), and the
 * entity and context_pack verbs that run it, on every engine and on both surfaces (MCP dispatch for a remote caller,
 * and the CLI operation handler with `remote: false`). The two member cases and their seed are byte copies of
 * rust-engine/main 31dafce26a test/engine-parity/entity-reads.test.ts (seed :31-56, cases :287-345); the verb cases
 * are new.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the card candidates (folded title, exact slugs, slug LIKE pattern, hydrate slugs, bounded body prefix,
 *    last retrieval) are the same on every engine, and `excludePrivate` applies the caller page policy. The entity verb
 *    (by name, by slug, and a name that matches nothing) and context_pack give the same answer on PGLite, Postgres and
 *    Rust; a remote MCP caller never sees a private page's card, and the local CLI caller does.
 *  - Regression: verbs/entity-card.ts read the candidates through `executeRaw`, which the Rust engine refuses, so
 *    `gbrain entity` and context_pack failed on a fresh Rust brain (c1bar probe: `executeRaw ... raw_sql`).
 *  - Why existing coverage misses it: the carry copy of entity-reads.test.ts has no readEntityCardRows case, and the
 *    entity verb tests run on PGLite only.
 *  - Seam: none. Real engines; pages, links, aliases and facts come from typed members. Times and latency are replaced
 *    by markers before the compare, and fact ids are renumbered in order of first appearance (see stable()).
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { maintenanceTransaction } from '../../src/core/persistence/attribution.ts';
import { dispatchToolCall, type DispatchOpts } from '../../src/mcp/dispatch.ts';
import { operationsByName } from '../../src/core/operations.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { createSource, parityArms, rustArmTally, sorted } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { capabilityMissing } from '../../src/core/rust-engine/errors.ts';

const { parityTest } = parityArms(testBackends());
const tail = ' tail';

async function seed(engine: BrainEngine, backend: Parameters<typeof createSource>[1]): Promise<void> {
  await createSource(engine, backend, 'other');
  const page = (type: string, title: string, frontmatter: Record<string, unknown> = {}) =>
    ({ type, title, compiled_truth: `${title} body.`, frontmatter }) as Parameters<BrainEngine['putPage']>[1];
  const pages: Array<[string, Parameters<BrainEngine['putPage']>[1], string?]> = [
    ['people/alice-example', page('person', 'Alice', { identity: 'alice-1' })],
    ['people/alice-founder', page('person', 'Founder: alice', { identity: { b: 1, a: [true] } })],
    ['people/alice-q', page('person', 'Alice', { quarantine: true })],
    ['people/alice-sis', page('person', 'Alicesis')],
    ['companies/alice', page('company', 'Alice')],
    ['people/old', page('person', 'Old', { status: 'Redirect' })],
    ['people/merged', page('person', 'Merged', { merged_into: 'people/alice-example' })],
    ['people/blank', page('person', 'Blank', { merged_into: '  ', canonical: true })],
    ['people/not-canonical', page('person', 'Not canonical', { canonical: 'No' })],
    ['people/aliases', page('person', 'Aliases', { status: 'aliases' })],
    ['people/gone', page('person', 'Gone')],
    ['notes/label', page('note', 'Label', { access: 'team-only' })],
    ['notes/label-2', page('note', 'Label two', { confidentiality: 'board' })],
    ['notes/readers', page('note', 'Readers', { access: 'team-only', readable_by: ['alice-example'] })],
    ['notes/visible', page('note', 'Visible', { access: 'team-only', visibility: 'public' })],
    ['notes/plain', page('note', 'Plain')],
    ['people/alice-example', page('person', 'Alice'), 'other'],
  ];
  for (const [slug, input, sourceId] of pages) await engine.putPage(slug, input, { sourceId: sourceId ?? 'default' });
  await engine.softDeletePage('people/gone', { sourceId: 'default' });
}

/**
 * The card seed: a person page with an inbound link, an alias and two facts; a private person page; and the note that
 * links to the first page.
 */
async function cardSeed(engine: BrainEngine) {
  const page = (type: string, title: string, body: string, frontmatter: Record<string, unknown> = {}) =>
    ({ type, title, compiled_truth: body, frontmatter }) as Parameters<BrainEngine['putPage']>[1];
  await engine.putPage('people/alice-example', page('person', 'Alice Example', 'Alice Example runs the widget-co harbor desk.'), { sourceId: 'default' });
  await engine.putPage('people/hidden-example', page('person', 'Hidden Example', 'Hidden Example is private.', { visibility: 'private' }), { sourceId: 'default' });
  await engine.putPage('notes/harbor-meeting', page('note', 'Harbor meeting', 'Met Alice Example at the harbor.'), { sourceId: 'default' });
  await engine.addLink('notes/harbor-meeting', 'people/alice-example', 'Met Alice at the harbor', 'mentions_person', 'manual');
  await engine.setPageAliases('people/alice-example', 'default', ['ally example']);
  // Two facts, so the renumbered fact ids carry an order a swapped or duplicated id breaks.
  await maintenanceTransaction(engine, tx => tx.insertFacts([
    { fact: 'Alice Example runs the harbor desk', entity_slug: 'people/alice-example', kind: 'fact', visibility: 'world', source: 'test' },
    { fact: 'Alice Example keeps the tide tables', entity_slug: 'people/alice-example', kind: 'fact', visibility: 'world', source: 'test' },
  ] as never, { source_id: 'default' }), { tier: 'operator_curated', origin: { channel: 'test:fixture' } });
}

const remote: DispatchOpts = { remote: true, takesHoldersAllowList: ['world'], sourceId: 'default' };
type Surface = 'mcp' | 'cli';
const SURFACES: readonly Surface[] = ['mcp', 'cli'];
const ENTITY_CASE = (surface: Surface) => `${surface}: entity answers a card by name and by slug, keeps a private page from a remote caller, and suggests nothing for an unknown name`;
const PACK_CASE = (surface: Surface) => `${surface}: context_pack packs the card, its edges and its facts, and leaves out an unknown name`;

/**
 * EMBER-c1-155 (a): the one allowance in this file, until rows 2c-1..2c-4 land. On the Rust arm only, these four verb
 * cases may end on the typed refusal the card's remaining raw-SQL reads raise (`engine_capability_missing`, capability
 * `raw_sql`, member `executeRaw`); call() asserts that code, capability and member, then re-raises it so the harness
 * counts the case as refused. Any other error, arm, case, code or capability returns to the strict compare. Each 2c row
 * removes the cases it turns green; after 2c-2 the set is empty and goes. Remaining: all four.
 */
const RUST_RAW_SQL_REFUSAL_ALLOWED = new Set<string>([ENTITY_CASE('mcp'), ENTITY_CASE('cli'), PACK_CASE('mcp'), PACK_CASE('cli')]);
type Allowance = { backend: string; caseName: string };

/** The refusal re-raised for an allowed case, after its code, capability and member are asserted. */
function reraiseAllowedRefusal(allow: Allowance | undefined, code: unknown, capability: unknown, member: unknown, original?: unknown): void {
  if (allow?.backend !== 'rust' || !RUST_RAW_SQL_REFUSAL_ALLOWED.has(allow.caseName) || code !== 'engine_capability_missing') return;
  expect({ code, capability, member }).toEqual({ code: 'engine_capability_missing', capability: 'raw_sql', member: 'executeRaw' });
  throw original ?? capabilityMissing('raw_sql', 'executeRaw');
}

/** `member=<m> capability=<c>` from a capability refusal's detail. */
function refusalDetail(detail: unknown): { member: string | null; capability: string | null } {
  const text = typeof detail === 'string' ? detail : '';
  return { member: /member=(\S+)/.exec(text)?.[1] ?? null, capability: /capability=(\S+)/.exec(text)?.[1] ?? null };
}

/** One verb call: over MCP as a remote world-only caller, or through the CLI's operation handler (`remote: false`). */
async function call(engine: BrainEngine, name: string, params: Record<string, unknown>, surface: Surface, allow?: Allowance) {
  if (surface === 'mcp') {
    const res = await dispatchToolCall(engine, name, params, remote);
    const body = JSON.parse(res.content[0]!.text) as Record<string, unknown>;
    if (res.isError === true) {
      const err = (typeof body.error === 'object' && body.error !== null ? body.error : body) as Record<string, unknown>;
      const code = typeof body.error === 'string' ? body.error : err.code;
      const { member, capability } = refusalDetail(err.detail ?? body.detail);
      reraiseAllowedRefusal(allow, code, capability ?? err.reason ?? body.reason, member);
    }
    return { isError: res.isError === true, body };
  }
  const ctx = { engine, config: {}, remote: false, dryRun: false, sourceId: 'default', logger: { info() {}, warn() {}, error() {} },
    emitResponseMeta: () => {}, emitNotice: () => {} } as unknown as OperationContext;
  try {
    return { isError: false, body: JSON.parse(JSON.stringify(await operationsByName[name]!.handler(ctx, params))) as Record<string, unknown> };
  } catch (error) {
    const e = error as { code?: string; message?: string; reason?: string; detail?: string };
    const { member, capability } = refusalDetail(e.detail);
    reraiseAllowedRefusal(allow, e.code, capability ?? e.reason, member, error);
    return { isError: true, body: { error: e.code ?? null, message: e.message ?? null } as Record<string, unknown> };
  }
}

/**
 * The verb answer with its times and latency replaced by markers (they differ run to run, not engine to engine), and
 * each fact id renumbered in order of first appearance within the answer (fact id #1, #2, ...): a Postgres arm's fact
 * id sequence carries over from the cases before it, so the raw number is harness state, but each id must still point
 * to the same fact on every arm, and a swapped, duplicated or retyped id fails the compare.
 */
function stable(value: unknown): unknown {
  const factIds = new Map<string, number>();
  const factId = (v: unknown) => {
    if (v === null || v === undefined) return v;
    const key = `${typeof v}:${String(v)}`;
    if (!factIds.has(key)) factIds.set(key, factIds.size + 1);
    return `<fact id #${factIds.get(key)}${typeof v === 'number' ? '' : ` (${typeof v})`}>`;
  };
  return JSON.parse(JSON.stringify(value, function (this: Record<string, unknown>, key: string, v: unknown) {
    if (key === 'latency_ms') return 'ms';
    if (key === 'fact_id' || (key === 'id' && typeof this.fact === 'string')) return factId(v);
    return typeof v === 'string' ? v.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<time>') : v;
  }));
}

describe('C1 carry: the entity card candidates and the verbs that read them', () => {
  for (const surface of SURFACES) {
    parityTest(ENTITY_CASE(surface), {
      methods: ['putPage', 'addLink', 'setPageAliases', 'insertFacts', 'readEntityCardRows', 'listFactsByEntity'],
    }, async (engine, backend) => {
      await cardSeed(engine);
      const allow = { backend, caseName: ENTITY_CASE(surface) };
      const raw = {
        byName: await call(engine, 'entity', { name: 'Alice Example' }, surface, allow),
        bySlug: await call(engine, 'entity', { name: 'people/alice-example' }, surface, allow),
        unknown: await call(engine, 'entity', { name: 'zzz-no-such-entity' }, surface, allow),
        private: await call(engine, 'entity', { name: 'Hidden Example' }, surface, allow),
      };
      // Each card fact id names its own fact row. The compare against PGLite cannot see a swap every engine makes alike.
      const factById = new Map((await engine.listFactsByEntity('default', 'people/alice-example')).map(f => [String(f.id), f.fact]));
      const recent = (raw.byName.body.card as { recent_facts?: Array<{ id: string; fact: string }> }).recent_facts ?? [];
      expect({ n: recent.length, facts: recent.map(f => factById.get(f.id)) }).toEqual({ n: 2, facts: recent.map(f => f.fact) });
      const out = stable(raw) as Record<string, { isError: boolean; body: Record<string, unknown> }>;
      expect(Object.values(out).map(r => r.isError)).toEqual([false, false, false, false]);
      const card = out.byName.body.card as Record<string, unknown>;
      expect({ found: out.byName.body.found, slug: (card.entity as { slug: string }).slug, aka: card.aka, backlinks: card.backlink_count,
        facts: card.active_fact_count }).toEqual({ found: true, slug: 'people/alice-example', aka: ['ally example'], backlinks: 1, facts: 2 });
      expect(out.bySlug.body.card).toEqual(card);
      expect(out.unknown.body.found).toBe(false);
      // #4352: an untrusted caller never resolves a private page into a card; the local caller does.
      expect(out.private.body.found).toBe(surface === 'cli');
      return out;
    });

    parityTest(PACK_CASE(surface), {
      methods: ['putPage', 'addLink', 'setPageAliases', 'insertFacts', 'readEntityCardRows'],
    }, async (engine, backend) => {
      await cardSeed(engine);
      const out = stable(await call(engine, 'context_pack',
        { budget_tokens: 500, entities: 'people/alice-example,people/hidden-example,zzz-no-such-entity' }, surface,
        { backend, caseName: PACK_CASE(surface) })) as { isError: boolean; body: Record<string, unknown> };
      expect(out.isError).toBe(false);
      const cards = out.body.cards as Array<{ slug: string; backlink_count: number }>;
      expect(cards.map(c => ({ slug: c.slug, backlinks: c.backlink_count }))).toEqual([{ slug: 'people/alice-example', backlinks: 1 }]);
      return out;
    });
  }

  parityTest('readEntityCardRows reads the card candidates: the folded title, the exact slugs, the slug LIKE pattern and the hydrate slugs, with the bounded body prefix',
    { methods: ['readEntityCardRows'] }, async (engine, backend) => {
      await seed(engine, backend);
      const page = (title: string, body: string, frontmatter: Record<string, unknown> = {}) =>
        ({ type: 'person', title, compiled_truth: body, frontmatter }) as Parameters<BrainEngine['putPage']>[1];
      await engine.putPage('people/under_score', page('Under', 'Under body.'), { sourceId: 'default' });
      await engine.putPage('people/underxscore', page('UnderX', 'UnderX body.'), { sourceId: 'default' });
      await engine.putPage('people/hidden', page('ÉLAN Hidden', 'Hidden body.', { visibility: 'private' }), { sourceId: 'default' });
      await engine.putPage('people/long', page('Long', 'é'.repeat(70_000) + tail), { sourceId: 'default' });
      const view = (rows: Awaited<ReturnType<BrainEngine['readEntityCardRows']>>) => sorted(rows.map(r => ({
        slug: r.slug, source_id: r.source_id, title: r.title, type: r.type, frontmatter: r.frontmatter,
        body: r.compiled_truth === null ? null : { chars: [...r.compiled_truth].length, head: r.compiled_truth.slice(0, 12) },
        updated: r.updated_at !== null && !Number.isNaN(new Date(r.updated_at).getTime()),
        retrieved: r.last_retrieved_at,
      })), r => r.slug);
      const slugsOf = (rows: Awaited<ReturnType<BrainEngine['readEntityCardRows']>>) => sorted(rows.map(r => r.slug));
      const result = {
        // `lower(title)`: the folded title matches; the slug list and the LIKE pattern add their own pages.
        name: view(await engine.readEntityCardRows('default', { titleLc: 'alice', slugs: ['people/old', 'people/gone'], slugLike: '%/blank' })),
        // `_` is the LIKE single-character wildcard, so both pages match.
        like: slugsOf(await engine.readEntityCardRows('default', { titleLc: 'nobody', slugs: [], slugLike: '%/under_score' })),
        folded: slugsOf(await engine.readEntityCardRows('default', { titleLc: 'élan hidden', slugs: [], slugLike: '%/none' })),
        foldedPrivate: slugsOf(await engine.readEntityCardRows('default', { titleLc: 'élan hidden', slugs: [], slugLike: '%/none' }, { excludePrivate: true })),
        hydrate: slugsOf(await engine.readEntityCardRows('default', { slugs: ['people/merged', 'people/gone', 'people/hidden', 'people/missing'] })),
        hydratePrivate: slugsOf(await engine.readEntityCardRows('default', { slugs: ['people/merged', 'people/hidden'] }, { excludePrivate: true })),
        other: slugsOf(await engine.readEntityCardRows('other', { slugs: ['people/alice-example', 'people/merged'] })),
        long: view(await engine.readEntityCardRows('default', { slugs: ['people/long'] })),
      };
      expect(result.name.map(r => r.slug)).toEqual(['companies/alice', 'people/alice-example', 'people/alice-q', 'people/blank', 'people/old']);
      expect(result.name.every(r => r.updated && r.retrieved === null)).toBe(true);
      expect(result.like).toEqual(['people/under_score', 'people/underxscore']);
      expect(result.folded).toEqual(['people/hidden']);
      expect(result.foldedPrivate).toEqual([]);
      expect(result.hydrate).toEqual(['people/hidden', 'people/merged']);
      expect(result.hydratePrivate).toEqual(['people/merged']);
      expect(result.other).toEqual(['people/alice-example']);
      expect(result.long[0].body?.chars).toBe(65_536);
      return result;
    });

  parityTest('readEntityCardRows reports when a card page was last retrieved, and null for a page never retrieved',
    { methods: ['putPage', 'getPage', 'bumpPageRetrievals', 'readEntityCardRows'] }, async (engine) => {
      const page = (title: string) => ({ type: 'person', title, compiled_truth: `${title} body.`, frontmatter: {} }) as Parameters<BrainEngine['putPage']>[1];
      await engine.putPage('people/retrieved', page('Retrieved'), { sourceId: 'default' });
      await engine.putPage('people/never', page('Never'), { sourceId: 'default' });
      const id = (await engine.getPage('people/retrieved', { sourceId: 'default' } as never))!.id;
      const before = Date.now();
      await engine.bumpPageRetrievals([Number(id)]);
      const rows = await engine.readEntityCardRows('default', { slugs: ['people/retrieved', 'people/never'] });
      // The retrieval time is the engine's clock at the bump: compared as "set, and not before the bump or in the future".
      const when = (at: Date | string | null) => {
        if (at === null) return 'null';
        const ms = new Date(at).getTime();
        return ms >= before - 1000 && ms <= Date.now() + 1000 ? 'at the bump' : `out of range: ${String(at)}`;
      };
      const out = sorted(rows.map(r => ({ slug: r.slug, retrieved: when(r.last_retrieved_at) })), r => r.slug);
      expect(out).toEqual([{ slug: 'people/never', retrieved: 'null' }, { slug: 'people/retrieved', retrieved: 'at the bump' }]);
      return out;
    });
});

test('the Rust arm compares the two member cases and stops exactly the allowed verb cases on their typed refusal', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-entity-card-rows.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged })
    .toEqual({ compared: 2, refused: RUST_RAW_SQL_REFUSAL_ALLOWED.size, diverged: 0 });
  expect(RUST_RAW_SQL_REFUSAL_ALLOWED.size).toBe(4);
});
