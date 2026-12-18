/**
 * A bare DATABASE_URL is the variable most web frameworks use for their own database, and it outranks config.json. When
 * the database it reaches holds other tables and no gbrain schema, a command's startup migration would install gbrain's
 * schema (some two hundred tables with their functions and triggers) into that application's database, and the command
 * would then read and write the brain there instead of the one config.json names. That install is refused here; it
 * stays available on purpose through `gbrain init --url`, GBRAIN_DATABASE_URL (gbrain's own variable) or config.json.
 */
import type { BrainEngine } from './engine.ts';
import { getDbUrlSource } from './config.ts';
import { opError, OperationError } from './ops/contract.ts';

const REASON = 'foreign_database';

/** Throws before the startup migration when a bare DATABASE_URL reached another application's database. */
export async function refuseImplicitSchemaInstall(engine: Pick<BrainEngine, 'executeRaw'>): Promise<void> {
  if (getDbUrlSource() !== 'env:DATABASE_URL') return;
  const { tablesWithoutGbrainSchema } = await import('./engine-sql/bootstrap.ts');
  const tables = await tablesWithoutGbrainSchema(engine);
  if (tables.length === 0) return;
  const why = 'DATABASE_URL in this environment takes precedence over config.json, and the database it names belongs to '
    + 'something else; gbrain installs its schema next to other tables only when asked to.';
  throw opError('config_error',
    `DATABASE_URL points at a database that holds other tables (${tables.join(', ')}) and no gbrain schema, so gbrain did not install its schema there.`,
    'If DATABASE_URL belongs to another application, unset it for gbrain, or set GBRAIN_DATABASE_URL to the brain\'s own database. '
      + 'To keep a gbrain brain in this database on purpose, run `gbrain init --url` with it.',
    { reason: REASON, why, fix: { consent: [], actor: 'user', requires_exclusive: false, why } });
}

/** True for the refusal above, so the startup path rethrows it instead of reporting a failed migration and going on. */
export function isImplicitSchemaInstallRefusal(e: unknown): boolean {
  return e instanceof OperationError && e.reason === REASON;
}
