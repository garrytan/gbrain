/**
 * C1 carry (EMBER-c1-158, row 2c-3): BrainEngine parity for the name-variant reads (verbs/entity-variants.ts and the
 * identity-sibling body read in verbs/entity-names.ts), which ran through `executeRaw`. The cases are byte copies of
 * rust-engine/main 31dafce26a test/engine-parity/entity-variants.test.ts (:57-120, helpers :32-54) and
 * person-duplicates.test.ts (:74-96, seed :28-52), plus one carry case that reads each returned row back by its slug.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm, `entity` resolves a name with no page to its one name variant, follows a retired
 *    variant to the live page it names, and answers a name with several variants `found: false` with the same
 *    suggestions in the same order; a remote caller is never shown a private page. `rank_entities` lists
 *    title-prefixed person duplicates and names no private one to a remote caller. The candidate, card-candidate and
 *    variant-page reads return rows whose slug names its own page (title and type read back through getPage), so a
 *    mutant every engine shares still fails.
 *  - Regression: the variant arm ran its candidate, target and stub reads through executeRaw, which the Rust engine
 *    refuses, so on a Rust brain the card's variant arm answered a plain miss and rank_entities named no duplicates.
 *  - Why existing coverage misses it: the carry has none of these members, and test/entity-card-name-variants.test.ts
 *    and test/rank-entities.test.ts run on PGLite only.
 *  - Seam: none. Real engines, typed members and the real MCP dispatcher; each verb case runs under its own GBRAIN_HOME.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { createSource, parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';

const { parityTest } = parityArms(testBackends());

async function withHome<T>(run: () => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-parity-entity-variants-'));
  try { return await withEnv({ GBRAIN_HOME: home }, run); } finally { rmSync(home, { recursive: true, force: true }); }
}

interface ToolAnswer { error: string | null; body: Record<string, unknown> | null }
async function call(engine: BrainEngine, name: string, params: Record<string, unknown>, remote = false, allow?: Allowance): Promise<ToolAnswer> {
  const auth = remote ? { token: 'parity', clientId: 'parity', clientName: 'parity', scopes: ['read'], sourceId: 'default' } as never : undefined;
  const result = await dispatchToolCall(engine, name, params, remote ? { remote: true, sourceId: 'default', auth } : { remote: false, sourceId: 'default' });
  const text = (result.content[0] as { text?: string } | undefined)?.text ?? '';
  if (result.isError && allow?.on && text.includes('engine_capability_missing')) allow.raise();
  if (result.isError) return { error: /"(?:code|error)"\s*:\s*"([a-z_]+)"/.exec(text)?.[1] ?? text.slice(0, 160), body: null };
  try { return { error: null, body: JSON.parse(text) as Record<string, unknown> }; } catch { return { error: 'not_json', body: null }; }
}

type NameRow = { found: boolean; slug?: string; title?: string; match?: unknown; suggestions?: Array<{ slug: string }>; ambiguous?: boolean };
const nameView = (a: ToolAnswer) => {
  const [r] = ((a.body as { results?: NameRow[] } | null)?.results ?? []);
  return { error: a.error, found: r?.found ?? null, slug: r?.slug ?? null, match: r?.match ?? null,
    suggestions: (r?.suggestions ?? []).map(x => x.slug), ambiguous: r?.ambiguous ?? false };
};

const VARIANT_CASE = 'entity resolves a name that has no page to its one name variant, for a local and a remote caller';
const RETIRED_CASE = 'entity follows a retired name variant to the live page it names';
const RANK_CASE = 'rank_entities lists title-prefixed person duplicates and names no private one to a remote caller';

/**
 * EMBER-c1-158 (2c-3): the one allowance in this file. On the Rust arm only, these three verb cases reach raw-SQL reads
 * outside this row: the entity card's referrer read (mentions/referrers.ts, row 2c-2) and rank_entities' mention-pass
 * preview (mentions/stale.ts and pass.ts). Each executeRaw refusal is recorded; the case must reach at least one, every
 * one must be `engine_capability_missing` for capability `raw_sql` and member `executeRaw`, and then the first is
 * re-raised so the harness counts the case as refused. Any other error, arm, case, code or capability stays strict.
 * Remaining: all three (VARIANT and RETIRED go at 2c-2; RANK stays until the mention-pass reads are typed).
 */
const RUST_RAW_SQL_REFUSAL_ALLOWED = new Set<string>([VARIANT_CASE, RETIRED_CASE, RANK_CASE]);
type Allowance = { engine: BrainEngine; on: boolean; raise(): never };

/** The case's engine, recording executeRaw refusals for an allowed Rust case; raise() asserts and re-raises them. */
function allowance(engine: BrainEngine, backend: string, caseName: string): Allowance {
  const refused: Array<{ code?: string; reason?: string; detail?: string }> = [];
  const on = backend === 'rust' && RUST_RAW_SQL_REFUSAL_ALLOWED.has(caseName);
  const spied = !on ? engine : new Proxy(engine, { get(target, prop) {
    const v = Reflect.get(target, prop) as unknown;
    if (typeof v !== 'function') return v;
    if (prop !== 'executeRaw') return (v as (...a: unknown[]) => unknown).bind(target);
    return (...a: unknown[]) => (v as (...a: unknown[]) => Promise<unknown>).apply(target, a).catch((e: unknown) => { refused.push(e as never); throw e; });
  } });
  const raise = (): never => {
    expect(refused.length).toBeGreaterThan(0);
    const want = { code: 'engine_capability_missing', capability: 'raw_sql', member: 'executeRaw' };
    expect(refused.map(e => ({ code: e.code, capability: e.reason, member: /member=(\S+)/.exec(e.detail ?? '')?.[1] }))).toEqual(refused.map(() => want));
    throw refused[0];
  };
  return { engine: spied, on, raise };
}

const person = (engine: BrainEngine, slug: string, title: string, frontmatter: Record<string, unknown> = {}) =>
  engine.putPage(slug, { type: 'person' as never, title, compiled_truth: `${title} page.`, timeline: '', frontmatter }, { sourceId: 'default' });

async function seed(engine: BrainEngine, backend: Parameters<typeof createSource>[1]): Promise<void> {
  await createSource(engine, backend, 'other');
  const page = (type: string, title: string, frontmatter: Record<string, unknown> = {}) =>
    ({ type, title, compiled_truth: `${title} body.`, frontmatter }) as Parameters<BrainEngine['putPage']>[1];
  const pages: Array<[string, Parameters<BrainEngine['putPage']>[1], string?]> = [
    ['people/alice-example', page('person', 'Alice Example', { role: 'engineer' })],
    ['people/dr-alice-example', page('person', 'Dr Alice Example')],
    ['people/mayor-quill', page('person', 'Mayor Quill')],
    ['people/quill-example', page('person', 'Quill Example')],
    ['people/dr-retired', page('person', 'Dr Retired', { merged_into: 'people/alice-example' })],
    ['people/dr-gone', page('person', 'Dr Gone')],
    ['people/old-alice', page('person', 'Old Alice', { superseded_by: ' [[people/alice-example|Alice]] ' })],
    ['people/alias-page', page('person', 'Alias page', { status: 'Alias of someone' })],
    ['people/blank-merge', page('person', 'Blank merge', { merged_into: '  ', canonical: true })],
    ['companies/example-co', page('company', 'Example Co')],
    ['notes/alice', page('note', 'Alice notes')],
    ['people/mr-zed', page('person', 'Mr Zed'), 'other'],
  ];
  for (const [slug, input, sourceId] of pages) await engine.putPage(slug, input, { sourceId: sourceId ?? 'default' });
  await engine.softDeletePage('people/dr-gone', { sourceId: 'default' });
  await engine.addLink('notes/alice', 'people/alice-example', '', 'mentions', 'manual');
  await engine.addLink('notes/alice', 'people/alice-example', '', 'cites', 'manual');
  await engine.addLink('people/quill-example', 'people/alice-example', '', 'knows', 'manual');
  await engine.addLink('notes/alice', 'people/dr-alice-example', '', 'cites', 'manual');
}

describe('C1 carry: the name-variant reads', () => {
  parityTest('entity answers a name with several variants found:false with the same suggestions, and hides a private one from a remote caller',
    { methods: ['listNameVariantCardCandidates'], timeout: 90_000 },
    async (engine) => withHome(async () => {
      await person(engine, 'people/example-quinn', 'Example Quinn');
      await person(engine, 'people/prof-quinn-example', 'Prof Quinn Example');
      await person(engine, 'people/dr-quinn-example', 'Dr Quinn Example', { visibility: 'private' });
      await person(engine, 'people/mr-quinn-example', 'Mr Quinn Example');
      const local = nameView(await call(engine, 'entity', { names: ['Quinn Example'] }));
      const world = nameView(await call(engine, 'entity', { names: ['Quinn Example'] }, true));
      expect({ local, world }).toEqual({
        local: { error: null, found: false, slug: null, match: null, ambiguous: true,
          suggestions: ['people/dr-quinn-example', 'people/mr-quinn-example', 'people/prof-quinn-example'] },
        world: { error: null, found: false, slug: null, match: null, ambiguous: true,
          suggestions: ['people/mr-quinn-example', 'people/prof-quinn-example', 'people/example-quinn'] },
      });
      return { local, world };
    }));

  parityTest(VARIANT_CASE,
    { methods: ['listNameVariantCardCandidates'], timeout: 90_000 },
    async (engine, backend) => withHome(async () => {
      const allow = allowance(engine, backend, VARIANT_CASE);
      await person(engine, 'people/example-zelda', 'Example Zelda');
      await engine.putPage('notes/zelda-meeting', { type: 'note' as never, title: 'Zelda meeting', compiled_truth: 'Met Zelda Example about the plan.', timeline: '' }, { sourceId: 'default' });
      const local = nameView(await call(allow.engine, 'entity', { names: ['Zelda Example'] }, false, allow));
      const world = nameView(await call(allow.engine, 'entity', { names: ['Zelda Example'] }, true, allow));
      const want = { error: null, found: true, slug: 'people/example-zelda', match: { kind: 'reordered', via: 'Zelda Example' }, suggestions: [], ambiguous: false };
      expect({ local, world }).toEqual({ local: want, world: want });
      if (allow.on) allow.raise();
      return { local, world };
    }));

  parityTest(RETIRED_CASE,
    { methods: ['listNameVariantCardCandidates'], timeout: 90_000 },
    async (engine, backend) => withHome(async () => {
      const allow = allowance(engine, backend, RETIRED_CASE);
      await person(engine, 'people/example-yara', 'Example Yara', { superseded_by: 'people/yq-current' });
      await person(engine, 'people/yq-current', 'Yq Current');
      const local = nameView(await call(allow.engine, 'entity', { names: ['Yara Example'] }, false, allow));
      const world = nameView(await call(allow.engine, 'entity', { names: ['Yara Example'] }, true, allow));
      const want = { error: null, found: true, slug: 'people/yq-current', match: { kind: 'reordered', via: 'Yara Example' }, suggestions: [], ambiguous: false };
      expect({ local, world }).toEqual({ local: want, world: want });
      if (allow.on) allow.raise();
      return { local, world };
    }));

  parityTest(RANK_CASE,
    { methods: ['listNameVariantCandidates', 'listVisibleNameVariantCandidates'], timeout: 90_000 },
    async (engine, backend) => withHome(async () => {
      const allow = allowance(engine, backend, RANK_CASE);
      await person(engine, 'people/alice-zebraexample', 'Alice Zebraexample');
      await person(engine, 'people/senator-zebraexample', 'Senator Zebraexample');
      await person(engine, 'people/mayor-zebraexample', 'Mayor Zebraexample', { visibility: 'private' });
      for (const n of ['n1', 'n2', 'n3']) await engine.putPage(`notes/${n}`, { type: 'note' as never, title: n, compiled_truth: 'Synthetic note.', timeline: '' }, { sourceId: 'default' });
      for (const [from, to] of [['notes/n1', 'people/alice-zebraexample'], ['notes/n2', 'people/alice-zebraexample'], ['notes/n3', 'people/alice-zebraexample'],
        ['notes/n1', 'people/senator-zebraexample'], ['notes/n2', 'people/senator-zebraexample'], ['notes/n1', 'people/mayor-zebraexample']]) {
        await engine.addLink(from!, to!, '', 'references', 'manual', undefined, undefined, { fromSourceId: 'default', toSourceId: 'default' });
      }
      const ranked = (a: ToolAnswer) => ({ error: a.error, entities: ((a.body?.entities ?? []) as Array<{ slug: string; inbound: number; possible_duplicates?: Array<{ slug: string }> }>)
        .map(e => ({ slug: e.slug, inbound: e.inbound, duplicates: (e.possible_duplicates ?? []).map(d => d.slug) })) });
      const local = ranked(await call(allow.engine, 'rank_entities', { types: ['person'] }, false, allow));
      const world = ranked(await call(allow.engine, 'rank_entities', { types: ['person'] }, true, allow));
      expect(local.error).toBeNull();
      expect(local.entities[0]).toEqual({ slug: 'people/alice-zebraexample', inbound: 3, duplicates: ['people/mayor-zebraexample', 'people/senator-zebraexample'] });
      expect(world).toEqual({ error: null, entities: [
        { slug: 'people/alice-zebraexample', inbound: 3, duplicates: ['people/senator-zebraexample'] },
        { slug: 'people/senator-zebraexample', inbound: 2, duplicates: ['people/alice-zebraexample'] },
      ] });
      if (allow.on) allow.raise();
      return { local, world };
    }));

  parityTest('listNameVariantCandidates matches probes case-insensitively, most hits first, then the shortest title',
    { methods: ['listNameVariantCandidates'] }, async (engine, backend) => {
      await seed(engine, backend);
      const read = (probes: string[], limit = 10) => engine.listNameVariantCandidates('default',
        { types: ['person', 'company'], slugPatterns: ['people/%', 'companies/%'], probes, limit })
        .then(rows => rows.map(r => ({ slug: r.slug, title: r.title, type: r.type, probe_hits: r.probe_hits })));
      const result = {
        both: await read(['%alice%', '%EXAMPLE%']),
        capped: await read(['%alice%', '%EXAMPLE%'], 2),
        quill: await read(['%quill%']),
        none: await read(['%nobody%']),
        frontmatter: (await engine.listNameVariantCandidates('default',
          { types: ['person'], slugPatterns: [], probes: ['%old%'], limit: 5 })).map(r => r.frontmatter),
      };
      expect(result.both).toEqual([
        { slug: 'people/alice-example', title: 'Alice Example', type: 'person', probe_hits: 2 },
        { slug: 'people/dr-alice-example', title: 'Dr Alice Example', type: 'person', probe_hits: 2 },
        { slug: 'people/old-alice', title: 'Old Alice', type: 'person', probe_hits: 1 },
        { slug: 'companies/example-co', title: 'Example Co', type: 'company', probe_hits: 1 },
        { slug: 'people/quill-example', title: 'Quill Example', type: 'person', probe_hits: 1 },
      ]);
      expect(result.capped.map(r => r.slug)).toEqual(['people/alice-example', 'people/dr-alice-example']);
      expect(result.frontmatter).toEqual([{ superseded_by: ' [[people/alice-example|Alice]] ' }]);
      return result;
    });

  parityTest('each name-variant row names its own page: title and type read back by slug, under both page policies',
    { methods: ['listNameVariantCandidates', 'listVisibleNameVariantCandidates', 'listNameVariantCardCandidates', 'readVisibleVariantPages', 'getPage'] },
    async (engine, backend) => {
      await seed(engine, backend);
      await engine.putPage('people/dr-hidden-example', { type: 'person', title: 'Dr Hidden Example', compiled_truth: 'Hidden.', frontmatter: { visibility: 'private' } } as never, { sourceId: 'default' });
      const q = { types: ['person', 'company'], slugPatterns: ['people/%', 'companies/%'], probes: ['%alice%', '%example%'], limit: 10 };
      const wanted = ['people/quill-example', 'people/dr-hidden-example', 'people/alice-example', 'people/dr-gone', 'people/quill-example'];
      const reads = {
        plain: await engine.listNameVariantCandidates('default', q),
        visible: await engine.listVisibleNameVariantCandidates('default', q, { excludePrivate: true }),
        card: await engine.listNameVariantCardCandidates('default', q),
        cardVisible: await engine.listNameVariantCardCandidates('default', q, { excludePrivate: true }),
        pages: await engine.readVisibleVariantPages('default', wanted),
        pagesVisible: await engine.readVisibleVariantPages('default', wanted, { excludePrivate: true }),
      };
      const out: Record<string, unknown> = {};
      for (const [name, rows] of Object.entries(reads)) {
        const own = await Promise.all(rows.map(async r => {
          const p = await engine.getPage(r.slug, { sourceId: 'default' });
          return { slug: r.slug, title: p?.title ?? null, type: p?.type ?? null };
        }));
        expect(rows.map(r => ({ slug: r.slug, title: r.title, type: r.type }))).toEqual(own);
        out[name] = rows.map(r => r.slug);
      }
      const all = ['people/alice-example', 'people/dr-alice-example', 'people/old-alice', 'companies/example-co', 'people/quill-example', 'people/dr-hidden-example'];
      expect(out).toEqual({
        plain: all, visible: all.filter(s => s !== 'people/dr-hidden-example'), card: all, cardVisible: all.filter(s => s !== 'people/dr-hidden-example'),
        pages: ['people/quill-example', 'people/dr-hidden-example', 'people/alice-example', 'people/quill-example'],
        pagesVisible: ['people/quill-example', 'people/alice-example', 'people/quill-example'],
      });
      return out;
    });
});

test('the Rust arm compares the other cases and stops exactly the allowed verb cases on their typed refusal', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-name-variants.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged })
    .toEqual({ compared: 3, refused: RUST_RAW_SQL_REFUSAL_ALLOWED.size, diverged: 0 });
  expect(RUST_RAW_SQL_REFUSAL_ALLOWED.size).toBe(3);
});
