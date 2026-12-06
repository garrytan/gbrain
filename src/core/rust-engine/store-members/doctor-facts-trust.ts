/**
 * Doctor facts, fence and trust reads (src/core/engine-sql/doctor-facts-trust.ts) on the Rust engine
 * (rust/crates/gbrain-store/src/cli_reads/doctor_facts_trust.rs, rust/docs/store/cli-reads-doctor-facts-trust.md).
 *
 * Served from the store: the conversation-pipeline page count (the page records) and the persistent writer contention
 * (the `facts:absorb` ingest rows against the completed `facts-absorb` jobs), the stored trust tiers and derived-taint
 * counts of facts, takes and timeline entries, the legacy unknown rows per source, and the non-connector sources a trust
 * claim reads. `listTrustColumns` answers the trust columns the store keeps.
 */
import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const countConversationPipelinePages: Member<'countConversationPipelinePages'> = (brain, types, slugPatterns) =>
  storeCall({ member: 'countConversationPipelinePages' }, async () =>
    Number(await brain.countConversationPipelinePages({ types: [...types], slug_patterns: [...slugPatterns] })));

/** Legacy rows still at `unknown` per source; the store reads every table's rows, so no ceiling means every row is legacy. */
export const countLegacyUnknownBySource: Member<'countLegacyUnknownBySource'> = (brain, ceilings, sourceIds) =>
  storeCall({ member: 'countLegacyUnknownBySource' }, async () => {
    const wire = ceilings && {
      pages: ceilings.pages ?? 0, facts: ceilings.facts ?? 0, takes: ceilings.takes ?? 0, timeline_entries: ceilings.timeline_entries ?? 0,
    };
    const rows = await brain.countLegacyUnknownBySource({ ceilings: wire, sourceIds: sourceIds ? [...sourceIds] : null });
    return rows.map((row: { source_id: string; n: number | string }) => ({ source_id: row.source_id, n: Number(row.n) }));
  });
