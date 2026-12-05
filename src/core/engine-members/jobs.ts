
import type { OauthClientRow } from '../engine-sql/oauth-clients.ts';
import type { EngineMigrationHistory, ManualLinkTransition, MigrationPageColumns, MigrationRederiveState, MigrationRows, MigrationTable } from '../engine-sql/engine-migration.ts';

export interface JobsMembers {

  // Engine migration source reads (engine-sql/engine-migration.ts): what `gbrain migrate --to` reads from the brain it moves.
  /** The write-history tables holding rows and the page-version count, which the legacy copier refuses to discard. */
  readEngineMigrationHistory(): Promise<EngineMigrationHistory>;
  /** Every row of a table the copier carries whole, by id (sources: `default` first); null when the schema lacks it. */
  readMigrationRows(table: MigrationTable): Promise<MigrationRows | null>;
  /** A page's origin, kind and provenance columns and whether its projection is sealed, in any deletion state; null for none. `contentHash`: the author (GST-4056) is returned only while it names that text. */
  readMigrationPageColumns(slug: string, sourceId: string, contentHash?: string | null): Promise<MigrationPageColumns | null>;
  /** The manual dated statements of the relationships a page starts. */
  listManualLinkTransitions(slug: string, sourceId: string): Promise<ManualLinkTransition[]>;
  /** Timeline rows of live pages. */
  countLiveTimelineEntries(): Promise<number>;
  /** The `needs_rederive` marks with their rows' identity, and the event and life-chronicle timeline rows of live pages (`gbrain migrate --to`, so a hidden row stays hidden on the target). */
  readMigrationRederiveState(): Promise<MigrationRederiveState>;
  readOauthClient(clientId: string): Promise<OauthClientRow | null>;
}
