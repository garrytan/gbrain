/**
 * Opt-in child-process seam for enforced-member write tests. The output guard
 * obtains its own caller record from hiddenSlugsNamed; make only that record
 * unavailable and leave the normal write precheck intact.
 */
import { mock } from 'bun:test';
import { join } from 'node:path';

const callerPath = join(import.meta.dir, '..', '..', 'src', 'core', 'access', 'caller.ts');
const { remoteCallerAccess: realRemoteCallerAccess, ...real } = await import(callerPath);
mock.module(callerPath, () => ({
  ...real,
  remoteCallerAccess: async (...args: Parameters<typeof realRemoteCallerAccess>) => {
    if (new Error().stack?.includes('hiddenSlugsNamed')) {
      throw Object.assign(new Error('test output guard access unavailable'), { code: 'engine_capability_missing' });
    }
    return realRemoteCallerAccess(...args);
  },
}));
