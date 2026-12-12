/**
 * Contract: the edge-contradictions phase's own reads and writes of `link_edge_proposals` answer the same on every engine.
 * The candidate read lists the live state relationships of a subject with two or more targets of one type in byte order and
 * honours the subject cut and the re-derivation cutoff; a proposal is recorded once and an error row is replaced only while it
 * is an error; the proposal reads (the row, its hash, its evidence, the known-proposal list with its 24-hour flag, the source
 * id) answer a missing id with null; the status writes (stale, set, reject-open, undone, reverted) change only the rows they
 * name; a closure lands only once the dream transition exists; the link contexts are the first three distinct non-empty ones
 * in byte order; and the last prompt version is the most recent persisted run's.
 */
import { createHash } from 'node:crypto';
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { applyEdgeProposal, dreamClosureLine } from '../../src/core/cycle/edge-contradictions.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'people/alice-example';
const BOB = 'people/bob-example';
const ACME = 'companies/acme-example';
const WIDGET = 'companies/widget-co';
const today = () => new Date().toISOString().slice(0, 10);

const page = (title: string, type: string, compiled_truth = `About ${title}.`, timeline = '') => ({ type: type as never, title, compiled_truth, timeline, frontmatter: {} });

const EMPLOYER_BODY = 'works at [Acme](../companies/acme-example) and at [Widget](../companies/widget-co).';
const EMPLOYER_TIMELINE = [
  '- **2019-02-01** | test — joined [Acme](../companies/acme-example)',
  '- **2024-05-01** | test — joined [Widget](../companies/widget-co)',
].join('\n');

/**
 * Acme and Widget, then each named person with two dated works_at employers, published as derived links with the page's own
 * dated evidence. Auto-link stays off: the phase writes the closure line through put_page, and the links the extractor would
 * derive from it are not what these members read.
 */
async function seed(engine: BrainEngine, people: string[] = [ALICE], dated = true): Promise<void> {
  await engine.setConfig('auto_link', 'false');
  await engine.putPage(ACME, page('Acme', 'company'));
  await engine.putPage(WIDGET, page('Widget', 'company'));
  for (const slug of people) {
    await engine.putPage(slug, page(slug.split('/')[1]!, 'person', `${slug} ${EMPLOYER_BODY}`, dated ? EMPLOYER_TIMELINE : ''));
    const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
    const link = (to: string, context: string) => ({ from_slug: slug, to_slug: to, link_type: 'works_at', context, link_source: 'markdown',
      from_source_id: 'default', to_source_id: 'default' });
    await engine.replaceDerivedLinks({ slug, sourceId: 'default', expectedRevision: snapshot.revision, sourceIncarnation: snapshot.sourceIncarnation },
      [link(ACME, 'works at Acme'), link(WIDGET, 'works at Widget')]);
    if (!dated) continue;
    // The dated starts, as a user records them: each relationship now holds from its date.
    await engine.writeManualLinkTransitions({ from: slug, to: ACME, linkType: 'works_at', sourceId: 'default' }, [{ kind: 'start', occurred_on: '2019-02-01' }]);
    await engine.writeManualLinkTransitions({ from: slug, to: WIDGET, linkType: 'works_at', sourceId: 'default' }, [{ kind: 'start', occurred_on: '2024-05-01' }]);
  }
}

async function idOf(engine: BrainEngine, slug: string): Promise<number> {
  const id = await engine.readPageIdInSource(slug, 'default');
  expect(id).not.toBeNull();
  return Number(id);
}

async function query(_engine: BrainEngine, over: { maxSubjects?: number; pendingCutoff?: string | null } = {}) {
  // The person-like types are a fixed input: the pack resolver reads the brain's config through raw SQL, which is not what this member does.
  return { today: today(), maxSubjects: over.maxSubjects ?? 10, pendingCutoff: over.pendingCutoff ?? null, personFilter: { types: ['person'], per_source: [] } };
}

describe('engine parity: edge-contradictions candidates', () => {
  parityTest('the candidate read lists each subject\'s state relationships in byte order and honours the subject cut and the cutoff', {
    methods: ['putPage', 'readPageSnapshot', 'replaceDerivedLinks', 'listEdgeContradictionCandidates'],
  }, async engine => {
    // Undated: the candidates then order by target slug. The SQL engines date a derived relationship from the page's timeline lines and the Rust store does not, so a dated read is not compared here.
    await seed(engine, [ALICE, BOB], false);
    const view = (rows: Awaited<ReturnType<BrainEngine['listEdgeContradictionCandidates']>>) => rows.map(r => ({
      subject: r.subject_slug, target: r.target_slug, link_type: r.link_type, source_id: r.source_id,
      last_start: r.last_start instanceof Date ? r.last_start.toISOString() : r.last_start, recorded: r.recorded_at instanceof Date,
      hash: typeof r.evidence_hash === 'string' && r.evidence_hash.length > 0, ranges: r.valid_ranges,
    }));
    const all = view(await engine.listEdgeContradictionCandidates(await query(engine)));
    expect(all.map(r => `${r.subject}>${r.target}`)).toEqual([
      `${ALICE}>${ACME}`, `${ALICE}>${WIDGET}`, `${BOB}>${ACME}`, `${BOB}>${WIDGET}`,
    ]);
    const cut = view(await engine.listEdgeContradictionCandidates(await query(engine, { maxSubjects: 1 })));
    expect(new Set(cut.map(r => r.subject)).size).toBe(1);
    const none = await engine.listEdgeContradictionCandidates(await query(engine, { pendingCutoff: '2999-01-01T00:00:00.000Z' }));
    expect(none).toEqual([]);
    return { all, cut, none: none.length };
  });
});

describe('engine parity: edge proposals', () => {
  parityTest('a proposal records once, an error row is replaced only while it is an error, and each read answers null for a missing id', {
    methods: ['putPage', 'readPageIdInSource', 'setConfig', 'recordEdgeProposal', 'readEdgeProposal', 'readEdgeProposalHash', 'readEdgeProposalEvidence',
      'readEdgeProposalSourceId', 'listKnownEdgeProposals', 'edgeClosureLanded', 'readPageSnapshot', 'replaceDerivedLinks', 'writeManualLinkTransitions'],
  }, async engine => {
    await seed(engine);
    const [alice, acme, widget] = [await idOf(engine, ALICE), await idOf(engine, ACME), await idOf(engine, WIDGET)];
    const base = { sourceId: 'default', fromPageId: alice, aToPageId: acme, bToPageId: widget, linkType: 'works_at', evidenceHash: 'evidence-1',
      status: 'error', endingToPageId: null as number | null, closeDate: null as string | null, bornClosed: false, model: 'judge-m0',
      confidence: null as number | null, generatedLine: null as string | null, detail: 'attempt 1' as string | null };
    const first = await engine.recordEdgeProposal(base);
    expect(first).not.toBeNull();
    // An error row is replaced by the next record of the same evidence, keeping its id.
    const replaced = await engine.recordEdgeProposal({ ...base, status: 'proposed', endingToPageId: acme, closeDate: '2024-05-01', model: 'judge-m1',
      confidence: 0.9, generatedLine: `Ended works_at [[${ACME}]]`, detail: null });
    expect(replaced).toBe(first);
    // A row that is no error stands: the record answers null and changes nothing.
    const standing = await engine.recordEdgeProposal({ ...base, status: 'error', detail: 'attempt 2' });
    expect(standing).toBeNull();
    const id = Number(first);
    const row = await engine.readEdgeProposal(id);
    expect(row).toMatchObject({ status: 'proposed', link_type: 'works_at', subject_slug: ALICE, ending_slug: ACME, close_date: '2024-05-01', source_id: 'default' });
    const known = await engine.listKnownEdgeProposals(alice, 'works_at', ['evidence-1', 'evidence-none']);
    expect(known).toEqual([{ a: acme, b: widget, status: 'proposed', detail: null, recent: true }]);
    expect(await engine.listKnownEdgeProposals(alice, 'works_at', [])).toEqual([]);
    expect(await engine.listKnownEdgeProposals(alice, 'employs', ['evidence-1'])).toEqual([]);
    const hash = await engine.readEdgeProposalHash(id);
    const evidence = await engine.readEdgeProposalEvidence(id);
    const missing = 987654;
    expect(hash).toEqual({ evidence_hash: 'evidence-1' });
    expect(evidence && typeof evidence.a === 'string' && typeof evidence.b === 'string').toBe(true);
    expect(await engine.readEdgeProposal(missing)).toBeNull();
    expect(await engine.readEdgeProposalHash(missing)).toBeNull();
    expect(await engine.readEdgeProposalEvidence(missing)).toBeNull();
    expect(await engine.readEdgeProposalSourceId(missing)).toBeNull();
    expect(await engine.readEdgeProposalSourceId(id)).toBe('default');
    expect(await engine.edgeClosureLanded(alice, acme, 'works_at', '2024-05-01')).toBe(false);
    return {
      replacedSameId: replaced === first, standing, row: { ...row!, id: 'P1', from_page_id: 'alice', ending_to_page_id: 'acme' },
      known: known.map(k => ({ ...k, a: 'acme', b: 'widget' })), hash, evidence: Boolean(evidence),
    };
  });

  parityTest('the status writes change only the proposal they name and a closure lands once its dream transition exists', {
    methods: ['putPage', 'readPageIdInSource', 'recordEdgeProposal', 'readEdgeProposal', 'markEdgeProposalStale', 'setEdgeProposalStatus',
      'rejectOpenEdgeProposal', 'markEdgeProposalUndone', 'markRevertedEdgeProposals', 'listAppliedEdgeProposalIds'],
  }, async engine => {
    await seed(engine);
    const [alice, acme, widget] = [await idOf(engine, ALICE), await idOf(engine, ACME), await idOf(engine, WIDGET)];
    const mk = (n: number, status: string) => ({ sourceId: 'default', fromPageId: alice, aToPageId: acme, bToPageId: widget, linkType: 'works_at',
      evidenceHash: `evidence-${n}`, status, endingToPageId: acme as number | null, closeDate: '2024-05-01' as string | null, bornClosed: false,
      model: 'judge-m1', confidence: 0.9 as number | null, generatedLine: null as string | null, detail: null as string | null });
    const ids: number[] = [];
    for (const [n, status] of [[1, 'proposed'], [2, 'proposed'], [3, 'proposed'], [4, 'rejected'], [5, 'applied'], [6, 'applied']] as const) {
      ids.push(Number(await engine.recordEdgeProposal(mk(n, status))));
    }
    const statuses = async () => Promise.all(ids.map(async id => (await engine.readEdgeProposal(id))!.status));
    await engine.markEdgeProposalStale(ids[0]!);
    await engine.setEdgeProposalStatus(ids[1]!, 'undated_unresolved');
    const rejected = [await engine.rejectOpenEdgeProposal(ids[1]!), await engine.rejectOpenEdgeProposal(ids[2]!), await engine.rejectOpenEdgeProposal(ids[3]!),
      await engine.rejectOpenEdgeProposal(ids[0]!), await engine.rejectOpenEdgeProposal(987654)];
    expect(rejected).toEqual([true, true, false, false, false]);
    const afterWrites = await statuses();
    expect(afterWrites).toEqual(['stale', 'rejected', 'rejected', 'rejected', 'applied', 'applied']);
    expect((await engine.listAppliedEdgeProposalIds()).length).toBe(2);
    // Both applied rows lack a dream closure transition, so both become reverted_by_user, and only those.
    expect(await engine.markRevertedEdgeProposals()).toBe(2);
    expect(await engine.markRevertedEdgeProposals()).toBe(0);
    await engine.markEdgeProposalUndone(ids[0]!);
    const afterReverted = await statuses();
    expect(afterReverted).toEqual(['undone', 'rejected', 'rejected', 'rejected', 'reverted_by_user', 'reverted_by_user']);
    expect(await engine.listAppliedEdgeProposalIds()).toEqual([]);
    return { afterWrites, afterReverted, rejected };
  });

  parityTest('a closure lands once its dream transition is derived from the closure line, and an applied proposal whose line stays is not reverted', {
    methods: ['putPage', 'readPageSnapshot', 'replaceDerivedLinks', 'writeManualLinkTransitions', 'setConfig', 'listEdgeContradictionCandidates', 'recordEdgeProposal',
      'readEdgeProposal', 'readEdgeProposalHash', 'readEdgeProposalEvidence', 'edgeClosureLanded', 'setEdgeProposalStatus', 'markRevertedEdgeProposals',
      'listAppliedEdgeProposalIds'],
  }, async engine => {
    await seed(engine);
    const alice = await idOf(engine, ALICE);
    const acme = await idOf(engine, ACME);
    const candidates = await engine.listEdgeContradictionCandidates(await query(engine));
    expect(candidates.map(c => c.target_slug)).toEqual([ACME, WIDGET]);
    const [a, b] = candidates;
    const hash = createHash('sha256').update([a!.evidence_hash, b!.evidence_hash].sort().join(':')).digest('hex').slice(0, 32);
    const id = Number(await engine.recordEdgeProposal({ sourceId: 'default', fromPageId: alice, aToPageId: a!.to_page_id, bToPageId: b!.to_page_id,
      linkType: 'works_at', evidenceHash: hash, status: 'proposed', endingToPageId: acme, closeDate: '2024-05-01', bornClosed: false, model: 'judge-m1',
      confidence: 0.9, generatedLine: dreamClosureLine('works_at', ACME, WIDGET), detail: null }));
    // The stored hash is the hash of the two relationships' evidence as they stand, so the proposal is not stale.
    const current = await engine.readEdgeProposalEvidence(id);
    expect(current).toEqual({ a: a!.evidence_hash, b: b!.evidence_hash });
    expect(await engine.readEdgeProposalHash(id)).toEqual({ evidence_hash: hash });
    expect(await engine.edgeClosureLanded(alice, acme, 'works_at', '2024-05-01')).toBe(false);
    // Apply writes the closure line through the page-mutation pipeline. On the Rust arm that write stops on a typed refusal
    // (the pipeline's request-identity read is the typed readTopologyChange member now, but its source-admission read,
    // persistence/page-mutations.ts, is still raw SQL on every engine), so the case ends there on Rust and runs to its end on
    // the SQL arms. Auto-link is off, so the line is not derived yet
    // and the proposal stays open.
    const refused = await applyEdgeProposal(engine, id);
    expect(refused.status).toBe('refused');
    expect((await engine.readEdgeProposal(id))!.status).toBe('proposed');
    expect(await engine.edgeClosureLanded(alice, acme, 'works_at', '2024-05-01')).toBe(false);
    // Deriving the page's links again turns the closure line into the dream transition, and the proposal then applies.
    const snapshot = (await engine.readPageSnapshot(ALICE, { sourceId: 'default' }))!;
    const link = (to: string, context: string) => ({ from_slug: ALICE, to_slug: to, link_type: 'works_at', context, link_source: 'markdown',
      from_source_id: 'default', to_source_id: 'default' });
    await engine.replaceDerivedLinks({ slug: ALICE, sourceId: 'default', expectedRevision: snapshot.revision, sourceIncarnation: snapshot.sourceIncarnation },
      [link(ACME, 'works at Acme'), link(WIDGET, 'works at Widget')]);
    const landed = [await engine.edgeClosureLanded(alice, acme, 'works_at', '2024-05-01'), await engine.edgeClosureLanded(alice, acme, 'works_at', '2024-05-02'),
      await engine.edgeClosureLanded(alice, a!.to_page_id === acme ? b!.to_page_id : acme, 'works_at', '2024-05-01')];
    expect(landed).toEqual([true, false, false]);
    await engine.setEdgeProposalStatus(id, 'applied');
    expect((await engine.listAppliedEdgeProposalIds()).length).toBe(1);
    expect(await engine.markRevertedEdgeProposals()).toBe(0);
    return { refused, landed, status: (await engine.readEdgeProposal(id))!.status, evidence: Boolean(current) };
  });
});

describe('engine parity: link contexts and the last contradictions run', () => {
  parityTest('link contexts are the first three distinct non-empty contexts of one link in byte order', {
    methods: ['putPage', 'readPageIdInSource', 'addLinksBatch', 'listLinkContexts'],
  }, async engine => {
    for (const [slug, type] of [[ALICE, 'person'], [ACME, 'company'], [WIDGET, 'company']] as const) {
      await engine.putPage(slug, { type: type as never, title: slug, compiled_truth: `About ${slug}.`, timeline: '', frontmatter: {} });
    }
    // One link row per origin page, so each context is a row of its own.
    const contexts = ['zeta', 'alpha', '', 'Beta', 'alpha', 'omega', '_under', 'delta'];
    for (const i of contexts.keys()) await engine.putPage(`notes/origin-${i}`, page(`Origin ${i}`, 'note'));
    await engine.putPage('notes/origin-w', page('Origin W', 'note'));
    const link = (to: string, link_type: string, context: string, origin: string) => ({ from_slug: ALICE, to_slug: to, link_type, context,
      link_source: 'manual', origin_slug: origin, from_source_id: 'default', to_source_id: 'default', origin_source_id: 'default' });
    await engine.addLinksBatch(contexts.map((c, i) => link(ACME, 'works_at', c, `notes/origin-${i}`)));
    await engine.addLinksBatch([link(WIDGET, 'works_at', 'other target', 'notes/origin-w')]);
    const [alice, acme, widget] = [await idOf(engine, ALICE), await idOf(engine, ACME), await idOf(engine, WIDGET)];
    const three = await engine.listLinkContexts(alice, acme, 'works_at');
    expect(three).toEqual(['Beta', '_under', 'alpha']);
    expect(await engine.listLinkContexts(alice, widget, 'works_at')).toEqual(['other target']);
    expect(await engine.listLinkContexts(alice, acme, 'employs')).toEqual([]);
    expect(await engine.listLinkContexts(acme, alice, 'works_at')).toEqual([]);
    return three;
  });

  parityTest('the last prompt version is the most recent persisted run\'s, and null before any run', {
    methods: ['readLastContradictionsPromptVersion', 'writeContradictionsRun'],
  }, async engine => {
    expect(await engine.readLastContradictionsPromptVersion()).toBeNull();
    const row = (run_id: string, prompt_version: string) => ({
      run_id, judge_model: 'judge-m1', prompt_version, queries_evaluated: 1, queries_with_contradiction: 0, total_contradictions_flagged: 0,
      wilson_ci_lower: 0, wilson_ci_upper: 1, judge_errors_total: 0, cost_usd_total: 0, duration_ms: 1,
      source_tier_breakdown: { curated_vs_curated: 0, curated_vs_bulk: 0, bulk_vs_bulk: 0, other: 0 }, report_json: { schema_version: 1, run_id },
    });
    await engine.writeContradictionsRun(row('r1', '1'));
    await new Promise(r => setTimeout(r, 20));
    await engine.writeContradictionsRun(row('r2', '2'));
    const last = await engine.readLastContradictionsPromptVersion();
    expect(last).toBe('2');
    return last;
  });
});
