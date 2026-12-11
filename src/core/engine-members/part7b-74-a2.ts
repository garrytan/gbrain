/** Part 7b (7.4, group a2): the BrainEngine members this group adds. */
import type { LiveDuplicateRow } from '../engine-sql/repair-applies.ts';
import type { OntologyFactRow } from '../engine-sql/doctor-derived.ts';
import type { DuplicateFactRow, ExtractorFactRow, FactClaimDayRow, FactRestorePage, UnwithdrawnFactRow } from '../engine-sql/part7b-74-a2.ts';

export interface Part7b74A2Members {
  /** The active, valid, unsuperseded facts of these sources (less `excludedSources`) that share a source, visibility, speaker and fingerprint with another. */
  listDuplicateFactRows(sourceIds: string[], excludedSources: string[]): Promise<DuplicateFactRow[]>;
  /** The expired fenceless extractor facts of these sources (or of one page) with their page, withdrawal, duplicate, fence and receipt evidence. */
  listExtractorFactsForClassification(sourceIds: string[], slug: string | null): Promise<ExtractorFactRow[]>;
  /** The active facts of a source whose `valid_from` falls on the UTC day `day` (`YYYY-MM-DD`), in id order. */
  listFactsOnValidDay(sourceId: string, day: string): Promise<FactClaimDayRow[]>;
  /** Facts a facts-fence generation of `fenceKind` retired that no withdrawal covers. */
  listUnwithdrawnFacts(sourceIds: string[], slug: string | null, fenceKind: string): Promise<UnwithdrawnFactRow[]>;
  /** Facts the ontology fence step moved, with their withdrawn, consolidated and duplicate verdicts, in id order. */
  listOntologyFactCandidates(sourceIds: string[]): Promise<OntologyFactRow[]>;
  /** The live page of a source recorded at `path` (the lowest id), or null. */
  readLivePageByPath(sourceId: string, path: string): Promise<{ id: number | string; slug: string } | null>;
  /** Whether the entity already holds a database-only fact with this exact claim text. */
  hasDatabaseOnlyClaim(sourceId: string, entitySlug: string, fact: string): Promise<boolean>;
  /** A source's checkout path and config; null for an unknown source. */
  readSourceCloneRow(sourceId: string): Promise<{ local_path: string | null; config: unknown } | null>;
  /** The named facts still active, unsuperseded and stating the group's claim (`visibility`, `fingerprint`). */
  listLiveDuplicateRows(sourceId: string, factIds: readonly number[], visibility: string, fingerprint: string): Promise<LiveDuplicateRow[]>;
  /** The (source, slug) pairs of committed restore jobs of this preview (`hash`) or of the named requests. */
  listCommittedRestorePages(sourceIds: readonly string[], slugs: readonly string[], hash: string, requestIds: readonly string[]): Promise<Array<{ source_id: string; slug: string }>>;
  /** The live page at the slug, its body (null when segmented) and the largest fact row number it holds; null for none. */
  readFactRestorePage(sourceId: string, slug: string): Promise<FactRestorePage | null>;
}
