import { getMountsPath, loadMounts } from '../../../core/brain-registry.ts';
import { configPath, loadConfigFileOnly } from '../../../core/config.ts';
import { databasePathRelativeError, isLegacyRelativeDatabasePath, usesLocalDatabasePath } from '../../../core/database-path.ts';
import type { OperationError } from '../../../core/ops/contract.ts';
import type { Check } from '../../doctor.ts';
import type { DoctorContext, DoctorEntry } from '../context.ts';

async function runDatabasePath({ remote }: DoctorContext): Promise<Check[]> {
  const checks: Check[] = [];
  const failures: OperationError[] = [];
  const fileConfig = loadConfigFileOnly();
  const storedPath = usesLocalDatabasePath(fileConfig) ? fileConfig?.database_path : undefined;
  if (storedPath && isLegacyRelativeDatabasePath(storedPath)) {
    failures.push(databasePathRelativeError({ brainId: 'host', storedPath, configPath: configPath(), remote }));
  }
  let mountsUnreadable = false;
  try {
    for (const mount of loadMounts()) {
      if (mount.enabled === false || !usesLocalDatabasePath(mount) || !mount.database_path || !isLegacyRelativeDatabasePath(mount.database_path)) continue;
      failures.push(databasePathRelativeError({ brainId: mount.id, storedPath: mount.database_path, mountPath: mount.path, mountsPath: getMountsPath(), remote }));
    }
  } catch {
    mountsUnreadable = true;
  }
  const first = failures[0];
  checks.push({
    name: 'database_path_relative',
    status: first ? 'fail' : mountsUnreadable ? 'warn' : 'ok',
    message: (first ? failures.map(error => `${error.message} ${error.suggestion}`).join('\n') : 'No relative database_path found.')
      + (mountsUnreadable ? ' Could not check the mounts file.' : ''),
    ...(first ? { fix: first.fix, details: { code: first.code, side_effects: 'none' } } : {}),
  });
  return checks;
}

export const databasePathEntry: DoctorEntry = {
  name: 'database_path_relative', emits: ['database_path_relative'], tier: 'ops', run: runDatabasePath,
};
