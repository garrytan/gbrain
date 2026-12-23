/**
 * `libraries` doctor check (read-only): verifies every attached reference library has a
 * readable local catalog.sqlite, valid active snapshot DB, and zero dangling local state.
 * Reports `not_applicable` when no libraries are attached.
 */
import { existsSync } from 'node:fs';
import type { Check } from '../../doctor.ts';
import type { BrainEngine } from '../../../core/engine.ts';
import { lacksRawSql } from '../../../core/engine-capabilities.ts';
import { selectAllLibraries } from '../../../core/engine-sql/libraries.ts';
import { isMissingSchemaObject } from '../../../core/utils.ts';
import { openLibraryCatalog, readCatalogState, snapshotDbPath } from '../../../libraries/catalog.ts';
import { getGbrainLibrariesHome, resolveLibraryDir } from '../../../libraries/fs-guard.ts';
import { agentFix, checkError, infoCheck } from '../check-fix.ts';
import { connectedEngine, type DoctorContext, type DoctorEntry } from '../context.ts';

const NAME = 'libraries';
const DOCS = 'docs/guides/libraries.md#doctor';

export async function librariesDoctorCheck(engine: BrainEngine, gbrainHome?: string): Promise<Check> {
  // A member's doctor shows this check's status, which would tell them an unhealthy library is attached.
  if (process.env.GBRAIN_ENFORCED_MEMBER !== undefined) {
    return infoCheck(NAME, 'Reference libraries are checked by the brain owner.', 'not_applicable', undefined, { docs: DOCS });
  }
  if (lacksRawSql(engine)) {
    return infoCheck(NAME, 'Reference libraries require raw SQL metadata tables (not applicable on this engine).', 'not_applicable', undefined, { docs: DOCS });
  }
  try {
    let rows;
    try {
      rows = await selectAllLibraries(engine);
    } catch (err) {
      if (isMissingSchemaObject(err, 'table', ['libraries'])) {
        return infoCheck(NAME, 'No reference libraries table or attached libraries on this brain.', 'not_applicable', undefined, { docs: DOCS });
      }
      throw err;
    }
    if (rows.length === 0) {
      return infoCheck(NAME, 'No external reference libraries attached on this brain.', 'not_applicable', undefined, { docs: DOCS });
    }

    const home = getGbrainLibrariesHome(gbrainHome);
    const unindexed: string[] = [];
    const missingSnapshots: string[] = [];
    const epochDrift: string[] = [];

    for (const row of rows) {
      const dir = resolveLibraryDir(home, row.library_id);
      if (!row.active_snapshot_id) {
        unindexed.push(row.library_slug);
        continue;
      }
      try {
        const db = openLibraryCatalog(dir, { readonly: true });
        try {
          const state = readCatalogState(db);
          if (state.library_id !== row.library_id || state.observed_disconnect_epoch !== Number(row.disconnect_epoch)) {
            epochDrift.push(row.library_slug);
          } else if (!state.active_snapshot_id || !existsSync(snapshotDbPath(dir, state.active_snapshot_id))) {
            missingSnapshots.push(row.library_slug);
          }
        } finally {
          db.close();
        }
      } catch {
        missingSnapshots.push(row.library_slug);
      }
    }

    const details = {
      attached_count: rows.length,
      unindexed,
      missing_snapshots: missingSnapshots,
      epoch_drift: epochDrift,
      docs: DOCS,
    };
    const firstBroken = unindexed[0] ?? missingSnapshots[0] ?? epochDrift[0];
    if (!firstBroken) {
      return {
        name: NAME,
        status: 'ok',
        message: `All ${rows.length} attached reference library/libraries have readable local indexes.`,
        details,
      };
    }

    const problems: string[] = [];
    if (unindexed.length) problems.push(`unindexed: ${unindexed.join(', ')}`);
    if (missingSnapshots.length) problems.push(`missing local index on this Brain Host: ${missingSnapshots.join(', ')}`);
    if (epochDrift.length) problems.push(`stale local index epoch: ${epochDrift.join(', ')}`);

    return {
      name: NAME,
      status: 'warn',
      message: `Reference libraries need indexing on this Brain Host (${problems.join('; ')}).`,
      details,
      fix: agentFix(
        ['gbrain', 'library', 'index', firstBroken, '--json'],
        'Builds or refreshes the local read-only index for this reference library on this Brain Host; indexing remote buckets incurs egress and local disk usage, so ask the user first (or preview with gbrain library inspect).',
        NAME,
        { consent: ['paid'], docs: DOCS },
      ),
    };
  } catch (err) {
    return checkError(NAME, 'check attached reference libraries', err, { details: { docs: DOCS } });
  }
}

async function runLibrariesDoctor(ctx: DoctorContext): Promise<Check[]> {
  const checks: Check[] = [];
  const res = await librariesDoctorCheck(connectedEngine(ctx));
  checks.push({ ...res, name: 'libraries' });
  return checks;
}

export const librariesDoctorEntry: DoctorEntry = {
  name: 'libraries',
  emits: ['libraries'],
  run: runLibrariesDoctor,
};
