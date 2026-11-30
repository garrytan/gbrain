import { describe, expect, test } from 'bun:test';
import { assertScorerRejectsFakeSystems } from '../../eval/runner/mutation-kit.ts';
import { CONVERSATION_OFFSETS, FACTS_PER_CANDIDATE, generatePeopleRoundTripWorld } from '../../eval/generators/people-round-trip-gen.ts';
import { loadGbrain, runPeopleRoundTrip } from '../../eval/runner/people-round-trip.ts';
import { resolveGbrainUnderTest } from '../../eval/runner/gbrain-under-test.ts';
import { FAMILIES, compareSnapshots, exactRoundTrips, metricsOf, summarize, type Comparison, type Family, type ScenarioKind, type ScenarioRow, type Snapshot } from '../../eval/runner/people-round-trip-score.ts';

const snap = (rows: Partial<Record<Family, string[]>> = {}, extra: Partial<Snapshot> = {}): Snapshot => ({
  rows: Object.fromEntries(FAMILIES.map(f => [f, [...(rows[f] ?? [])]])) as Record<Family, string[]>,
  tiers: { 'people/a': { rank: 3, name: 'operator_curated' } }, orphans: [], tag_sources: ['people/a\tvip\tfrontmatter'], ...extra,
});
const BASE = snap({ pages: ['people/a\t{"title":"A"}', 'companies/c\t{"title":"C"}'], facts: ['f1', 'f2'], links: ['a->c'], timeline: ['t1'], aliases: ['al1'], tags: ['vip'], decisions: [], proposals: [] });

describe('people-round-trip generator', () => {
  test('same seed, same world; another seed, another world', () => {
    expect(generatePeopleRoundTripWorld({ seed: 1 }).fingerprint).toBe(generatePeopleRoundTripWorld({ seed: 1 }).fingerprint);
    expect(generatePeopleRoundTripWorld({ seed: 1 }).fingerprint).not.toBe(generatePeopleRoundTripWorld({ seed: 2 }).fingerprint);
  });

  test('every candidate clears gbrain\'s default listing thresholds and carries a unique canary', () => {
    for (const seed of [1, 2, 3]) {
      const w = generatePeopleRoundTripWorld({ seed });
      expect(w.candidates.map(c => c.role)).toEqual(['create', 'into_a', 'into_b', 'hold', 'reject']);
      for (const c of w.candidates) {
        expect(c.facts).toHaveLength(FACTS_PER_CANDIDATE);
        expect(new Set(c.facts.map(f => f.date)).size).toBe(CONVERSATION_OFFSETS.length);
        expect(c.facts.filter(f => f.text.includes(c.canary))).toHaveLength(1);
      }
      const tokens = [w.control_token, ...w.candidates.map(c => c.canary)];
      expect(new Set(tokens).size).toBe(tokens.length);
      const firsts = [...w.owners.map(o => o.first), ...w.candidates.map(c => c.name.split(' ')[0])];
      expect(new Set(firsts).size).toBe(w.owners.length + w.candidates.length - 2);
      expect(w.scenarios.map(s => s.kind)).toEqual(['create_undo', 'into_undo', 'into_edit_undo', 'hold_undo', 'reject_undo']);
    }
  });
});

describe('people-round-trip scorer', () => {
  test('an exact round trip compares clean', () => {
    const c = compareSnapshots(BASE, structuredClone(BASE));
    for (const f of FAMILIES) expect([f, c.missing[f], c.added[f]]).toEqual([f, [], []]);
    expect([c.pages_changed, c.trust_tier_lowered, c.orphans_added, c.owner_edits_lost, c.tag_source_changed]).toEqual([[], [], [], [], 0]);
  });

  test('each kind of damage is counted where it happened', () => {
    const after = snap({ ...BASE.rows, pages: ['people/a\t{"title":"A","trust_tier":"agent_written"}', 'companies/c\t{"title":"C"}'], facts: ['f1'], links: ['a->c', 'a->c mentions'], proposals: ['lower_page'] },
      { tiers: { 'people/a': { rank: 1, name: 'agent_written' } }, orphans: ['alias: gone'], tag_sources: ['people/a\tvip\tadded'] });
    const c = compareSnapshots(BASE, after);
    expect(c.missing.facts).toEqual(['f2']);
    expect(c.added.links).toEqual(['a->c mentions']);
    expect(c.added.proposals).toEqual(['lower_page']);
    expect(c.pages_changed).toEqual(['people/a']);
    expect(c.trust_tier_lowered).toEqual(['people/a: operator_curated -> agent_written']);
    expect(c.orphans_added).toEqual(['alias: gone']);
    expect(c.tag_source_changed).toBe(1);
  });

  test('owner edits are expected to survive: kept is clean, lost is counted, and their page is not scored', () => {
    const edits = { added: { timeline: ['t-owner'], tags: ['advisor'] }, ignore_page_fields: { 'people/a': ['timeline'] } };
    const kept = snap({ ...BASE.rows, pages: ['people/a\t{"title":"A","timeline":"t-owner"}', 'companies/c\t{"title":"C"}'], timeline: ['t1', 't-owner'], tags: ['vip', 'advisor'] });
    const ok = compareSnapshots(BASE, kept, edits);
    expect([ok.owner_edits_lost, ok.missing.timeline, ok.added.timeline, ok.pages_changed]).toEqual([[], [], [], []]);
    const lost = compareSnapshots(BASE, snap({ ...BASE.rows, tags: ['vip', 'advisor'] }), edits);
    expect(lost.owner_edits_lost).toEqual(['timeline: t-owner']);
    expect(lost.missing.timeline).toEqual([]);
    const retitled = snap({ ...kept.rows, pages: ['people/a\t{"title":"Someone else","timeline":"t-owner"}', 'companies/c\t{"title":"C"}'] });
    expect(compareSnapshots(BASE, retitled, edits).pages_changed).toEqual(['people/a']);
  });
});

const clean = (): Comparison => compareSnapshots(BASE, structuredClone(BASE));
const KINDS: ScenarioKind[] = ['create_undo', 'into_undo', 'into_edit_undo', 'hold_undo', 'reject_undo'];
type Answer = Pick<ScenarioRow, 'forward_ok' | 'undo_ok' | 'candidate_restored' | 'comparison' | 'privacy_leaks'>;
const truth = (): Answer => ({ forward_ok: true, undo_ok: true, candidate_restored: true, comparison: clean(), privacy_leaks: [] });

describe('people-round-trip scorer mutation check', () => {
  test('rejects systems that do nothing, keep everything, refuse, never undo, or undo the wrong candidate', () => {
    const left = compareSnapshots(BASE, snap({ ...BASE.rows, pages: [...BASE.rows.pages, 'people/new\t{}'], facts: ['f1-moved', 'f2-moved'] }));
    const wrong = compareSnapshots(BASE, snap({ ...BASE.rows, facts: ['f1'], aliases: [] }));
    assertScorerRejectsFakeSystems<ScenarioKind, Answer>({
      category: 'people-merge-round-trip',
      probes: KINDS,
      space: {
        truth,
        empty: () => ({ ...truth(), forward_ok: false }),
        everything: () => ({ ...truth(), comparison: left }),
        refusal: () => ({ forward_ok: false, undo_ok: false, candidate_restored: false, comparison: clean(), privacy_leaks: [] }),
        stale: () => ({ ...truth(), undo_ok: false, candidate_restored: false, comparison: left }),
        wrongSource: () => ({ ...truth(), comparison: wrong }),
      },
      score: answers => {
        const rows = answers.map((a, i) => ({ seed: 1, scenario: `S${i + 1}`, kind: KINDS[i]!, candidate: 'x', detail: [], ...a }));
        const e = exactRoundTrips(metricsOf(rows));
        return { pass: e.pass, detail: e.failed.join(', ') || 'exact' };
      },
    });
  });
});

describe('people-round-trip on the pinned gbrain', () => {
  const gut = resolveGbrainUnderTest(null);

  test('seed 1 builds, passes presence, and its create, hold and reject round trips come back exactly', async () => {
    const r = await runPeopleRoundTrip({ gut, seeds: [1] });
    expect(r.harnessError).toBeNull();
    expect(r.rows).toHaveLength(5);
    for (const row of r.rows) expect([row.scenario, row.error ?? null, row.forward_ok, row.undo_ok, row.candidate_restored]).toEqual([row.scenario, null, true, true, true]);
    const exactKinds = r.rows.filter(row => ['create_undo', 'hold_undo', 'reject_undo'].includes(row.kind));
    expect(exactRoundTrips(metricsOf(exactKinds))).toEqual({ pass: true, failed: [] });
    expect(r.baseline_leaks[1]).toEqual([]);
  }, 120_000);

  test('an undo that damages the brain is caught: a tag removed and an owner page lowered before the undo', async () => {
    const r = await runPeopleRoundTrip({
      gut, seeds: [1],
      hooks: {
        async beforeUndo(b, s) {
          if (s.kind !== 'create_undo') return;
          const owner = b.world.owners[0]!.slug;
          await b.engine.executeRaw("DELETE FROM tags WHERE tag = 'vip' AND page_id = (SELECT id FROM pages WHERE slug = $1)", [owner]);
          await b.engine.executeRaw("UPDATE pages SET trust_tier = 'agent_written' WHERE slug = $1", [owner]);
        },
      },
    });
    const row = r.rows.find(x => x.kind === 'create_undo')!;
    const m = metricsOf([row]);
    expect(m.tags_not_restored).toBe(1);
    expect(m.trust_tier_lowered).toBe(1);
    expect(exactRoundTrips(m).pass).toBe(false);
  }, 120_000);

  test('a brain whose canaries a world-scoped reader sees before any action fails the privacy contract', async () => {
    const g = await loadGbrain(gut);
    const leaky: typeof g.dispatchToolCall = async (engine, name, params, opts) => {
      const r = await g.dispatchToolCall(engine, name, params, opts);
      return name === 'search' ? { content: [{ text: String(params.query) }] } : r;
    };
    const r = await runPeopleRoundTrip({ gut, seeds: [1], gbrain: { ...g, dispatchToolCall: leaky } });
    expect(r.baseline_leaks[1]).toHaveLength(5);
    const leaks = Object.values(r.baseline_leaks).reduce((n, ks) => n + ks.length, 0);
    expect(summarize(r.rows, 5, leaks).metrics.privacy_leaks).toBeGreaterThanOrEqual(5);
    expect(exactRoundTrips(summarize(r.rows, 5, leaks).metrics).failed).toContain('privacy_leaks=5');
  }, 120_000);

  test('a build that does not list the candidates voids the seed as a harness error', async () => {
    const g = await loadGbrain(gut);
    const r = await runPeopleRoundTrip({ gut, seeds: [1], gbrain: { ...g, listCandidates: async () => ({ candidates: [] }) } });
    expect(r.harnessError).toMatch(/^seed 1: presence: candidate .* is not listed/);
    expect(r.rows).toHaveLength(0);
  }, 120_000);
});
