/**
 * Part 7b 7.6 parity: the write-journal members (take horizons, the forecast journal's reads and the dream cycle's
 * journal reads) on every arm. Each case has a positive effect and a control, reached through the public BrainEngine
 * surface; setup that the public surface lacks (belief lifetimes and events, cached grades, journal rows) uses SQL
 * on the SQL arms and the native store on the Rust arm.
 *
 * Strict: a typed `engine_capability_missing` anywhere in a case is a failure, and the completion check below
 * proves every selected arm reached every member (an un-exported Rust adapter fails here, not as a skipped arm).
 */
import { afterAll, expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { parityArms, createSource, archiveSource } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { PredictionQuery, TakeHorizonRow } from '../../src/core/engine-members/part7b-76.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { BeliefEventInsertRow } from '../../src/core/engine-sql/belief-ledger.ts';
import { rejectionOf } from '../helpers/parity-rejections.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['readTakeClaim', 'upsertTakeHorizon', 'deleteTakeHorizon', 'listTakeHorizons', 'listHorizonScanRows',
  'readForecastPredictions', 'readPredictionLedgerEvents', 'readLatestTakeGrades',
  'readDreamDeferralReceipt', 'listLaterPersistenceRequests', 'listCommittedOutputRequests'] as const;
const onlyMember = process.env.PART7B_76_ONLY_MEMBER as typeof MEMBERS[number] | undefined;

/** The engine, with each member call recorded as reached on success and a typed refusal turned into a failure (transactions included). */
function strict(engine: BrainEngine, backend: string): BrainEngine {
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        if (prop === 'transaction' && typeof args[0] === 'function') {
          const run = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => run(wrap(tx)), ...args.slice(1)];
        }
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (!(result instanceof Promise)) return result;
        return result.then(done => { reached.add(`${backend}:${prop}`); return done; }, (error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${prop}: typed refusal is a parity failure`);
          throw error;
        });
      };
    },
  });
  return wrap(engine);
}

afterAll(() => {
  const expected = onlyMember ? [onlyMember] : MEMBERS;
  for (const backend of selected()) for (const member of expected) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true);
});

/**
 * The refusal reduced to the constraint or cast its message names and the SQLSTATE it carries exactly, or 'ok'. A panic-derived
 * `internal_error`, a typed refusal or a JavaScript runtime error fails the case, whatever its message says (test/helpers/parity-rejections.ts).
 */
async function refusal(run: () => Promise<unknown>, pattern: RegExp): Promise<string> {
  try { await run(); return 'ok'; } catch (error) {
    const { code } = rejectionOf(error);
    return `${pattern.exec(error instanceof Error ? error.message : String(error))?.[0] ?? `unmatched: ${error instanceof Error ? error.message : String(error)}`} [${code}]`;
  }
}
const SHA = 'a'.repeat(64);
const SHA2 = 'b'.repeat(64);
const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: 'body', timeline: '' });
const labelOf = (labels: Record<string, string>) => (id: number | string) => labels[String(id)] ?? `unlabelled:${id}`;
const native = (engine: BrainEngine, member: string) => (engine as unknown as RustEngine).openStore(member).brain;

parityTest('take horizons: set, replace, read, scan and clear one take, with a missing take and a bad basis refused', {
  methods: ['readTakeClaim', 'upsertTakeHorizon', 'deleteTakeHorizon', 'listTakeHorizons', 'listHorizonScanRows', 'putPage', 'addTakesBatch', 'softDeletePage', 'deleteTakesByIds'],
}, async (raw, backend) => {
  const e = strict(raw, backend);
  await createSource(raw, backend as never, 'other');
  const p1 = await e.putPage('notes/h1', note('h1'));
  const p2 = await e.putPage('notes/h2', { ...note('h2') }, { sourceId: 'other' });
  const p3 = await e.putPage('notes/h3', note('h3'));
  await e.addTakesBatch([
    { page_id: Number(p1.id), row_num: 1, claim: 'first claim by 2026', kind: 'bet', holder: 'world', since_date: '2024-01-01' },
    { page_id: Number(p1.id), row_num: 2, claim: 'second claim', kind: 'bet', holder: 'world' },
    { page_id: Number(p2.id), row_num: 1, claim: 'other source claim', kind: 'bet', holder: 'world' },
    { page_id: Number(p3.id), row_num: 1, claim: 'doomed claim', kind: 'bet', holder: 'world' },
  ]);
  const takes = [...await e.listTakes({ page_id: Number(p1.id) }), ...await e.listTakes({ page_id: Number(p2.id) }), ...await e.listTakes({ page_id: Number(p3.id) })];
  const idOf = (slug: string, row: number) => Number(takes.find(t => t.page_slug === slug && t.row_num === row)!.id);
  const [t1, t2, t3, t4] = [idOf('notes/h1', 1), idOf('notes/h1', 2), idOf('notes/h2', 1), idOf('notes/h3', 1)] as const;
  const label = labelOf({ [t1]: 'h1#1', [t2]: 'h1#2', [t3]: 'h2#1', [t4]: 'h3#1' });
  await e.softDeletePage('notes/h3');
  const view = (rows: TakeHorizonRow[]) => rows.sort((a, b) => a.take_id - b.take_id)
    .map(r => ({ ...r, take_id: label(r.take_id), set_at: typeof r.set_at === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(r.set_at) ? '<iso>' : r.set_at }));

  const claims = { present: await e.readTakeClaim(t1), missing: await e.readTakeClaim(999_999) };
  await e.upsertTakeHorizon({ takeId: t1, claimSha256: SHA, horizonDate: '2026-12-31', basis: 'owner' });
  await e.upsertTakeHorizon({ takeId: t3, claimSha256: SHA, horizonDate: '2027-03-31', basis: 'stated_relative' });
  const before = view(await e.listTakeHorizons(null));
  const one = view(await e.listTakeHorizons([t1]));
  const none = await e.listTakeHorizons([]);
  const firstSetAt = (await e.listTakeHorizons([t1]))[0]!.set_at;
  await e.upsertTakeHorizon({ takeId: t1, claimSha256: SHA2, horizonDate: '2025-06-30', basis: 'stated' });
  const replaced = (await e.listTakeHorizons([t1]))[0]!;
  const scanAll = (await e.listHorizonScanRows(null)).map(r => ({ ...r, id: label(r.id) }));
  const scanOther = (await e.listHorizonScanRows('other')).map(r => ({ ...r, id: label(r.id) }));
  const scanNone = await e.listHorizonScanRows('missing-source');
  const refusals = {
    missingTake: await refusal(() => e.upsertTakeHorizon({ takeId: 999_999, claimSha256: SHA, horizonDate: '2026-01-01', basis: 'owner' }), /take_horizons_take_id_fkey/),
    badBasis: await refusal(() => e.upsertTakeHorizon({ takeId: t2, claimSha256: SHA, horizonDate: '2026-01-01', basis: 'guess' as never }), /take_horizons_basis_check/),
  };
  const afterRefusals = (await e.listTakeHorizons(null)).length;
  const cleared = { first: await e.deleteTakeHorizon(t1), again: await e.deleteTakeHorizon(t1), never: await e.deleteTakeHorizon(t2) };
  await e.deleteTakesByIds([t3]);
  const afterDelete = view(await e.listTakeHorizons(null));

  expect(claims).toEqual({ present: 'first claim by 2026', missing: null });
  expect(before.map(r => r.take_id)).toEqual(['h1#1', 'h2#1']);
  expect(one).toEqual([{ take_id: 'h1#1', horizon_date: '2026-12-31', basis: 'owner', set_at: '<iso>', claim_sha256: SHA, claim: 'first claim by 2026' }]);
  expect(none).toEqual([]);
  expect({ date: replaced.horizon_date, basis: replaced.basis, sha: replaced.claim_sha256, advanced: replaced.set_at >= firstSetAt }).toEqual({ date: '2025-06-30', basis: 'stated', sha: SHA2, advanced: true });
  expect(scanAll.map(r => r.id)).toEqual(['h1#1', 'h1#2', 'h2#1']);
  expect(scanAll.find(r => r.id === 'h1#1')).toMatchObject({ basis: 'stated', horizon_date: '2025-06-30', claim_sha256: SHA2, since_date: '2024-01-01' });
  expect(scanAll.find(r => r.id === 'h1#2')).toMatchObject({ basis: null, horizon_date: null, claim_sha256: null });
  expect(scanOther.map(r => r.id)).toEqual(['h2#1']);
  expect(scanNone).toEqual([]);
  expect(refusals).toEqual({ missingTake: 'take_horizons_take_id_fkey [23503]', badBasis: 'take_horizons_basis_check [23514]' });
  expect(afterRefusals).toBe(2);
  expect(cleared).toEqual({ first: true, again: false, never: false });
  expect(afterDelete).toEqual([]);
  return { claims, before, one, none, replaced: { ...replaced, take_id: '<take>', set_at: '<iso>' }, scanAll, scanOther, scanNone, refusals, afterRefusals, cleared, afterDelete };
});

parityTest('take horizons: a calendar-impossible horizon date is refused by the date cast and stores nothing', {
  methods: ['upsertTakeHorizon', 'listTakeHorizons', 'putPage', 'addTakesBatch', 'listTakes'],
}, async (raw, backend) => {
  const e = strict(raw, backend);
  const page = await e.putPage('notes/bad-date', note('bad date'));
  await e.addTakesBatch([{ page_id: Number(page.id), row_num: 1, claim: 'a dated bet', kind: 'bet', holder: 'alice', since_date: '2024-01-01' }]);
  const [take] = await e.listTakes({ page_id: Number(page.id) });
  const badDate = await refusal(() => e.upsertTakeHorizon({ takeId: Number(take!.id), claimSha256: SHA, horizonDate: '2026-02-30', basis: 'owner' }), /date\/time field value out of range/);
  const stored = (await e.listTakeHorizons(null)).map(r => r.horizon_date);
  if (backend === 'postgres') {
    // Master's Postgres path never reaches the server's date check: postgres.js serializes a `date` parameter through
    // `new Date(text)`, which rolls 2026-02-30 over to 2026-03-02. That is master's behavior, kept byte for byte (the SQL
    // text and binds are pinned by test/part7b-76-master-sql-pin.test.ts); PGLite and the Rust store refuse as the date cast does.
    expect({ badDate, stored }).toEqual({ badDate: 'ok', stored: ['2026-03-02'] });
    return { badDate: 'date/time field value out of range [22008]', stored: [] };
  }
  return { badDate, stored };
});

parityTest('forecast predictions: the active non-fact takes of live pages, filtered by source, holders, page prefix and date, in source, slug and row order', {
  methods: ['readForecastPredictions', 'putPage', 'addTakesBatch', 'softDeletePage'],
}, async (raw, backend) => {
  const e = strict(raw, backend);
  await createSource(raw, backend as never, 'other');
  const a = await e.putPage('people/pred-a', note('a'));
  const b = await e.putPage('notes/pred-b', note('b'));
  const o = await e.putPage('people/pred-o', note('o'), { sourceId: 'other' });
  const gone = await e.putPage('people/pred-gone', note('gone'));
  await e.addTakesBatch([
    { page_id: Number(a.id), row_num: 1, claim: 'a1 bet', kind: 'bet', holder: 'alice', weight: 0.8, since_date: '2024-02-01' },
    { page_id: Number(a.id), row_num: 2, claim: 'a2 belief', kind: 'belief', holder: 'bob', since_date: '2024-06-01' },
    { page_id: Number(a.id), row_num: 3, claim: 'a3 fact', kind: 'fact', holder: 'alice' },
    { page_id: Number(a.id), row_num: 4, claim: 'a4 inactive', kind: 'bet', holder: 'alice', active: false },
    { page_id: Number(b.id), row_num: 1, claim: 'b1 bet', kind: 'bet', holder: 'alice', since_date: '2025-01-01' },
    { page_id: Number(b.id), row_num: 2, claim: 'b2 undated', kind: 'take', holder: 'world' },
    { page_id: Number(o.id), row_num: 1, claim: 'o1 bet', kind: 'bet', holder: 'bob', since_date: '2024-09-01' },
    { page_id: Number(gone.id), row_num: 1, claim: 'g1 bet', kind: 'bet', holder: 'alice' },
  ]);
  await e.softDeletePage('people/pred-gone');
  const none: PredictionQuery = { sourceIds: null, holders: null, about: null, since: null, until: null };
  const view = async (q: Partial<PredictionQuery>) =>
    (await e.readForecastPredictions({ ...none, ...q })).map(r => ({ claim: r.claim, source: r.source_id, slug: r.page_slug, row: r.row_num, kind: r.kind, holder: r.holder,
      weight: r.weight == null ? null : Number(r.weight), since: r.since_date, resolved: r.resolved_quality }));
  const answers = {
    all: await view({}),
    defaultOnly: await view({ sourceIds: ['default'] }),
    otherOnly: await view({ sourceIds: ['other'] }),
    noSources: await view({ sourceIds: [] }),
    alice: await view({ holders: ['alice'] }),
    mergedHolders: await view({ holders: ['bob', 'alice'] }),
    people: await view({ about: 'people/' }),
    since: await view({ since: '2024-06-01' }),
    until: await view({ until: '2024-06-01' }),
    window: await view({ since: '2024-02-01', until: '2024-09-01', holders: ['alice', 'bob'] }),
    nothing: await view({ holders: ['carol'] }),
  };
  const claims = (rows: Array<{ claim: string }>) => rows.map(r => r.claim);
  expect(claims(answers.all)).toEqual(['b1 bet', 'b2 undated', 'a1 bet', 'a2 belief', 'o1 bet']);
  expect(claims(answers.defaultOnly)).toEqual(['b1 bet', 'b2 undated', 'a1 bet', 'a2 belief']);
  expect(claims(answers.otherOnly)).toEqual(['o1 bet']);
  expect(answers.noSources).toEqual([]);
  expect(claims(answers.alice)).toEqual(['b1 bet', 'a1 bet']);
  expect(claims(answers.mergedHolders)).toEqual(['b1 bet', 'a1 bet', 'a2 belief', 'o1 bet']);
  expect(claims(answers.people)).toEqual(['a1 bet', 'a2 belief', 'o1 bet']);
  expect(claims(answers.since)).toEqual(['b1 bet', 'a2 belief', 'o1 bet']);
  expect(claims(answers.until)).toEqual(['a1 bet', 'a2 belief']);
  expect(claims(answers.window)).toEqual(['a1 bet', 'a2 belief', 'o1 bet']);
  expect(answers.nothing).toEqual([]);
  expect(answers.all.find(r => r.claim === 'a1 bet')).toMatchObject({ weight: 0.8, kind: 'bet', holder: 'alice', since: '2024-02-01' });
  return answers;
});

parityTest('forecast predictions: a holder list is one read in UTF-8 byte order, an empty list matches nothing, and resolved_at is a Date', {
  methods: ['readForecastPredictions', 'putPage', 'addTakesBatch', 'resolveTake'],
}, async (raw, backend) => {
  const e = strict(raw, backend);
  // U+FF01 is EF BC 81 in UTF-8 and U+1F600 is F0 9F 98 80, so bytes put the first first; UTF-16 units (FF01, D83D) put the second first.
  const wide = await e.putPage('people/\u{FF01}', note('wide'));
  const emoji = await e.putPage('people/\u{1F600}', note('emoji'));
  await e.addTakesBatch([
    { page_id: Number(emoji.id), row_num: 1, claim: 'emoji h1', kind: 'bet', holder: 'h1' },
    { page_id: Number(wide.id), row_num: 1, claim: 'wide h2', kind: 'bet', holder: 'h2' },
    { page_id: Number(wide.id), row_num: 2, claim: 'wide h1', kind: 'bet', holder: 'h1' },
    { page_id: Number(emoji.id), row_num: 2, claim: 'emoji h3', kind: 'bet', holder: 'h3' },
  ]);
  const before = Date.now();
  await e.resolveTake(Number(wide.id), 1, { quality: 'correct', resolvedBy: 'tester' });
  const after = Date.now();
  const none: PredictionQuery = { sourceIds: null, holders: null, about: null, since: null, until: null };
  const claims = async (q: Partial<PredictionQuery>) => (await e.readForecastPredictions({ ...none, ...q })).map(r => r.claim);
  const answers = {
    both: await claims({ holders: ['h1', 'h2'] }),
    reversed: await claims({ holders: ['h2', 'h1', 'h2'] }),
    empty: await claims({ holders: [] }),
    all: await claims({}),
  };
  expect(answers.both).toEqual(['wide h2', 'wide h1', 'emoji h1']);
  expect(answers.reversed).toEqual(answers.both);
  expect(answers.empty).toEqual([]);
  expect(answers.all).toEqual(['wide h2', 'wide h1', 'emoji h1', 'emoji h3']);
  const rows = await e.readForecastPredictions({ ...none, holders: ['h2'] });
  const resolved = rows.find(r => r.claim === 'wide h2')!;
  const open = (await e.readForecastPredictions({ ...none, holders: ['h1'] })).find(r => r.claim === 'wide h1')!;
  expect(resolved.resolved_at).toBeInstanceOf(Date);
  const at = (resolved.resolved_at as Date).getTime();
  expect(at).toBeGreaterThanOrEqual(before - 5000);
  expect(at).toBeLessThanOrEqual(after + 5000);
  expect(open.resolved_at).toBeNull();
  return { ...answers, resolvedIsDate: resolved.resolved_at instanceof Date, resolvedQuality: resolved.resolved_quality, resolvedBy: resolved.resolved_by, open: open.resolved_at };
});

parityTest('forecast predictions: takes of an archived source are left out, as master\'s source join does', {
  methods: ['readForecastPredictions', 'putPage', 'addTakesBatch'],
}, async (raw, backend) => {
  const e = strict(raw, backend);
  await createSource(raw, backend as never, 'shelved');
  const live = await e.putPage('people/pred-live', note('live'));
  const shelved = await e.putPage('people/pred-shelved', note('shelved'), { sourceId: 'shelved' });
  await e.addTakesBatch([
    { page_id: Number(live.id), row_num: 1, claim: 'live bet', kind: 'bet', holder: 'alice' },
    { page_id: Number(shelved.id), row_num: 1, claim: 'shelved bet', kind: 'bet', holder: 'alice' },
  ]);
  const none: PredictionQuery = { sourceIds: null, holders: null, about: null, since: null, until: null };
  const claims = async (q: Partial<PredictionQuery>) => (await e.readForecastPredictions({ ...none, ...q })).map(r => r.claim);
  const before = { all: await claims({}), shelved: await claims({ sourceIds: ['shelved'] }) };
  await archiveSource(raw, backend as never, 'shelved');
  const after = { all: await claims({}), shelved: await claims({ sourceIds: ['shelved'] }), named: await claims({ sourceIds: ['default', 'shelved'] }) };
  expect(before).toEqual({ all: ['live bet', 'shelved bet'], shelved: ['shelved bet'] });
  expect(after).toEqual({ all: ['live bet'], shelved: [], named: ['live bet'] });
  return { before, after };
});

parityTest('forecast predictions: excludePrivate leaves out the takes of a private page (the Rust store may stop on a typed refusal)', {
  methods: ['readForecastPredictions', 'putPage', 'addTakesBatch'],
}, async (e) => {
  const open = await e.putPage('people/pred-open', note('open'));
  const hidden = await e.putPage('people/pred-hidden', { ...note('hidden'), frontmatter: { visibility: 'private' } });
  await e.addTakesBatch([
    { page_id: Number(open.id), row_num: 1, claim: 'open bet', kind: 'bet', holder: 'alice' },
    { page_id: Number(hidden.id), row_num: 1, claim: 'hidden bet', kind: 'bet', holder: 'alice' },
  ]);
  const none: PredictionQuery = { sourceIds: null, holders: null, about: null, since: null, until: null };
  const claims = async (q: Partial<PredictionQuery>) => (await e.readForecastPredictions({ ...none, ...q })).map(r => r.claim);
  const out = { everything: await claims({}), excludePrivate: await claims({ excludePrivate: true }) };
  expect(out).toEqual({ everything: ['hidden bet', 'open bet'], excludePrivate: ['open bet'] });
  return out;
});

parityTest('prediction ledger events: take events and first publications of each listed page\'s open lifetime, by event id, without backfill or ended lifetimes', {
  methods: ['readPredictionLedgerEvents', 'readLedgerSource', 'putPage'],
}, async (raw, backend) => {
  const e = strict(raw, backend);
  const page = (slug: string) => e.putPage(slug, note(slug));
  const ledger = await e.readLedgerSource('default');
  const incarnation = ledger!.incarnation;
  const mint = async (slug: string, pageId: number) => {
    const lifetime = randomUUID();
    if (backend === 'rust') await native(raw, 'readPredictionLedgerEvents').mintBeliefLifetime({ lifetime, sourceId: 'default', incarnation, slug, pageId });
    else await raw.executeRaw('INSERT INTO belief_page_lifetimes (page_lifetime, source_id, source_incarnation, slug, page_id) VALUES ($1::uuid, $2, $3::uuid, $4, $5)', [lifetime, 'default', incarnation, slug, pageId]);
    return lifetime;
  };
  let ord = 0;
  const event = (lifetime: string, slug: string, subject_kind: string, event_type: string, subject_key: string, extra: Partial<BeliefEventInsertRow> = {}): BeliefEventInsertRow => ({
    event_key: randomUUID().replaceAll('-', ''), source_id: 'default', source_incarnation: incarnation, page_lifetime: lifetime, slug, subject_kind, subject_key, event_type,
    origin: 'live', trust_tier: 'unknown', writer_tier: null, tier_basis: 'unknown', visibility: 'world', publication_id: randomUUID(), ord: ord++, source_time: null,
    valid_from: null, valid_until: null, value: '{}', value_hash: null, prior_hash: null, state_hash: 'fixture', cause: '{}', claim_fp: null, purged: false, redacted_fields: null, ...extra,
  });
  const f1 = await page('notes/led-1');
  const f2 = await page('notes/led-2');
  const f3 = await page('notes/led-3');
  const l1 = await mint('notes/led-1', Number(f1.id));
  const l2 = await mint('notes/led-2', Number(f2.id));
  const l3 = await mint('notes/led-3', Number(f3.id));
  const ended = await mint('notes/led-ended', Number(f3.id));
  const rows = [
    event(l1, 'notes/led-1', 'page', 'page.published', '["page"]'),
    event(l1, 'notes/led-1', 'take', 'take.asserted', '["take","t",1]'),
    event(l1, 'notes/led-1', 'take', 'take.transferred', '["take","t",2]'),
    event(l1, 'notes/led-1', 'take', 'take.asserted', '["take","t",3]', { origin: 'backfill' }),
    event(l1, 'notes/led-1', 'page', 'page.published', '["page"]', { value: '{"revision_before":"r1"}' }),
    event(l1, 'notes/led-1', 'fact', 'fact.asserted', '["fact","f",1]'),
    event(l2, 'notes/led-2', 'take', 'take.asserted', '["take","t",4]'),
    event(l3, 'notes/led-3', 'take', 'take.asserted', '["take","t",5]'),
    event(ended, 'notes/led-ended', 'take', 'take.asserted', '["take","t",6]'),
  ];
  const inserted = backend === 'rust' ? await native(raw, 'readPredictionLedgerEvents').insertBeliefEvents(rows) : await raw.insertBeliefEvents(rows);
  expect(inserted).toBe(rows.length);
  if (backend === 'rust') await native(raw, 'readPredictionLedgerEvents').endBeliefLifetime(ended); else await raw.endBeliefLifetime(ended); // not served on Rust yet: setup only
  const view = async (sources: string[], slugs: string[]) => (await e.readPredictionLedgerEvents(sources, slugs))
    .map(r => ({ slug: r.slug, source: r.source_id, type: r.event_type, key: r.subject_key, at: r.at instanceof Date && Number.isFinite(r.at.getTime()) ? '<time>' : `not a Date: ${typeof r.at}` }));
  const answers = {
    both: await view(['default'], ['notes/led-1', 'notes/led-2']),
    all: await view(['default'], ['notes/led-1', 'notes/led-2', 'notes/led-3', 'notes/led-ended']),
    otherSource: await view(['other'], ['notes/led-1']),
    noSlugs: await view(['default'], []),
  };
  expect(answers.both.map(r => `${r.slug}:${r.type}:${r.key}`)).toEqual([
    'notes/led-1:page.published:["page"]', 'notes/led-1:take.asserted:["take","t",1]', 'notes/led-1:take.transferred:["take","t",2]', 'notes/led-2:take.asserted:["take","t",4]']);
  expect(answers.all.map(r => r.slug)).toEqual(['notes/led-1', 'notes/led-1', 'notes/led-1', 'notes/led-2', 'notes/led-3']);
  expect(answers.otherSource).toEqual([]);
  expect(answers.noSlugs).toEqual([]);
  return answers;
});

parityTest('latest take grades: the newest verdict of each listed take, with none for an ungraded take, even after its take is gone', {
  methods: ['readLatestTakeGrades', 'putPage', 'addTakesBatch', 'deleteTakesByIds'],
}, async (raw, backend) => {
  const e = strict(raw, backend);
  const p = await e.putPage('notes/grades', note('grades'));
  await e.addTakesBatch([1, 2, 3].map(row => ({ page_id: Number(p.id), row_num: row, claim: `claim ${row}`, kind: 'bet' as const, holder: 'world' })));
  const ids = (await e.listTakes({ page_id: Number(p.id) })).sort((a, b) => a.row_num - b.row_num).map(t => Number(t.id));
  const label = labelOf(Object.fromEntries(ids.map((id, i) => [id, `claim ${i + 1}`])));
  const grade = async (takeId: number, signature: string, verdict: string, confidence: number, gradedAt: string, applied = false) => {
    if (backend === 'rust') await native(raw, 'readLatestTakeGrades').insertTakeGrade({ takeId, promptVersion: 'v1', judgeModelId: 'judge', evidenceSignature: signature, verdict, confidence, applied, gradedAt });
    else await raw.executeRaw('INSERT INTO take_grade_cache (take_id, prompt_version, judge_model_id, evidence_signature, verdict, confidence, applied, graded_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)',
      [takeId, 'v1', 'judge', signature, verdict, confidence, applied, gradedAt]);
  };
  await grade(ids[0]!, 'old', 'partial', 0.5, '2026-01-01T00:00:00Z');
  await grade(ids[0]!, 'new', 'correct', 0.97, '2026-02-01T00:00:00Z', true);
  await grade(ids[1]!, 'only', 'incorrect', 0.25, '2026-01-15T00:00:00Z');
  const view = async (takeIds: number[]) => (await e.readLatestTakeGrades(takeIds)).map(g => ({ take: label(g.take_id), verdict: g.verdict, confidence: Number(g.confidence), applied: g.applied,
    judge: g.judge_model_id, prompt: g.prompt_version, at: new Date(g.graded_at).toISOString() }));
  const answers = { all: await view(ids), first: await view([ids[0]!]), ungraded: await view([ids[2]!]), none: await view([]), unknown: await view([999_999]), mixed: await view([ids[2]!, ids[1]!, ids[1]!]) };
  await e.deleteTakesByIds([ids[1]!]);
  const afterDelete = await view([ids[1]!]);
  expect(answers.all).toEqual([
    { take: 'claim 1', verdict: 'correct', confidence: 0.97, applied: true, judge: 'judge', prompt: 'v1', at: '2026-02-01T00:00:00.000Z' },
    { take: 'claim 2', verdict: 'incorrect', confidence: 0.25, applied: false, judge: 'judge', prompt: 'v1', at: '2026-01-15T00:00:00.000Z' },
  ]);
  expect(answers.first.map(g => g.take)).toEqual(['claim 1']);
  expect([answers.ungraded, answers.none, answers.unknown]).toEqual([[], [], []]);
  expect(answers.mixed.map(g => g.take)).toEqual(['claim 2']);
  expect(afterDelete.map(g => g.verdict)).toEqual(['incorrect']); // a verdict outlives its take: no take or page join
  return { ...answers, afterDelete: afterDelete.map(g => g.verdict) };
});

const JOURNAL_KEYS = ['principal:local_cli:p7b76-writer', 'brain'];
const TOKEN = 'c0000000-0000-4000-8000-0000000007b6';
parityTest('dream journal reads: a deferral receipt by journal id, the later requests on a page, and the committed put_page rows of request ids', {
  methods: ['readDreamDeferralReceipt', 'listLaterPersistenceRequests', 'listCommittedOutputRequests'],
}, async (raw, backend) => {
  const e = strict(raw, backend);
  const store = backend === 'rust' ? native(raw, 'listLaterPersistenceRequests') : null;
  const driver: any = store ?? raw;
  const incarnation = (store ? await store.readSourceState('default') : await raw.readSourceMembership('default'))!.incarnation;
  const journal = async (requestId: string, operation: string, slug: string, commit?: unknown) => {
    await driver.lockPersistenceCounters(JOURNAL_KEYS);
    const row = await driver.insertWriteRequest({
      principalKind: 'local_cli', principalId: 'p7b76-writer', requestId, operation, sourceId: 'default', sourceIncarnation: incarnation, pageId: null, slug,
      worktreeId: null, topologyGeneration: null, digest: 'd'.repeat(64), intent: { kind: operation, slug }, authority: { scopes: ['write'] },
      intentBytes: 100, terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: 'parity', admitterHostId: null, counterKeys: JOURNAL_KEYS,
      clientRequestId: null, state: 'queued', deferredRefreshId: null,
    });
    if (commit !== undefined) {
      if (store) await store.stampWriteClaim({ id: row.id, token: TOKEN, leaseMs: 60_000, phaseJson: JSON.stringify({ phase: 'parity' }) });
      else await driver.stampWriteClaim(row.id, TOKEN, 60_000, JSON.stringify({ phase: 'parity' }));
      await driver.completeWriteRow({ id: row.id, state: 'committed', outcome: commit, errorCode: null, errorMessage: null, consumerVersion: 'parity', consumerHostId: null,
        errorDetail: null, resultBytes: 1200, counterKeys: JOURNAL_KEYS, intentBytes: 100, retainedBytes: 1500, terminalReservation: 4096, probePurges: false });
    }
    return row as { id: string; sequence: string | number; request_id: string };
  };
  const ids = ['b0000000-0000-4000-8000-0000007b6001', 'b0000000-0000-4000-8000-0000007b6002', 'b0000000-0000-4000-8000-0000007b6003', 'b0000000-0000-4000-8000-0000007b6004'] as const;
  const first = await journal(ids[0], 'put_page', 'notes/dream-out', { revision: 'r1' });
  const queued = await journal(ids[1], 'add_timeline_entry', 'notes/dream-out');
  const later = await journal(ids[2], 'put_page', 'notes/dream-out', { revision: 'r2' });
  const elsewhere = await journal(ids[3], 'put_page', 'notes/dream-else', { revision: 'r3' });
  const shape = (rows: Array<{ request_id: string; state: string; operation: string; slug: string }>) => rows.map(r => ({ request: r.request_id, state: r.state, operation: r.operation, slug: r.slug }));
  const laterRows = await e.listLaterPersistenceRequests('default', incarnation, 'notes/dream-out', first.sequence);
  const laterAfterQueued = await e.listLaterPersistenceRequests('default', incarnation, 'notes/dream-out', String(queued.sequence));
  const otherIncarnation = await e.listLaterPersistenceRequests('default', randomUUID(), 'notes/dream-out', 0);
  const committed = await e.listCommittedOutputRequests([ids[0], ids[1], ids[2], ids[3], ids[0].toUpperCase()], 'default', incarnation);
  const committedElsewhere = await e.listCommittedOutputRequests([...ids], 'other', incarnation);
  const receipt = await e.readDreamDeferralReceipt(first.id);
  const queuedReceipt = await e.readDreamDeferralReceipt(queued.id);
  const missing = await e.readDreamDeferralReceipt(randomUUID());
  const badId = await refusal(() => e.readDreamDeferralReceipt('not-a-uuid'), /invalid input syntax for type uuid: "not-a-uuid"/);
  const answers = {
    later: shape(laterRows), laterAfterQueued: shape(laterAfterQueued), otherIncarnation: otherIncarnation.length,
    committed: committed.map(c => ({ request: c.request.request_id, state: c.request.state, operation: c.request.operation, slug: c.request.slug, revision: (c.request.outcome as { revision?: string } | null)?.revision })),
    committedElsewhere: committedElsewhere.length, receipt, queuedReceipt, missing, badId,
  };
  expect(answers.later).toEqual([
    { request: ids[1], state: 'queued', operation: 'add_timeline_entry', slug: 'notes/dream-out' },
    { request: ids[2], state: 'committed', operation: 'put_page', slug: 'notes/dream-out' },
  ]);
  expect(answers.laterAfterQueued.map(r => r.request)).toEqual([ids[2]]);
  expect(answers.otherIncarnation).toBe(0);
  expect(answers.committed.map(c => c.request)).toEqual([ids[3], ids[2], ids[0]]);
  expect(answers.committed.every(c => c.state === 'committed' && c.operation === 'put_page')).toBe(true);
  expect(answers.committedElsewhere).toBe(0);
  expect(answers.receipt).toEqual({ state: 'committed', error_code: null, error_message: null });
  expect(answers.queuedReceipt).toEqual({ state: 'queued', error_code: null, error_message: null });
  expect(answers.missing).toBeNull();
  expect(answers.badId).toBe('invalid input syntax for type uuid: "not-a-uuid" [22P02]');
  void elsewhere;
  return answers;
});
