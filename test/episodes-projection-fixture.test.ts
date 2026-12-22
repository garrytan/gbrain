import { describe, expect, test } from 'bun:test';
import type { OracleApplicabilityStatus } from './helpers/episode-oracle.ts';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { projectEpisodes } from '../src/core/episodes/projection.ts';
import type { EpisodeEvent, EpisodeObservation } from '../src/core/episodes/types.ts';

interface FixtureManifest {
  releases: { event_id: string; first_available_at: string; producer_stream: string }[];
}

interface ExpectedDoc {
  external_policy: {
    streams: Record<string, { id: string; origin: EpisodeObservation['origin']; producer: string; principal: string; verifier: boolean }>;
    retention_days: number;
  };
  scenarios: Record<
    string,
    {
      input: {
        available_through: string;
        as_of: string;
        removed_event_ids?: string[];
        tree_runs: string[];
        recurrence_anchors: string[];
      };
      expected: {
        timeline: { event_ids: string[]; incomplete: boolean };
        trees: Record<string, { roots: string[]; nodes: { event_id: string; depth: number }[]; partial: boolean }>;
        recurrence: Record<
          string,
          {
            found: boolean;
            prior: { event_id: string }[];
            later: { event_id: string; intermediate_fixes: string[]; explicit_edges: string[]; citations: string[] }[];
            unordered: { event_id: string }[];
            incomplete: boolean;
          }
        >;
        conclusions: {
          targets: { target_id: string; disputed: boolean }[];
          claims: { event_id: string; claim_state: string; applicability_status: OracleApplicabilityStatus }[];
        };
      };
    }
  >;
}

const FIXTURE_DIR = resolve(import.meta.dir, 'fixtures/episodes');
const MANIFEST = JSON.parse(readFileSync(resolve(FIXTURE_DIR, 'fixture.json'), 'utf8')) as FixtureManifest;
const EXPECTED = JSON.parse(readFileSync(resolve(FIXTURE_DIR, 'expected.json'), 'utf8')) as ExpectedDoc;
const RAW_EVENTS: EpisodeEvent[] = readFileSync(resolve(FIXTURE_DIR, 'events.jsonl'), 'utf8')
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line) as EpisodeEvent);

const RELEASE_BY_ID = new Map(MANIFEST.releases.map((r) => [r.event_id, r]));

function buildSnapshot(scenarioName: string): { rows: EpisodeObservation[]; now: string } {
  const sc = EXPECTED.scenarios[scenarioName]!;
  const availMs = Date.parse(sc.input.available_through);
  const asOfMs = Date.parse(sc.input.as_of);
  const retentionMs = EXPECTED.external_policy.retention_days * 86_400_000;
  const removed = new Set(sc.input.removed_event_ids ?? []);

  const rows: EpisodeObservation[] = [];
  for (const ev of RAW_EVENTS) {
    if (removed.has(ev.event_id)) continue;
    const rel = RELEASE_BY_ID.get(ev.event_id)!;
    const relMs = Date.parse(rel.first_available_at);
    if (relMs > availMs) continue;
    if (asOfMs >= relMs + retentionMs) continue;
    const stream = EXPECTED.external_policy.streams[ev.producer_stream]!;
    rows.push({
      ...ev,
      origin: stream.origin,
      producer: stream.producer,
      principal: stream.principal,
      verifier: stream.verifier,
      input_id: stream.id,
      first_available_at: rel.first_available_at,
      redacted: false,
    });
  }
  return { rows, now: sc.input.as_of };
}

describe('projectEpisodes parity against synthetic fixture expected.json oracle', () => {
  for (const scenarioName of Object.keys(EXPECTED.scenarios)) {
    test(`matches oracle for scenario ${scenarioName}`, () => {
      const sc = EXPECTED.scenarios[scenarioName]!;
      const { rows, now } = buildSnapshot(scenarioName);

      const timeline = projectEpisodes(rows, { view: 'timeline', source_id: 'build', project: 'demo' }, now);
      expect(timeline.items.map((i) => i.event_id)).toEqual(sc.expected.timeline.event_ids);
      expect(timeline.partial).toBe(sc.expected.timeline.incomplete);

      for (const runId of sc.input.tree_runs) {
        const expectedTree = sc.expected.trees[runId]!;
        const tree = projectEpisodes(rows, { view: 'tree', source_id: 'build', project: 'demo', run: runId }, now);
        expect(tree.items.map((i) => i.event_id).sort()).toEqual(expectedTree.nodes.map((n) => n.event_id).sort());
        expect(tree.gaps.tree_cycle).toBeUndefined();
        for (const node of expectedTree.nodes) {
          const item = tree.items.find((i) => i.event_id === node.event_id)!;
          expect(item.tree_depth).toBe(node.depth);
        }
      }

      for (const anchorId of sc.input.recurrence_anchors) {
        const expectedRec = sc.expected.recurrence[anchorId]!;
        const rec = projectEpisodes(
          rows,
          { view: 'recurrence', source_id: 'build', project: 'demo', event: anchorId },
          now,
        );
        if (!expectedRec.found) {
          expect(rec.items).toEqual([]);
          expect(rec.partial).toBe(true);
        } else {
          const anchor = rec.items.find((i) => i.event_id === anchorId)!;
          expect(anchor.recurrence_class).toBe('anchor');
          expect(anchor.recurrence_group?.prior_event_ids).toEqual(expectedRec.prior.map((p) => p.event_id).sort());
          expect(anchor.recurrence_group?.later_event_ids).toEqual(expectedRec.later.map((l) => l.event_id).sort());
          expect(anchor.recurrence_group?.unordered_event_ids).toEqual(expectedRec.unordered.map((u) => u.event_id).sort());

          for (const lat of expectedRec.later) {
            const latItem = rec.items.find((i) => i.event_id === lat.event_id)!;
            expect(latItem.recurrence_class).toBe('later');
            expect(latItem.recurrence_group?.intermediate_event_ids).toEqual([...lat.intermediate_fixes].sort());
            expect(latItem.recurrence_group?.explicit_edge_ids).toEqual([...lat.explicit_edges].sort());
            expect(latItem.recurrence_group?.cited_event_ids).toEqual([...lat.citations].sort());
          }
        }
      }

      for (const target of sc.expected.conclusions.targets) {
        const item = timeline.items.find((i) => i.event_id === target.target_id)!;
        expect(item.disputed).toBe(target.disputed);
      }

      for (const claim of sc.expected.conclusions.claims) {
        const item = timeline.items.find((i) => i.event_id === claim.event_id)!;
        const expectedApp = ({ active: 'applicable', expired: 'expired', unspecified: 'unknown' } as const)[claim.applicability_status];
        expect(item.applicability_status).toBe(expectedApp);
        if (claim.claim_state === 'disputed') {
          expect(item.disputed).toBe(true);
        } else if (claim.claim_state === 'unknown') {
          expect(item.verification_state).toBe('unknown');
        }
      }
    });
  }
});
