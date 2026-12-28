/**
 * GST-6166 clean-room regression for #11211: replaceConceptProvenanceLinks
 * wraps link mutations in lockedBeliefBatch and marks belief commits so
 * synthesize_concepts does not cause belief_ledger_coverage drift.
 */
import { describe, expect, test } from 'bun:test';
import { replaceConceptProvenanceLinks } from '../src/core/cycle/concept-publication.ts';
import { scanBeliefDrift, unmarkedPublications } from '../src/core/belief/coverage-report.ts';
import { beliefLedgerEntry } from '../src/commands/doctor/checks/belief-ledger.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';
import { testBackends } from './helpers/test-backends.ts';
import { beliefBrain, beliefEngineCase, beliefPage } from './helpers/belief-ledger.ts';

const CONCEPT = 'concepts/wave6-provenance-example';
const ATOMS = ['atoms/2026-12-01/atom-a', 'atoms/2026-12-01/atom-b', 'atoms/2026-12-01/atom-c'] as const;

const buildEdges = (sourceId: string, atoms: readonly string[]) =>
  atoms.flatMap(atom => [
    { from_slug: CONCEPT, to_slug: atom, link_type: 'synthesized_from', link_source: 'concept-provenance', context: 'member atom', from_source_id: sourceId, to_source_id: sourceId },
    { from_slug: atom, to_slug: CONCEPT, link_type: 'synthesizes', link_source: 'concept-provenance', context: 'concept synthesized from this atom', from_source_id: sourceId, to_source_id: sourceId },
  ]);

for (const engineCase of testBackends().map(beliefEngineCase)) {
  describe(`#11211 replaceConceptProvenanceLinks belief ledger coverage (${engineCase.name})`, () => {
    for (const managed of [true, false]) {
      test(`managed=${managed}: insert, stale retirement, and moved race keep zero drift and zero unmarked publications`, async () => {
        await beliefBrain(async b => {
          await b.put(CONCEPT, beliefPage({ type: 'concept', title: 'Wave 6 Provenance Example' }));
          for (const atom of ATOMS) {
            await b.put(atom, beliefPage({ type: 'atom', title: atom }));
          }
          await b.enable();

          const rev = (await b.engine.readPageSnapshot(CONCEPT, { sourceId: b.sourceId }))!.revision;
          const after1 = await b.lastId();
          const res1 = await replaceConceptProvenanceLinks(
            b.engine, b.sourceId, CONCEPT, buildEdges(b.sourceId, [ATOMS[0], ATOMS[1]]),
            { expectedRevision: rev, managed },
          );
          expect(res1).toEqual({ inserted: 4, retired: 0 });

          const events1 = await b.events(after1);
          expect(events1.some(e => e.slug === CONCEPT && e.subject_kind === 'link')).toBe(true);
          expect(events1.some(e => e.slug === ATOMS[0] && e.subject_kind === 'link')).toBe(true);
          expect(events1.some(e => e.slug === ATOMS[1] && e.subject_kind === 'link')).toBe(true);

          expect((await scanBeliefDrift(b.engine, b.sourceId, { deep: true })).drifted).toEqual([]);
          expect(await unmarkedPublications(b.engine, b.sourceId)).toEqual([]);

          const [doc] = (await beliefLedgerEntry.run({
            engine: b.engine, tier: 'standard', doFix: false, dryRun: false, orphanRatioSourceId: b.sourceId,
          } as DoctorContext)) as Check[];
          expect(doc!.status).toBe('ok');

          // Republish swapping ATOMS[1] out for ATOMS[2].
          const after2 = await b.lastId();
          const res2 = await replaceConceptProvenanceLinks(
            b.engine, b.sourceId, CONCEPT, buildEdges(b.sourceId, [ATOMS[0], ATOMS[2]]),
            { expectedRevision: rev, managed },
          );
          expect(res2).toEqual({ inserted: 2, retired: 2 });

          const events2 = await b.events(after2);
          expect(events2.some(e => e.slug === ATOMS[1] && e.subject_kind === 'link')).toBe(true);
          expect(events2.some(e => e.slug === ATOMS[2] && e.subject_kind === 'link')).toBe(true);
          expect((await scanBeliefDrift(b.engine, b.sourceId, { deep: true })).drifted).toEqual([]);
          expect(await unmarkedPublications(b.engine, b.sourceId)).toEqual([]);

          // Stale revision returns 'moved' without mutating links or creating drift.
          const moved = await replaceConceptProvenanceLinks(
            b.engine, b.sourceId, CONCEPT, buildEdges(b.sourceId, [ATOMS[2]]),
            { expectedRevision: '00000000-0000-0000-0000-000000000000', managed },
          );
          expect(moved).toBe('moved');
          expect((await scanBeliefDrift(b.engine, b.sourceId, { deep: true })).drifted).toEqual([]);
          expect(await unmarkedPublications(b.engine, b.sourceId)).toEqual([]);
        }, { managed, databaseUrl: engineCase.databaseUrl });
      }, 120_000);
    }
  });
}
