import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { OracleExpectedFile } from './helpers/episode-oracle.ts';
import { fixtureRows } from '../src/core/episodes/service.ts';
import { loadFixture } from '../src/core/episodes/portable.ts';
import { projectEpisodes } from '../src/core/episodes/projection.ts';

const dir = 'test/fixtures/episodes';
const gold: OracleExpectedFile = JSON.parse(readFileSync(`${dir}/expected.json`, 'utf8'));
const q = { source_id: 'build', project: 'demo' };

for (const [name, { input, expected }] of Object.entries(gold.scenarios)) {
  test(`product replay vs independent oracle: ${name}`, async () => {
    const fixture = await loadFixture(`${dir}/fixture.json`, q.source_id, q.project, input.available_through);
    const rows = fixtureRows(fixture, 0).filter(r => !input.removed_event_ids?.includes(r.event_id)
      && Date.parse(r.first_available_at) + 30 * 86400000 > Date.parse(input.as_of));
    for (const replay of [rows, [...rows].reverse(), [...rows, ...rows]]) {
      const timeline = projectEpisodes(replay, { ...q, view: 'timeline' }, input.as_of);
      expect(timeline.items.map(e => e.event_id)).toEqual(expected.timeline.event_ids);
      const tree = projectEpisodes(replay, { ...q, view: 'tree', run: 'r1' }, input.as_of);
      expect(tree.items.map(e => e.event_id).sort()).toEqual(expected.trees.r1.nodes.map(e => e.event_id).sort());
      expect(tree.gaps.tree_cycle).toBeUndefined();
      for (const claim of expected.conclusions.claims) {
        const item = timeline.items.find(e => e.event_id === claim.event_id)!;
        expect(item.verdict).toBe(claim.verdict);
        expect(item.applicability_conditions).toBe(claim.applicability);
        expect(item.applicability_valid_until).toBe(claim.valid_until);
        expect(item.applicability_status).toBe(({ active: 'applicable', unspecified: 'unknown', expired: 'expired' } as const)[claim.applicability_status]);
        expect(item.disputed).toBe(claim.claim_state === 'disputed');
        if (claim.missing_target) expect(item.verification_state).toBe('unknown');
        if (item.disputed) {
          expect(item.dispute_citations).toContain('e7');
          expect(item.dispute_citations).toContain('e10');
        }
      }
      const fix = timeline.items.find(r => r.event_id === 'e7');
      if (fix) {
        expect(fix.status).toBe('passed');
        const target = expected.conclusions.targets.find(t => t.target_id === 'e7')!;
        expect(fix.disputed).toBe(target.disputed);
        expect(fix.verified_by.filter(v => v.independent).map(v => v.event_id))
          .toEqual(target.verifiers.filter(v => v.independent).map(v => v.event_id));
      }
      const rec = projectEpisodes(replay, { ...q, view: 'recurrence', event: 'e2' }, input.as_of);
      const match = rec.items.find(r => r.event_id === 'e2')?.recurrence_group;
      for (const dir of ['prior', 'later', 'unordered'] as const) {
        const events = expected.recurrence.e2[dir];
        expect(match?.[`${dir}_event_ids`] ?? []).toEqual(events.map(m => m.event_id));
        for (const e of events) for (const id of e.citations) expect(match?.cited_event_ids).toContain(id);
      }
    }
  });
}
