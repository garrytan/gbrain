/** Master-derived purge and repair statements moved behind BrainEngine members. */

export interface PagePurgeReplay {
  source_id: string;
  content_hashes: readonly string[];
  slug?: string;
  /** The restore journal predates request IDs for some page purges; SQL stores those as null. */
  request?: string | null;
  /** The item outside gbrain the purged page showed (page_purges.item_keys and item_messages); absent on a line from before they were recorded. */
  item_keys?: readonly string[];
  item_messages?: number;
}

export interface ImpactLogInsert {
  remediation_id: string;
  metric_name: string;
  metric_before: number | null;
  metric_after: number | null;
  job_id: number | null;
  source_id: string | null;
  brain_id: string | null;
  started_at: string;
  idempotency_key: string | null;
  applied_by: string | null;
  details: Record<string, unknown>;
}

export interface RepairTrack2Members {
  replayPagePurges(row: PagePurgeReplay): Promise<void>;
  restoreArchivedSource(sourceId: string, federated: boolean): Promise<boolean>;
  writeReasonPurgeTombstones(sourceId: string, pairs: readonly { commit_sha: string; path: string }[]): Promise<number>;
  expireCapturedFacts(args: { sourceId: string; ids: readonly number[]; context: string }): Promise<Array<{ id: number }>>;
  insertImpactLogRow(row: ImpactLogInsert): Promise<void>;
  reattributeSessionFacts(args: { sourceId: string; facts: readonly { id: number; note: string }[]; separator: string }): Promise<Array<{ id: number }>>;
  rehomeEntityFacts(args: { sourceId: string; from: string; to: string }): Promise<void>;
  replaceOpCheckpointAtVersion(op: string, fingerprint: string, completedKeys: readonly unknown[], expected: number): Promise<boolean>;
  restoreOntologyFact(row: { id: number; sourceId: string; rowNum: number | null; page: string | null; expiredAt: string | null }): Promise<Array<{ id: number; expired: boolean }>>;
  retireSessionTakes(args: { sourceId: string; take_ids: readonly number[] }): Promise<Array<{ id: number }>>;
  deriveAccessReaders(pageId: number): Promise<Array<{ id: number }>>;
  rewriteTimelineRow(row: { id: number; source: string; summary: string; detail: string }): Promise<void>;
}
