/**
 * BrainEngine parity: the derived-link publication options `lineGrammar`, `wanted` and `temporalBody`, and the
 * temporal evidence every publication writes (assertion tense, dated transitions, relationship state).
 *
 *  - Contract: replaceDerivedLinks and replaceDerivedLinksBatch publish an origin's links, its wanted rows and its
 *    temporal evidence in one transaction (src/core/derived-links.ts). The links read back the same on every arm,
 *    plain and under a temporal read policy (getLinks, getBacklinks), and so do the wanted pages.
 *  - Regression: the Rust store refused `lineGrammar`, `wanted` and `temporalBody` with a typed refusal, so a
 *    `gbrain import` on a Rust brain stopped at the link pass, and wrote no temporal evidence for any publication.
 *  - Seam: none; each case runs on every arm and the Rust arm must equal PGLite with no refusal (the pin below).
 */
import { expect, test } from 'bun:test';
import type { BrainEngine, LinkBatchInput } from '../../src/core/engine.ts';
import { DerivedLinkSettingsChangedError } from '../../src/core/derived-links.ts';
import { readLineGrammarSettings } from '../../src/core/line-grammar.ts';
import { temporalBodyOf } from '../../src/core/link-temporal-apply.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'people/alice-example';
const ACME = 'companies/acme-example';
const WIDGET = 'companies/widget-co';

async function fixture(engine: BrainEngine, body: string) {
  await engine.putPage(ACME, { type: 'company', title: 'Acme', compiled_truth: 'A company.', timeline: '' });
  await engine.putPage(WIDGET, { type: 'company', title: 'Widget', compiled_truth: 'Another company.', timeline: '' });
  await engine.putPage(ALICE, { type: 'person', title: 'Alice', compiled_truth: body, timeline: '' });
  const snapshot = (await engine.readPageSnapshot(ALICE, { sourceId: 'default' }))!;
  const origin = { slug: ALICE, sourceId: 'default', expectedRevision: snapshot.revision, sourceIncarnation: snapshot.sourceIncarnation };
  const link = (to: string): LinkBatchInput => ({ from_slug: ALICE, to_slug: to, link_type: 'works_at', link_source: 'markdown',
    from_source_id: 'default', to_source_id: 'default', context: '' });
  return { origin, links: [link(ACME), link(WIDGET)] };
}

/**
 * What the links read back as: plain, and under each temporal policy a caller can ask for. A temporal read also shows
 * each row's relationship annotation (status, stints, first start; the recording clock differs per arm, so only whether
 * the relationship is retired).
 */
async function readBack(engine: BrainEngine) {
  type Row = { from_slug: string; to_slug: string; link_type: string; link_source?: string | null };
  const temporalOf = (r: Row) => {
    const a = r as Row & { status?: unknown; stints?: unknown; first_start?: unknown; retired_at?: unknown };
    return 'status' in a ? `:${String(a.status)}:${JSON.stringify(a.stints ?? null)}:${String(a.first_start ?? null)}:${a.retired_at ? 'retired' : ''}` : '';
  };
  const shape = (rows: Row[]) =>
    rows.map(r => `${r.from_slug}>${r.to_slug}:${r.link_type}:${r.link_source ?? ''}${temporalOf(r)}`).sort();
  return {
    links: shape(await engine.getLinks(ALICE)),
    live: shape(await engine.getLinks(ALICE, { temporal: { status: 'live', asOf: '2026-01-01' } })),
    ended: shape(await engine.getLinks(ALICE, { temporal: { status: 'ended', asOf: '2026-01-01' } })),
    in2022: shape(await engine.getLinks(ALICE, { temporal: { asOf: '2022-01-01' } })),
    backlinks: shape(await engine.getBacklinks(ACME, { temporal: { status: 'all' } })),
    acmeLive: shape(await engine.getBacklinks(ACME, { temporal: { status: 'live', asOf: '2026-01-01' } })),
  };
}

const TIMELINE = [
  'Alice works at [Acme](../companies/acme-example) and [Widget](../companies/widget-co).',
  '',
  '- **2019-02-01** | linkedin — Joined [Acme](../companies/acme-example) as CTO',
  '- **2025-03-01** | linkedin — Left [Acme](../companies/acme-example) to join [Widget](../companies/widget-co)',
].join('\n');

parityTest('a publication with no options writes the temporal evidence of the origin body', { methods: ['replaceDerivedLinks'] },
  async (engine) => {
    const f = await fixture(engine, TIMELINE);
    const written = await engine.replaceDerivedLinks(f.origin, f.links);
    return { written, ...(await readBack(engine)) };
  });

parityTest('lineGrammar: the prepared settings range the links when the generation still matches', { methods: ['replaceDerivedLinks'] },
  async (engine) => {
    const f = await fixture(engine, '- works_at @effective[2021-03,2024-06) [[companies/acme-example]]\n- works_at @effective[2024-06,) [[companies/widget-co]]');
    const lineGrammar = await readLineGrammarSettings(engine);
    const written = await engine.replaceDerivedLinks(f.origin, f.links, { lineGrammar });
    return { written, ...(await readBack(engine)) };
  });

parityTest('lineGrammar: a moved generation refuses and writes nothing', { methods: ['replaceDerivedLinks'] }, async (engine) => {
  const f = await fixture(engine, TIMELINE);
  const lineGrammar = { ...(await readLineGrammarSettings(engine)), generation: '2001-01-01T00:00:00.000Z' };
  const error = await engine.replaceDerivedLinks(f.origin, f.links, { lineGrammar }).then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(DerivedLinkSettingsChangedError);
  return { error: (error as Error).message, ...(await readBack(engine)) };
});

parityTest('lineGrammar: ranges off in the prepared settings store no inline transitions', { methods: ['replaceDerivedLinks'] },
  async (engine) => {
    const f = await fixture(engine, '- works_at @effective[2021-03,2024-06) [[companies/acme-example]]');
    const lineGrammar = { ...(await readLineGrammarSettings(engine)), effectiveRanges: false };
    const written = await engine.replaceDerivedLinks(f.origin, f.links, { lineGrammar });
    return { written, ...(await readBack(engine)) };
  });

parityTest('temporalBody: the evidence comes from the prepared body, not the stored one', { methods: ['replaceDerivedLinks'] },
  async (engine) => {
    const f = await fixture(engine, 'Alice works at [Acme](../companies/acme-example) and [Widget](../companies/widget-co).');
    const written = await engine.replaceDerivedLinks(f.origin, f.links, { temporalBody: temporalBodyOf({ compiled_truth: TIMELINE }) });
    return { written, ...(await readBack(engine)) };
  });

parityTest('wanted: the origin\'s unresolved references are replaced with its links', { methods: ['replaceDerivedLinks', 'listWantedPages'] },
  async (engine) => {
    const f = await fixture(engine, TIMELINE);
    const readAt = await engine.readDatabaseClock();
    const rows = [
      { producer: 'body' as const, ref_kind: 'slug' as const, target_source_id: 'default', target_ref: 'companies/missing-co', link_type: 'works_at', context: 'joined' },
      { producer: 'body' as const, ref_kind: 'name' as const, target_source_id: 'default', target_ref: 'bob-example', link_type: '', context: 'met' },
      { producer: 'frontmatter' as const, ref_kind: 'slug' as const, target_source_id: 'default', target_ref: 'people/carol-example', link_type: '', context: '' },
      { producer: 'body' as const, ref_kind: 'slug' as const, target_source_id: 'default', target_ref: 'Not A Slug!', link_type: '', context: '' },
      { producer: 'body' as const, ref_kind: 'slug' as const, target_source_id: 'no-such-source', target_ref: 'x/y', link_type: '', context: '' },
    ];
    const written = await engine.replaceDerivedLinks(f.origin, f.links, { wanted: { producers: ['body'], rows, readAt } });
    const wanted = await engine.listWantedPages({ limit: 10, offset: 0 });
    const replaced = await engine.replaceDerivedLinks(f.origin, f.links, { wanted: { producers: ['body'], rows: rows.slice(0, 1), readAt } });
    const after = await engine.listWantedPages({ limit: 10, offset: 0 });
    const strip = (page: typeof wanted) => ({ total: page.total, rows: page.rows.map(({ first_seen: _f, last_checked: _l, ...rest }) => rest) });
    return { written, replaced, wanted: strip(wanted), after: strip(after), ...(await readBack(engine)) };
  });

parityTest('wanted: a name row with no readAt refuses and writes nothing', { methods: ['replaceDerivedLinks', 'listWantedPages'] },
  async (engine) => {
    const f = await fixture(engine, TIMELINE);
    const rows = [{ producer: 'body' as const, ref_kind: 'name' as const, target_source_id: 'default', target_ref: 'bob-example', link_type: '', context: '' }];
    const error = await engine.replaceDerivedLinks(f.origin, f.links, { wanted: { producers: ['body'], rows } }).then(() => null, (e: unknown) => e);
    return { error: (error as Error | null)?.message ?? null, wanted: (await engine.listWantedPages({ limit: 10, offset: 0 })).total, ...(await readBack(engine)) };
  });

parityTest('batch: every option on every origin, in one transaction', { methods: ['replaceDerivedLinksBatch', 'listWantedPages'] },
  async (engine) => {
    const f = await fixture(engine, 'Alice works at [Acme](../companies/acme-example).');
    await engine.putPage('people/bob-example', { type: 'person', title: 'Bob', compiled_truth: 'Bob previously worked at [Acme](../companies/acme-example).', timeline: '' });
    const bob = (await engine.readPageSnapshot('people/bob-example', { sourceId: 'default' }))!;
    const lineGrammar = await readLineGrammarSettings(engine);
    const readAt = await engine.readDatabaseClock();
    const written = await engine.replaceDerivedLinksBatch([
      { origin: f.origin, links: f.links, opts: { lineGrammar, temporalBody: temporalBodyOf({ compiled_truth: TIMELINE }),
        wanted: { producers: ['body'], readAt, rows: [{ producer: 'body', ref_kind: 'name', target_source_id: 'default', target_ref: 'dana-example', link_type: '', context: '' }] } } },
      { origin: { slug: 'people/bob-example', sourceId: 'default', expectedRevision: bob.revision, sourceIncarnation: bob.sourceIncarnation },
        links: [{ from_slug: 'people/bob-example', to_slug: ACME, link_type: 'works_at', link_source: 'markdown', from_source_id: 'default', to_source_id: 'default', context: '' }],
        opts: { lineGrammar } },
    ]);
    const wanted = await engine.listWantedPages({ limit: 10, offset: 0 });
    const bobLinks = await engine.getLinks('people/bob-example', { temporal: { status: 'ended', asOf: '2026-01-01' } });
    return { written, wanted: wanted.rows.map(r => r.target), bobEnded: bobLinks.map(l => l.to_slug), ...(await readBack(engine)) };
  });

parityTest('batch: a moved generation on one origin refuses the whole batch', { methods: ['replaceDerivedLinksBatch'] }, async (engine) => {
  const f = await fixture(engine, TIMELINE);
  const lineGrammar = await readLineGrammarSettings(engine);
  const error = await engine.replaceDerivedLinksBatch([
    { origin: f.origin, links: f.links },
    { origin: f.origin, links: f.links, opts: { lineGrammar: { ...lineGrammar, generation: '2001-01-01T00:00:00.000Z' } } },
  ]).then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(DerivedLinkSettingsChangedError);
  return { error: (error as Error).message, ...(await readBack(engine)) };
});

parityTest('a caller-read origin snapshot publishes inside the caller\'s transaction', { methods: ['replaceDerivedLinks'] }, async (engine) => {
  const f = await fixture(engine, TIMELINE);
  const written = await engine.transaction(async (tx) => {
    const snapshot = await tx.readPageSnapshot(ALICE, { sourceId: 'default' });
    return tx.replaceDerivedLinks({ ...f.origin, snapshot }, f.links);
  });
  return { written, ...(await readBack(engine)) };
});

/**
 * An origin with an empty sourceId names no page: the SQL page guard refuses it before any statement, so no source loses
 * links. The Rust store once read the empty source as "every source", found the default page with the same slug and
 * deleted its links.
 */
const refusal = (e: unknown) => `${(e as Error).name}: ${(e as Error).message}`;

parityTest('an origin with an empty sourceId is refused and every source keeps its links', { methods: ['replaceDerivedLinks'] },
  async (engine) => {
    const f = await fixture(engine, TIMELINE);
    const written = await engine.replaceDerivedLinks(f.origin, f.links);
    const before = await readBack(engine);
    const error = await engine.replaceDerivedLinks({ ...f.origin, sourceId: '' }, []).then(() => 'published', refusal);
    return { written, error, before, after: await readBack(engine) };
  });

parityTest('batch: an origin with an empty sourceId refuses the whole batch and every source keeps its links',
  { methods: ['replaceDerivedLinksBatch'] }, async (engine) => {
    const f = await fixture(engine, TIMELINE);
    const written = await engine.replaceDerivedLinks(f.origin, f.links);
    const before = await readBack(engine);
    const error = await engine.replaceDerivedLinksBatch([
      { origin: f.origin, links: f.links },
      { origin: { ...f.origin, sourceId: '' }, links: [] },
    ]).then(() => 'published', refusal);
    return { written, error, before, after: await readBack(engine) };
  });

// The Rust store serves every option: a typed refusal in any case fails here.
test('the Rust arm compares every derived-link option case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/derived-link-options.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 12, refused: 0, diverged: 0 });
});
