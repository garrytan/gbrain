import type { RelationshipStateWrite } from "../link-relationships.ts";
import type * as LinkTemporalSql from "../engine-sql/link-temporal.ts";
import type { RelationshipKey } from "../link-relationships.ts";
import type * as DoctorSourcesSql from "../engine-sql/doctor-sources.ts";
import type { GenerationRowKey } from "../engine-sql/derived-generations.ts";
import type { HeldGenerationRow } from "../engine-sql/derived-generations.ts";
export interface Part6aProducers {
  /** Change only the source display name; false when the source does not exist. */
  renameSource(sourceId: string, name: string): Promise<boolean>;
advanceSourceCommit(sourceId: string, commit: string, newestContentAt?: string | null): Promise<void>;
writeLinkRelationshipState(write: RelationshipStateWrite): Promise<number>;
writeManualLinkTransitions(rel: LinkTemporalSql.ManualLinkRelationship, rows: ReadonlyArray<{ kind: 'start' | 'end'; occurred_on: string }>): Promise<{ inserted: number; key: RelationshipKey | null }>;
readDoctorSources<V extends DoctorSourcesSql.DoctorSourceVariant>(variant: V, scope?: DoctorSourcesSql.DoctorSourceScope): Promise<DoctorSourcesSql.DoctorSourceRows[V][]>;
recordHeldGenerationRow(key: GenerationRowKey, row: HeldGenerationRow): Promise<void>;
}
