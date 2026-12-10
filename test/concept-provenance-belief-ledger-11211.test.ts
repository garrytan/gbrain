/**
 * #11211: `replaceConceptProvenanceLinks` writes bidirectional `synthesized_from` / `synthesizes`
 * provenance links for a synthesized concept and its member atoms, and retires stale edges on
 * republication. Without wrapping the transaction in a belief batch + commit mark, every concept
 * synthesis leaves member atom streams (and the concept stream) drifted in `belief_ledger_coverage`.
 */
import { describe, expect, test } from 'bun:test';
import { replaceConceptProvenanceLinks } from '../src/core/cycle/concept-publication.ts';
import { scanBeliefDrift, unmarkedPublications } from '../src/core/belief/coverage-report.ts';
import { beliefLedgerEntry } from '../src/commands/doctor/checks/belief-ledger.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';
import { testBackends } from './helpers/test-backends.ts';
import { beliefBrain, beliefEngineCase, beliefPage } from './helpers/belief-ledger.ts';

const CONCEPT = 'concepts/provenance-ledger-example';
const ATOMS = ['atoms/2026-12-01/member-a', 'atoms/2026-12-01/member-b', 'atoms/2026-12-01/member-c'] as const;

const provenanceEdges = (sourceId: string, atoms: readonly string[]) =>
  atoms.flatMap(atom => [
    { from_slug: CONCEPT, to_slug: atom, link_type: 'synthesized_from', link_source: 'concept-provenance', context: 'member atom', from_source_id: sourceId, to_source_id: sourceId },
    { from_slug: atom, to_slug: CONCEPT, link_type: 'synthesizes', link_source: 'concept-provenance', context: 'concept synthesized from this atom', from_source_id: sourceId, to_source_id: sourceId },
  ]);

for (const engineCase of testBackends().map(beliefEngineCase)) {
  describe(`replaceConceptProvenanceLinks records belief ledger events (${engineCase.name})`, () => {
    for (const managed of [true, false]) {
      test(`managed=${managed}: insert, retire stale, and moved race keep 0 drift and 0 unmarked publications`, async () => {
        await beliefBrain(async b => {
          await b.put(CONCEPT, beliefPage({ type: 'concept', title: 'Provenance Ledger Example' }));
          for (const atom of ATOMS) {
            await b.put(atom, beliefPage({ type: 'atom', title: atom }));
          }
          await b.enable();

          const rev1 = (await b.engine.readPageSnapshot(CONCEPT, { sourceId: b.sourceId }))!.revision;
          const after1 = await b.lastId();
          const res1 = await replaceConceptProvenanceLinks(
            b.engine, b.sourceId, CONCEPT, provenanceEdges(b.sourceId, [ATOMS[0], ATOMS[1]]),
            { expectedRevision: rev1, managed },
          );
          expect(res1).toEqual({ inserted: 4, retired: 0 });

          const events1 = await b.events(after1);
          expect(events1.some(e => e.slug === CONCEPT && e.subject_kind === 'link')).toBe(true);
          expect(events1.some(e => e.slug === ATOMS[0] && e.subject_kind === 'link')).toBe(true);
          expect(events1.some(e => e.slug === ATOMS[1] && e.subject_kind === 'link')).toBe(true);

          const drift1 = await scanBeliefDrift(b.engine, b.sourceId, { deep: true });
          expect(drift1.drifted).toEqual([]);
          expect(await unmarkedPublications(b.engine, b.sourceId)).toEqual([]);

          const [doc1] = await beliefLedgerEntry.run({
            engine: b.engine, tier: 'standard', doFix: false, dryRun: false, orphanRatioSourceId: b.sourceId,
          } as DoctorContext) as Check[];
          expect(doc1!.status).toBe('ok');

          // Republish replacing ATOMS[1] with ATOMS[2]: retires ATOMS[1] edges and inserts ATOMS[2] edges.
          const after2 = await b.lastId();
          const res2 = await replaceConceptProvenanceLinks(
            b.engine, b.sourceId, CONCEPT, provenanceEdges(b.sourceId, [ATOMS[0], ATOMS[2]]),
            { expectedRevision: rev1, managed },
          );
          expect(res2).toEqual({ inserted: 2, retired: 2 });

          const events2 = await b.events(after2);
          expect(events2.some(e => e.slug === ATOMS[1] && e.subject_kind === 'link')).toBe(true);
          expect(events2.some(e => e.slug === ATOMS[2] && e.subject_kind === 'link')).toBe(true);

          const drift2 = await scanBeliefDrift(b.engine, b.sourceId, { deep: true });
          expect(drift2.drifted).toEqual([]);
          expect(await unmarkedPublications(b.engine, b.sourceId)).toEqual([]);

          // Stale expectedRevision returns 'moved' and touches neither links nor ledger drift.
          const resMoved = await replaceConceptProvenanceLinks(
            b.engine, b.sourceId, CONCEPT, provenanceEdges(b.sourceId, [ATOMS[2]]),
            { expectedRevision: '00000000-0000-0000-0000-000000000000', managed },
          );
          expect(resMoved).toBe('moved');
          const drift3 = await scanBeliefDrift(b.engine, b.sourceId, { deep: true });
          expect(drift3.drifted).toEqual([]);
          expect(await unmarkedPublications(b.engine, b.sourceId)).toEqual([]);
        }, { managed, engineCase });
      }, 120_000);
    }
  });
}
